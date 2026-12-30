/**
 * cloud — `argonaut cloud "task"`: run a task on a cloud computer and bring the work back.
 *
 * The project is sent as one commit without history: the files of the last commit plus
 * uncommitted work, minus ignored files and files that look like secrets. The changes come
 * back as a patch, which `pull` puts on a new branch. Nothing here touches the working
 * folder or the index: every git step uses an index of its own.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { getKeychain } from '../core/keychain.ts';
import { VERSION } from '../lib/version.ts';
import { argoSite, loadSignIn, serverMessage } from '../providers/argo.ts';

const JOBS_PATH = '/cli/cloud/jobs';
const MAX_PROJECT_BYTES = 25_000_000;
const MAX_PROMPT_CHARS = 20_000;
const WATCH_MS = 10_000;

export const CLOUD_USAGE = [
  'Usage: argonaut cloud "task" [--model <model>] [--dry-run]',
  '       argonaut cloud list',
  '       argonaut cloud watch|pull|stop [job]',
  '',
  'Runs the task on a cloud computer, also while yours is off. `pull` puts the',
  'changes on a new branch. Secret files (.env, keys) and ignored files are not sent.',
].join('\n');

export interface CloudOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Injected transport for tests; defaults to the real fetch. */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  /** Injected sign-in token for tests. `null` means signed out. */
  token?: string | null;
  /** Keep `watch` open until the job ends. Off inside the app, where it shows the latest lines once. */
  follow?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** The model in use, unless `--model` names one. */
  model?: string;
}

/** A job as the server describes it. */
interface CloudJob {
  id: string;
  state: 'waiting' | 'starting' | 'working' | 'done' | 'time' | 'failed' | 'stopped';
  project: string;
  prompt: string;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  files: number;
  summary: string;
  ahead?: number;
}

/** A message for the person; ends the command with exit code 1. */
class CloudError extends Error {}

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kts?|cs|c|cc|cpp|h|hpp|swift|scala|exs?|erl|hs|lua|dart|sh|sql|vue|svelte|css|scss|html?|mdx?|rst|snap|proto|graphql)$/;

/**
 * Paths that must never leave the machine in a handoff. `.env.example` and
 * friends are allowed (variable names, no values); every other `.env*` is not.
 */
export function isSecretPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s !== '' && s !== '.');
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (segments.some((s) => ['.ssh', '.aws', '.gnupg'].includes(s.toLowerCase()))) return true;
  if (['.env.example', '.env.sample', '.env.template', '.env.dist'].includes(base)) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx|keystore|jks|tfstate|tfstate\.backup)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  // `secrets.yaml` holds secrets; `secret-utils.ts` is code the project needs.
  if ((base.startsWith('credentials') || base.includes('secret')) && !CODE.test(base)) return true;
  if (/service[-_]account.*\.json$/.test(base)) return true;
  if (['.npmrc', '.netrc', '.git-credentials', 'keychain.json', 'keychain.key'].includes(base)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Git                                                                 */
/* ------------------------------------------------------------------ */

const IDENTITY = { GIT_AUTHOR_NAME: 'Argonaut', GIT_AUTHOR_EMAIL: 'cloud@argonaut.invalid', GIT_COMMITTER_NAME: 'Argonaut', GIT_COMMITTER_EMAIL: 'cloud@argonaut.invalid' };

class Git {
  constructor(private readonly cwd: string, private readonly env: NodeJS.ProcessEnv) {}

  /** Runs git and returns its output, or null when it fails. */
  try(args: string[], opts: { index?: string; input?: Uint8Array | string } = {}): string | null {
    const r = spawnSync('git', args, {
      cwd: this.cwd,
      input: opts.input,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...this.env, ...IDENTITY, GIT_TERMINAL_PROMPT: '0', ...(opts.index ? { GIT_INDEX_FILE: opts.index } : {}) },
    });
    this.why = String(r.stderr ?? '').trim();
    return r.error || r.status !== 0 ? null : r.stdout.toString('utf8');
  }
  why = '';

  must(args: string[], opts: { index?: string; input?: Uint8Array | string } = {}): string {
    const out = this.try(args, opts);
    if (out === null) throw new CloudError(`git ${args[0]} failed: ${this.why.split('\n').at(-1) ?? ''}`);
    return out;
  }
}

