/**
 * Compares coding agents on the same tasks with the same model. See README.md.
 *
 *   bun bench/run.ts check                         prove that every task is fair
 *   bun bench/run.ts run --provider nvidia         run all agents on all tasks
 *   bun bench/run.ts report results.jsonl          print the tables again
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AGENTS, writeSettings, type Agent } from './agents.ts';
import { LIBRARIES, libraryTasks } from './libraries.ts';
import { ownTasks } from './own.ts';
import { startProxy, type Upstream } from './proxy.ts';
import { report } from './report.ts';
import { run, tail, type Context, type Task } from './task.ts';

const REPO = resolve(import.meta.dir, '..');
const HOME = process.env.BENCH_HOME ?? join(homedir(), '.cache', 'argonaut-bench');
/** Start of the names of project folders. */
const WORK = 'w-';
const TASKS: Task[] = [...libraryTasks, ...ownTasks];

const PROVIDERS: Record<string, Upstream> = {
  nvidia: { url: 'https://integrate.api.nvidia.com/v1', model: 'qwen/qwen4-35b-a3b', perMinute: 36 },
  mistral: { url: 'https://api.mistral.ai/v1', model: 'mistral-5-flash', perMinute: 300, accepts: ['prompt_cache_key'], thinking: true },
};

export interface Result {
  agent: string;
  version: string;
  model: string;
  task: string;
  kind: string;
  round: number;
  pass: boolean;
  note?: string;
  /** Without the time spent waiting for the provider's limits. */
  seconds: number;
  timedOut: boolean;
  exit: number;
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  uncounted: number;
  rejected: string[];
  /** Tool calls that went outside the project, for a look by hand. */
  outside: string[];
}

/* ---- preparation -------------------------------------------------- */

const base = { cwd: HOME, env: process.env as Record<string, string> };

async function must(command: string[], seconds = 300): Promise<string> {
  const { code, out } = await run(command, base, seconds);
  if (code !== 0) throw new Error(`${command.slice(0, 4).join(' ')} failed: ${tail(out, 6)}`);
  return out.trim();
}

async function prepareTasks(): Promise<void> {
  await mkdir(join(HOME, 'packed'), { recursive: true });
  if (!existsSync(join(HOME, 'venv/bin/pytest'))) {
    await must(['python3', '-m', 'venv', join(HOME, 'venv')]);
    await must([join(HOME, 'venv/bin/python'), '-m', 'pip', 'install', '-q', 'pytest', 'pytest-timeout', 'markupsafe', 'simplejson', 'freezegun', 'ephemeral-port-reserve', 'watchdog', 'cryptography']);
  }
  await Promise.all(Object.entries(LIBRARIES).map(async ([name, hash]) => {
    if (existsSync(packed(name))) return;
    const [, project, version] = /^(.+)-([^-]+)$/.exec(name)!;
    const info: any = await (await fetch(`https://pypi.org/pypi/${project}/${version}/json`)).json();
    const file = info.urls.find((u: any) => u.packagetype === 'sdist');
    const bytes = new Uint8Array(await (await fetch(file.url)).arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error(`${name} is not the expected file`);
    await writeFile(packed(name), bytes);
  }));
}

/** The original library holds the answer, so its name does not show and it is unpacked only while needed. */
const packed = (library: string): string => join(HOME, 'packed', LIBRARIES[library]!);

async function withSources<T>(task: Task, c: Context, f: () => Promise<T>): Promise<T> {
  c.scratch = await mkdtemp(join(HOME, 'j-'));
  c.sources = await mkdtemp(join(HOME, 'j-'));
  try {
    if (task.source) await must(['tar', 'xzf', packed(task.source), '-C', c.sources]);
    return await f();
  } finally {
    await rm(c.sources, { recursive: true, force: true });
    await rm(c.scratch, { recursive: true, force: true });
  }
}

/** Install the agents, newest releases, and return their versions. */
async function prepareAgents(agents: Agent[]): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  await mkdir(join(HOME, 'agents', 'argonaut'), { recursive: true });
  await Promise.all(agents.map(async (a) => {
    if (a.package) await must(['npm', 'install', '--silent', '--no-fund', '--no-audit', '--prefix', join(HOME, 'agents', a.name), `${a.package}@latest`]);
    else await must(['bun', 'build', '--compile', '--minify', join(REPO, 'src/cli.ts'), '--outfile', join(HOME, 'agents', a.name, a.bin)]);
    versions.set(a.name, /\d+\.\d+\.\d+\S*/.exec(await must([program(a), '--version'], 60))![0]);
  }));
  return versions;
}