function withTemp<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'argonaut-cloud-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const split = (text: string): string[] => text.split('\0').filter((p) => p !== '');

export interface Snapshot {
  project: string;
  /** Local commit with the uncommitted work: what the changes are put on when they come back. */
  commit: string;
  /** The project as sent: a git bundle holding one commit. */
  bundle: Uint8Array;
  files: number;
  /** Languages the project uses, so that the job can reach their package registries. */
  languages: string[];
  /** Files left out because they look like secrets. */
  secrets: string[];
}

const LANGUAGES: Array<[string, RegExp]> = [
  ['node', /^package\.json$/],
  ['python', /^(?:requirements.*\.txt|pyproject\.toml|setup\.py|.*\.py)$/],
  ['rust', /^Cargo\.toml$/],
  ['go', /^go\.mod$/],
  ['ruby', /^Gemfile$/],
  ['java', /^(?:pom\.xml|build\.gradle(?:\.kts)?)$/],
  ['php', /^composer\.json$/],
];

function languagesOf(files: string[]): string[] {
  const names = new Set(files.map((f) => f.split('/').at(-1)!));
  return LANGUAGES.filter(([, file]) => [...names].some((n) => file.test(n))).map(([language]) => language);
}

/** Take the project as it is now, without touching the working folder. */
export function snapshot(cwd: string, env: NodeJS.ProcessEnv = {}): Snapshot {
  const root = new Git(cwd, env).try(['rev-parse', '--show-toplevel'])?.trim();
  if (!root) throw new CloudError('Cloud jobs need a git project. Run `git init` and commit your files first.');
  const git = new Git(root, env);
  const head = git.try(['rev-parse', '--verify', '-q', 'HEAD'])?.trim();
  if (!head) throw new CloudError('Commit your files once first, then start the cloud job.');
  return withTemp((dir) => {
    const index = join(dir, 'index');
    git.must(['read-tree', 'HEAD'], { index });
    const tracked = new Set(split(git.must(['ls-files', '-z'], { index })));
    git.must(['add', '-A'], { index });
    const drop = (paths: string[]): void => {
      if (paths.length > 0) git.must(['update-index', '--force-remove', '-z', '--stdin'], { index, input: `${paths.join('\0')}\0` });
    };
    const secrets = split(git.must(['ls-files', '-z'], { index })).filter(isSecretPath);
    // A new secret file must not end up in a local commit either.
    drop(secrets.filter((p) => !tracked.has(p)));
    const tree = git.must(['write-tree'], { index }).trim();
    const same = tree === git.must(['rev-parse', 'HEAD^{tree}']).trim();
    const commit = same ? head : git.must(['commit-tree', tree, '-p', head, '-m', 'Uncommitted work']).trim();

    drop(secrets.filter((p) => tracked.has(p)));
    const sentFiles = split(git.must(['ls-files', '-z'], { index }));
    const sent = git.must(['commit-tree', git.must(['write-tree'], { index }).trim(), '-m', 'Project']).trim();
    const ref = `refs/argonaut/send-${process.pid}`;
    const file = join(dir, 'bundle');
    git.must(['update-ref', ref, sent]);
    try {
      git.must(['bundle', 'create', '-q', file, ref]);
    } finally {
      git.try(['update-ref', '-d', ref]);
    }
    return {
      project: basename(root),
      commit,
      bundle: new Uint8Array(readFileSync(file)),
      files: sentFiles.length,
      languages: languagesOf(sentFiles),
      secrets,
    };
  });
}

/** The commit a job started from, kept so that its changes can be put on top of it. */
const baseRef = (id: string): string => `refs/argonaut/cloud/${id}`;