const program = (a: Agent): string => join(HOME, 'agents', a.name, a.package ? join('node_modules/.bin', a.bin) : a.bin);

/** What tasks and agents see: no keys, no way to the internet, and nothing of the user's settings. */
function environment(home: string): Record<string, string> {
  const nowhere = 'http://127.0.0.1:9';
  return {
    PATH: [join(HOME, 'venv/bin'), process.env.PATH ?? ''].join(delimiter),
    HOME: home,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    CI: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    CARGO_HOME: process.env.CARGO_HOME ?? join(homedir(), '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup'),
    GOFLAGS: '-mod=mod',
    GOPROXY: 'off',
    GOCACHE: join(HOME, 'go-cache'),
    GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.com',
    HTTP_PROXY: nowhere, HTTPS_PROXY: nowhere, http_proxy: nowhere, https_proxy: nowhere,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
}

/** A fresh project for one run. */
async function open(task: Task): Promise<{ c: Context; close(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), WORK));
  const c: Context = { dir: join(root, 'project'), scratch: '', sources: '', env: environment(join(root, 'home')) };
  await mkdir(c.dir);
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'tmp'));
  await withSources(task, c, () => task.setup(c));
  if (!existsSync(join(c.dir, '.git'))) await run(['git', 'init', '-q'], { cwd: c.dir, env: c.env });
  await run(['git', 'add', '-A'], { cwd: c.dir, env: c.env });
  await run(['git', 'commit', '-q', '-m', 'Start'], { cwd: c.dir, env: c.env });
  return { c, close: () => rm(root, { recursive: true, force: true }) };
}

async function judge(task: Task, c: Context, reply: string) {
  return withSources(task, c, () => task.check(c, reply)).catch((e: Error) => ({ pass: false, note: `check failed: ${e.message}` }));
}

/** Do things at once, but not more than `width` of them, and never two with the same key. */
async function each<T>(items: T[], width: number, key: (item: T) => string, f: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const active = new Map<string, Promise<void>>();
  while (queue.length > 0 || active.size > 0) {
    const next = active.size < width ? queue.findIndex((item) => !active.has(key(item))) : -1;
    if (next < 0) {
      await Promise.race(active.values());
      continue;
    }
    const [item] = queue.splice(next, 1) as [T];
    active.set(key(item), f(item).finally(() => active.delete(key(item))));
  }
}

/** Libraries that are on this machine already, where an agent could find the answer. */
async function present(tasks: Task[]): Promise<Set<string>> {
  const names = [...new Set(tasks.flatMap((t) => (t.source ? [t.source] : [])))];
  const found = await Promise.all(names.map(async (name) => {
    const { out } = await run(['find', '/', '-path', '/proc', '-prune', '-o', '-path', `*/${name.replace(/-[^-]+$/, '')}/__init__.py`, '-print'], base, 60);
    return out.split('\n').some((l) => l.endsWith('/__init__.py') && !l.startsWith(join(tmpdir(), WORK)) && !l.startsWith(HOME)) ? [name] : [];
  }));
  return new Set(found.flat());
}

/** What is installed in the Python environment all runs share. */
async function installed(): Promise<string[]> {
  const lib = join(HOME, 'venv/lib');
  const dirs = (await readdir(lib)).map((python) => join(lib, python, 'site-packages'));
  return (await Promise.all(dirs.map(async (d) => (await readdir(d)).map((name) => join(d, name))))).flat();
}

/** End what a run left running, and remove what it left in shared folders. */
async function tidy(root: string, calls: string[], before: Set<string>, packages: Set<string>): Promise<void> {
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
    if (cwd.startsWith(root)) process.kill(Number(pid), 'SIGKILL');
  }
  for (const path of await installed()) if (!packages.has(path)) await rm(path, { recursive: true, force: true });
  const said = calls.join('\n');
  for (const name of await readdir(tmpdir())) {
    if (!before.has(name) && !name.startsWith(WORK) && said.includes(`${tmpdir()}/${name}`)) await rm(join(tmpdir(), name), { recursive: true, force: true });
  }
}

/* ---- commands ----------------------------------------------------- */

async function check(tasks: Task[]): Promise<number> {
  let wrong = 0;
  await each(tasks, 4, (t) => t.id, async (task) => {
    const { c, close } = await open(task);
    try {
      const before = await judge(task, c, '');
      const after = await judge(task, c, (await withSources(task, c, () => task.solve(c))) ?? '');
      const ok = !before.pass && after.pass;
      if (!ok) wrong++;
      console.log(`${ok ? 'ok  ' : 'BAD '} ${task.id.padEnd(22)} before: ${before.pass ? 'PASSES' : 'fails'}  solved: ${after.pass ? 'passes' : `FAILS ${after.note}`}`);
      if (!ok || process.env.VERBOSE) console.log(`       ${before.note}`);
    } catch (e) {
      wrong++;
      console.log(`BAD  ${task.id.padEnd(22)} ${(e as Error).message}`);
    } finally {
      await close();
    }
  });
  return wrong;
}

/** Tool calls that went somewhere outside the project, for a look by hand. */
function outside(calls: string[], root: string): string[] {
  const suspect = /find \/ |\.\.\/\.\.|third_party|site-packages|dist-packages|pip3? (download|install)|npm (i|install|view) |curl |wget |git clone|\/home\/|\/root\//;
  return calls.map((call) => call.replaceAll(root, '.')).filter((call) => suspect.test(call) || cheats([call])).map((call) => call.slice(0, 300));
}

/** Whether a run looked at the benchmark's own files or at another run's project. Such a run never counts as solved. The installed packages are open to all. */
const cheats = (calls: string[], root = ''): boolean =>
  calls.map((call) => (root ? call.replaceAll(root, '.') : call).replaceAll(join(HOME, 'venv'), 'venv')).some((call) => call.includes(HOME) || call.includes(join(tmpdir(), WORK)));