/** Put a job's changes on a new branch. Returns the branch, or null when the project it came from is not here. */
export function toBranch(cwd: string, env: NodeJS.ProcessEnv, job: { id: string; prompt: string }, patch: Uint8Array): string | null {
  const git = new Git(cwd, env);
  const base = git.try(['rev-parse', '--verify', '-q', `${baseRef(job.id)}^{commit}`])?.trim();
  if (!base) return null;
  return withTemp((dir) => {
    const index = join(dir, 'index');
    git.must(['read-tree', base], { index });
    // Not on the files themselves: git refuses paths outside the project and inside .git.
    git.must(['apply', '--cached', '--binary', '--whitespace=nowarn'], { index, input: patch });
    const tree = git.must(['write-tree'], { index }).trim();
    const title = clean(job.prompt).split('\n')[0]!.slice(0, 72);
    const commit = git.must(['commit-tree', tree, '-p', base, '-m', title]).trim();
    let branch = `argonaut/cloud-${job.id}`;
    for (let n = 2; git.try(['rev-parse', '--verify', '-q', `refs/heads/${branch}`]) !== null; n++) branch = `argonaut/cloud-${job.id}-${n}`;
    git.must(['branch', '--no-track', branch, commit]);
    return branch;
  });
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

class Server {
  constructor(private readonly site: string, private readonly token: string, private readonly fetchFn: NonNullable<CloudOptions['fetchFn']>) {}

  async call(method: string, path = '', body?: Uint8Array, headers: Record<string, string> = {}): Promise<Uint8Array> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.site}${JOBS_PATH}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, 'X-Argonaut-Version': VERSION, ...headers },
        ...(body ? { body } : {}),
      });
    } catch (e) {
      throw new CloudError(`Could not reach Argonaut's cloud: ${e instanceof Error ? e.message : String(e)}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (res.ok) return bytes;
    throw new CloudError(serverMessage(new TextDecoder().decode(bytes)) || `Argonaut's cloud answered ${res.status}. Try again in a minute.`);
  }

  async json(method: string, path = '', body?: Uint8Array, headers?: Record<string, string>): Promise<any> {
    return JSON.parse(new TextDecoder().decode(await this.call(method, path, body, headers)));
  }

  async jobs(): Promise<CloudJob[]> {
    return (await this.json('GET')).jobs;
  }
}

async function resolveToken(opts: CloudOptions, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (opts.token !== undefined) return opts.token;
  const signIn = await loadSignIn(getKeychain(env)).catch(() => null);
  return signIn && (signIn.expiresAt === null || signIn.expiresAt > Date.now()) ? signIn.token : null;
}

/* ------------------------------------------------------------------ */
/* Text                                                                */
/* ------------------------------------------------------------------ */

/** Text from the cloud computer, without the control codes that could redraw the terminal. */
function clean(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

function took(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

const LABEL: Record<CloudJob['state'], string> = {
  waiting: 'waiting', starting: 'starting', working: 'working', done: 'done', time: 'out of time', failed: 'failed', stopped: 'stopped',
};

const over = (job: CloudJob): boolean => job.endedAt !== null;

function line(job: CloudJob): string {
  const time = job.startedAt === null ? '' : took((job.endedAt ?? Date.now()) - job.startedAt);
  const task = clean(job.prompt).replace(/\s+/g, ' ').slice(0, 48);
  return `${job.id}  ${LABEL[job.state].padEnd(11)}  ${time.padEnd(10)}  ${over(job) && job.files > 0 ? `${count(job.files, 'file')} changed  ` : ''}${task}`;
}

function outcome(job: CloudJob): string {
  const summary = clean(job.summary).trim();
  const next = job.files > 0 ? `\n\n${count(job.files, 'file')} changed. Get them with: argonaut cloud pull ${job.id}` : '';
  return `Cloud job ${job.id}: ${LABEL[job.state]}${summary ? `\n\n${summary}` : ''}${next}\n`;
}

/* ------------------------------------------------------------------ */
/* Command                                                             */
/* ------------------------------------------------------------------ */

const ACTIONS = ['list', 'watch', 'pull', 'stop'] as const;
type Action = (typeof ACTIONS)[number];

type Parsed =
  | { kind: 'start'; prompt: string; model?: string; dryRun: boolean }
  | { kind: Action; id?: string }
  | { kind: 'help' }
  | { kind: 'wrong'; message: string };

export function parseCloudArgs(argv: string[]): Parsed {
  const words: string[] = [];
  let model: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--model' || arg === '-m') {
      model = argv[++i];
      if (!model) return { kind: 'wrong', message: '--model needs a value' };
    } else if (arg.startsWith('--model=')) model = arg.slice('--model='.length);
    else if (arg.startsWith('-') && arg !== '-') return { kind: 'wrong', message: `unknown option ${arg}` };
    else words.push(arg);
  }
  const text = words.join(' ').trim();
  if (text === '') return dryRun ? { kind: 'wrong', message: 'say what the job should do' } : { kind: 'list' };
  // `stop` alone or with a job is a command; `stop using tabs` is a task.
  const [first, id, ...rest] = text.split(/\s+/);
  if (rest.length === 0 && (ACTIONS as readonly string[]).includes(first!) && (id === undefined || /^[0-9a-f]{4,8}$/.test(id)))
    return { kind: first as Action, id };
  return { kind: 'start', prompt: text, model, dryRun };
}