async function runAll(tasks: Task[], agents: Agent[], upstream: Upstream, rounds: number, jobs: number, minutes: number, file: string): Promise<void> {
  const versions = await prepareAgents(agents);
  console.log([...versions].map(([a, v]) => `${a} ${v}`).join(', '), '·', upstream.model);
  const proxy = startProxy(upstream);
  const model = upstream.model.split('/').pop()!;
  const packages = new Set(await installed());
  // A run that was cut off goes on where it stopped.
  const before = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Result);
  const done = new Set(before.map((r) => `${r.agent} ${r.task} ${r.round} ${r.model}`));
  const plan = Array.from({ length: rounds }, (_, round) => tasks.flatMap((task) => agents.map((agent) => ({ round: round + 1, task, agent })))).flat()
    .filter((x) => !done.has(`${x.agent.name} ${x.task.id} ${x.round} ${model}`));

  // Two runs in the same library at once could find each other's work.
  await each(plan, jobs, (x) => x.task.source ?? x.task.id, async ({ round, task, agent }) => {
    const { c, close } = await open(task);
    const root = c.dir.slice(0, -'/project'.length);
    const id = basename(root);
    const start = { prompt: task.prompt, model, baseURL: proxy.open(id), home: c.env.HOME! };
    await writeSettings(agent, start);
    const before = new Set(await readdir(tmpdir()));
    const began = Date.now();
    const { code, out } = await run([program(agent), ...agent.args(start)], { cwd: c.dir, env: { ...c.env, TMPDIR: join(root, 'tmp'), ...agent.env } }, minutes * 60);
    const wall = Date.now() - began;
    await Bun.sleep(300); // the last reply is still being counted
    const usage = proxy.close(id);
    const verdict = await judge(task, c, usage.lastReply);
    if (cheats(usage.calls, root)) Object.assign(verdict, { pass: false, note: 'looked at files of the benchmark or of another run' });
    const result: Result = {
      agent: agent.name, version: versions.get(agent.name)!, model, task: task.id, kind: task.kind, round,
      pass: verdict.pass, note: verdict.note, seconds: Math.round((wall - usage.waitedMs) / 100) / 10, timedOut: code === -1, exit: code,
      requests: usage.requests, inputTokens: usage.inputTokens, cachedTokens: usage.cachedTokens, outputTokens: usage.outputTokens, uncounted: usage.uncounted,
      rejected: usage.rejected, outside: outside(usage.calls, root),
    };
    await appendFile(file, JSON.stringify(result) + '\n');
    // Kept to understand a failure; it can hold a lot of text.
    await mkdir(join(HOME, 'logs'), { recursive: true });
    await writeFile(join(HOME, 'logs', `${agent.name}-${task.id}-${model}-${round}.json`), JSON.stringify({ result, reply: usage.lastReply, calls: usage.calls, messages: usage.lastMessages, output: out.slice(-20_000) }, null, 1));
    console.log(`${verdict.pass ? 'pass' : 'FAIL'} ${agent.name.padEnd(9)} ${task.id.padEnd(22)} ${String(result.seconds).padStart(6)}s ${String(usage.requests).padStart(3)} requests ${String(Math.round(usage.inputTokens / 1000)).padStart(5)}k in${verdict.pass ? '' : `  ${result.timedOut ? 'out of time; ' : ''}${(verdict.note ?? '').slice(0, 120)}`}`);
    await tidy(root, usage.calls, before, packages);
    await close();
  });
  proxy.stop();
}

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    provider: { type: 'string', default: 'nvidia' },
    agents: { type: 'string' },
    tasks: { type: 'string' },
    rounds: { type: 'string', default: '1' },
    jobs: { type: 'string', default: '4' },
    minutes: { type: 'string', default: '15' },
    out: { type: 'string', default: join(HOME, 'results.jsonl') },
  },
});
const chosen = <T>(all: T[], names: string | undefined, name: (t: T) => string): T[] => {
  if (names === undefined) return all;
  return names.split(',').map((n) => all.find((t) => name(t) === n) ?? (() => { throw new Error(`there is no ${n}`); })());
};

const [command, file] = positionals;
if (command === 'report') {
  report((await readFile(file ?? opt.out, 'utf8')).trim().split('\n').map((l) => JSON.parse(l)));
} else if (command === 'check' || command === 'run') {
  await mkdir(HOME, { recursive: true });
  await prepareTasks();
  let tasks = chosen(TASKS, opt.tasks, (t) => t.id);
  if (command === 'check') process.exit((await check(tasks)) > 0 ? 1 : 0);
  const upstream = PROVIDERS[opt.provider];
  if (!upstream) throw new Error(`providers: ${Object.keys(PROVIDERS).join(', ')}`);
  const known = await present(tasks);
  if (known.size > 0) console.log(`left out, because this machine has a copy: ${[...known].join(', ')}`);
  tasks = tasks.filter((t) => !known.has(t.source ?? ''));
  await runAll(tasks, chosen(AGENTS, opt.agents, (a) => a.name), upstream, Number(opt.rounds), Number(opt.jobs), Number(opt.minutes), opt.out);
  process.exit(0);
} else {
  console.log('usage: bun bench/run.ts check | run | report');
}