/** The job that was named, or the newest one that fits. */
async function pick(server: Server, id: string | undefined, fits: (job: CloudJob) => boolean, none: string): Promise<CloudJob> {
  if (id !== undefined) return (await server.json('GET', `/${id}`)).job;
  const job = (await server.jobs()).find(fits);
  if (!job) throw new CloudError(none);
  return job;
}

/** Run `argonaut cloud …` and return its exit code. */
export async function cloudMain(argv: string[], opts: CloudOptions = {}): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((text: string) => process.stdout.write(text));
  const err = opts.err ?? ((text: string) => process.stderr.write(text));
  const cmd = parseCloudArgs(argv);
  if (cmd.kind === 'help') {
    out(`${CLOUD_USAGE}\n`);
    return 0;
  }
  if (cmd.kind === 'wrong') {
    err(`argonaut cloud: ${cmd.message}\n${CLOUD_USAGE}\n`);
    return 2;
  }
  try {
    const token = cmd.kind === 'start' && cmd.dryRun ? '' : await resolveToken(opts, env);
    if (token === null) throw new CloudError('Cloud jobs need a free account. Run `argonaut login`, then try again.');
    const server = new Server(argoSite(env), token, opts.fetchFn ?? ((url, init) => fetch(url, init)));
    switch (cmd.kind) {
      case 'start':
        return await start({ ...cmd, model: cmd.model ?? opts.model ?? (await configuredModel(cwd, env)) }, { cwd, env, out, server });
      case 'list': {
        const jobs = await server.jobs();
        out(jobs.length === 0 ? 'No cloud jobs yet. Start one with: argonaut cloud "task"\n' : `${jobs.map(line).join('\n')}\n`);
        return 0;
      }
      case 'watch': {
        const job = await pick(server, cmd.id, () => true, 'No cloud jobs yet.');
        return await watch(server, job.id, out, opts.follow ?? true, opts.sleep ?? ((ms) => Bun.sleep(ms)));
      }
      case 'stop': {
        const job = await pick(server, cmd.id, (j) => !over(j), 'No cloud job is running.');
        if (over(job)) throw new CloudError(`Cloud job ${job.id} is already over.`);
        await server.json('POST', `/${job.id}/stop`);
        out(`Stopped cloud job ${job.id}.\n`);
        return 0;
      }
      case 'pull':
        return await pull(await pick(server, cmd.id, (j) => over(j) && j.files > 0, 'No cloud job has changes to get.'), { cwd, env, out, server });
    }
  } catch (e) {
    if (!(e instanceof CloudError)) throw e;
    err(`argonaut cloud: ${e.message}\n`);
    return 1;
  }
}

/** Cloud jobs use Argo's models; anything else falls back to the default there. */
const argoModel = (model: string | undefined): string | undefined =>
  !model || model === 'auto' ? undefined : model.startsWith('argo/') ? model : model.includes('/') ? undefined : `argo/${model}`;

async function configuredModel(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const { loadConfig } = await import('../config/loader.ts');
  return (await loadConfig({ cwd, env, enforceTrust: true }).catch(() => null))?.config.model;
}

interface Ctx {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  server: Server;
}

async function start(cmd: { prompt: string; model?: string; dryRun: boolean }, { cwd, env, out, server }: Ctx): Promise<number> {
  if (cmd.prompt.length > MAX_PROMPT_CHARS) throw new CloudError('The task is over 20,000 characters.');
  const shot = snapshot(cwd, env);
  if (shot.bundle.length > MAX_PROJECT_BYTES) throw new CloudError('The project is over 25 MB, which is too large for a cloud job.');
  const kept = shot.secrets.length > 0 ? ` Not sent: ${clean(shot.secrets.slice(0, 5).join(', '))}${shot.secrets.length > 5 ? ` and ${shot.secrets.length - 5} more` : ''}.` : '';
  out(`${cmd.dryRun ? 'Would send' : 'Sending'} ${count(shot.files, 'file')} (${(shot.bundle.length / 1e6).toFixed(1)} MB) to a BoxLite computer, deleted after the job.${kept}\n`);
  if (cmd.dryRun) return 0;
  const spec = { prompt: cmd.prompt, project: shot.project, model: argoModel(cmd.model), languages: shot.languages };
  const { job } = (await server.json('POST', '', shot.bundle, {
    'Content-Type': 'application/octet-stream',
    'X-Argonaut-Job': Buffer.from(JSON.stringify(spec)).toString('base64'),
  })) as { job: CloudJob };
  new Git(cwd, env).must(['update-ref', baseRef(job.id), shot.commit]);
  out(
    job.state === 'waiting'
      ? `Cloud job ${job.id} is waiting${job.ahead ? `, ${job.ahead} ahead of it` : ''}. It starts by itself; you can close your laptop.\n`
      : `Started cloud job ${job.id}. You can close your laptop.\n`,
  );
  return 0;
}

async function watch(server: Server, id: string, out: (text: string) => void, follow: boolean, sleep: (ms: number) => Promise<void>): Promise<number> {
  let seen = '';
  for (;;) {
    const { job, log } = (await server.json('GET', `/${id}/log`)) as { job: CloudJob; log: string };
    if (over(job)) {
      out(outcome(job));
      return job.state === 'done' ? 0 : 1;
    }
    // Only the end of the log is sent, so find where the part already shown stops.
    const text = clean(log);
    const tail = seen.slice(-200);
    const at = tail === '' ? -1 : text.lastIndexOf(tail);
    const fresh = at === -1 ? text : text.slice(at + tail.length);
    if (fresh !== '') out(fresh);
    if (text !== '') seen = text;
    if (!follow) {
      if (text === '') out(`${line(job)}\n`);
      return 0;
    }
    await sleep(WATCH_MS);
  }
}

async function pull(job: CloudJob, { cwd, env, out, server }: Ctx): Promise<number> {
  if (!over(job)) throw new CloudError(`Cloud job ${job.id} is still ${LABEL[job.state]}.`);
  if (job.files === 0) throw new CloudError(`Cloud job ${job.id} changed no files.`);
  // One line of JSON, then the patch.
  const result = await server.call('GET', `/${job.id}/result`);
  const patch = result.subarray(result.indexOf(10) + 1);
  const { summary } = JSON.parse(new TextDecoder().decode(result.subarray(0, result.indexOf(10)))) as { summary: string };
  const branch = toBranch(cwd, env, job, patch);
  const said = clean(summary).trim();
  if (said) out(`${said}\n\n`);
  if (branch) out(`${count(job.files, 'file')} changed, on branch ${branch}\n`);
  else {
    const file = `argonaut-cloud-${job.id}.patch`;
    writeFileSync(join(cwd, file), patch, { mode: 0o600 });
    out(`This is not the project the job started from, so its changes are in ${file}\n`);
  }
  return 0;
}
