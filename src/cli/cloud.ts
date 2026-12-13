/**
 * cloud — `argonaut cloud [--dry-run] [prompt...]`, cloud handoff v1.
 *
 * Packages the local work-in-progress — git branch/HEAD, `git status`, the
 * diff against HEAD (capped), small untracked text files, the prompt, and
 * `.argonaut/goal.json` when present — and POSTs it to Argo at
 * `https://argoai.top/cli/cloud-handoff` with the sign-in token from
 * `argonaut login` (loaded via `loadSignIn(getKeychain(env))`, the same
 * storage the Argo provider uses) as a Bearer token.
 *
 * Safety: secret-looking paths (`.env*`, keys, credentials, …) are excluded
 * from status/diff/untracked contents, and assignment-shaped secrets in the
 * remaining diff text are redacted. The token never enters the payload.
 *
 * The server endpoint is beta: on 404 (or any other send failure, including
 * not being signed in) the packaged payload is written to
 * `.argonaut/cloud-handoff.json` so nothing is lost, and the exit code is 1
 * because nothing reached the cloud. `--dry-run` prints the payload summary
 * only: no token needed, nothing sent, nothing written.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { getKeychain } from '../core/keychain.ts';
import { VERSION } from '../lib/version.ts';
import { argoSite, defaultArgoFetch, loadSignIn, serverMessage } from '../providers/argo.ts';
import type { ArgoFetch } from '../providers/argo.ts';

/** Path of the handoff endpoint on the Argo site (`argoSite(env)` + this). */
export const CLOUD_HANDOFF_PATH = '/cli/cloud-handoff';
/** Where the payload is packaged locally when it cannot be delivered. */
export const CLOUD_HANDOFF_FILE = '.argonaut/cloud-handoff.json';

export const MAX_DIFF_CHARS = 200_000;
export const MAX_STATUS_CHARS = 20_000;
export const MAX_PROMPT_CHARS = 20_000;
const MAX_STAT_CHARS = 8_000;
const MAX_GOAL_BYTES = 64_000;
const MAX_CHANGED_FILES = 1_000;
const MAX_UNTRACKED_FILES = 50;
const MAX_UNTRACKED_FILE_BYTES = 64_000;
const MAX_UNTRACKED_FILE_CHARS = 32_000;
const MAX_UNTRACKED_TOTAL_CHARS = 128_000;

export const CLOUD_USAGE = [
  'Usage: argonaut cloud [--dry-run] [prompt...]',
  '',
  'Hand the current work off to Argo cloud: packages git status/diff, branch,',
  'your prompt and .argonaut/goal.json (if present), then POSTs it to Argo',
  'with your `argonaut login` token. Secret files (.env, keys, credentials)',
  'are excluded. --dry-run prints the payload summary without sending.',
].join('\n');

/* ------------------------------------------------------------------ */
/* Payload                                                             */
/* ------------------------------------------------------------------ */

export interface CloudGitInfo {
  isRepo: boolean;
  /** Basename of the repo root (never an absolute path). */
  rootName: string | null;
  branch: string | null;
  head: string | null;
  status: string;
  statusTruncated: boolean;
  changedFiles: string[];
  diff: string;
  diffTruncated: boolean;
  diffStat: string;
  untrackedFiles: Array<{ path: string; content: string; truncated: boolean }>;
  /** How many secret-looking paths were kept out of the payload. */
  excludedSecretCount: number;
  /** How many assignment-shaped secrets were redacted from diff text. */
  redactionCount: number;
}

export interface CloudPayload {
  kind: 'argonaut.cloud-handoff';
  version: 1;
  createdAt: string;
  client: { name: 'argonaut'; version: string };
  project: string;
  prompt: string | null;
  promptTruncated: boolean;
  goal: unknown;
  goalSource: string | null;
  goalError: string | null;
  git: CloudGitInfo;
}

export interface CloudOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Injected transport for tests; defaults to the real fetch. */
  fetchFn?: ArgoFetch;
  /**
   * Injected sign-in token for tests. `undefined` loads the saved sign-in;
   * `null` forces "not signed in" without touching the keychain.
   */
  token?: string | null;
  now?: () => number;
}

/* ------------------------------------------------------------------ */
/* Secret exclusion / redaction                                        */
/* ------------------------------------------------------------------ */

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
  if (base.startsWith('credentials') || base.includes('secret')) return true;
  if (/service[-_]account.*\.json$/.test(base)) return true;
  if (['.npmrc', '.netrc', '.git-credentials', 'keychain.json', 'keychain.key'].includes(base)) return true;
  return false;
}

const SECRET_ASSIGNMENT =
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|private[_-]?key)(\s*[:=]\s*)(["']?)[^\s"']{8,}/gi;

/** Redact `apiKey = "…"`-shaped values that slipped into an ordinary file. */
export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  const redacted = text.replace(SECRET_ASSIGNMENT, (_m, name: string, sep: string, quote: string) => {
    count += 1;
    return `${name}${sep}${quote}[redacted]`;
  });
  return { text: redacted, count };
}

/* ------------------------------------------------------------------ */
/* Packaging                                                           */
/* ------------------------------------------------------------------ */

function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string | null {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  return result.stdout;
}

function cap(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function readGoal(candidates: Array<{ file: string; source: string }>): {
  goal: unknown;
  goalSource: string | null;
  goalError: string | null;
} {
  for (const { file, source } of candidates) {
    if (!existsSync(file)) continue;
    try {
      if (statSync(file).size > MAX_GOAL_BYTES) {
        return { goal: null, goalSource: source, goalError: `${source} is too large to hand off` };
      }
      return { goal: JSON.parse(readFileSync(file, 'utf8')) as unknown, goalSource: source, goalError: null };
    } catch {
      return { goal: null, goalSource: source, goalError: `${source} is not valid JSON` };
    }
  }
  return { goal: null, goalSource: null, goalError: null };
}

/** The path a porcelain status line refers to (the new name for renames). */
function statusPath(line: string): string {
  const rest = line.slice(3).trim();
  const arrow = rest.indexOf(' -> ');
  const path = arrow === -1 ? rest : rest.slice(arrow + 4);
  return path.replace(/^"|"$/g, '');
}

function packageGit(cwd: string, env: NodeJS.ProcessEnv, goalSource: string | null): CloudGitInfo {
  const empty: CloudGitInfo = {
    isRepo: false,
    rootName: null,
    branch: null,
    head: null,
    status: '',
    statusTruncated: false,
    changedFiles: [],
    diff: '',
    diffTruncated: false,
    diffStat: '',
    untrackedFiles: [],
    excludedSecretCount: 0,
    redactionCount: 0,
  };
  const root = git(cwd, env, ['rev-parse', '--show-toplevel'])?.trim();
  if (!root) return empty;

  const branch = git(cwd, env, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const head = git(cwd, env, ['rev-parse', '--verify', 'HEAD'])?.trim() || null;
  const excluded = new Set<string>();
  const keep = (path: string): boolean => {
    if (path === CLOUD_HANDOFF_FILE) return false; // our own fallback artifact
    if (isSecretPath(path)) {
      excluded.add(path);
      return false;
    }
    return true;
  };

  // Status, minus secret paths.
  const rawStatus = git(cwd, env, ['status', '--porcelain=v1']) ?? '';
  const statusLines = rawStatus.split('\n').filter((line) => line.trim() !== '' && keep(statusPath(line)));
  const status = cap(statusLines.slice(0, 500).join('\n'), MAX_STATUS_CHARS);

  // Changed tracked files, then an explicit-file diff so secret paths are
  // excluded by construction rather than by pathspec magic.
  const nameOnly = (args: string[]): string[] =>
    (git(cwd, env, args) ?? '').split('\0').filter((p) => p !== '');
  const changed = (
    head
      ? nameOnly(['diff', '--name-only', '-z', 'HEAD'])
      : [...nameOnly(['diff', '--cached', '--name-only', '-z']), ...nameOnly(['diff', '--name-only', '-z'])]
  ).filter((path, i, all) => all.indexOf(path) === i);
  const changedFiles = changed.filter(keep).slice(0, MAX_CHANGED_FILES);

  let rawDiff = '';
  let rawStat = '';
  if (changedFiles.length > 0) {
    rawDiff = head
      ? (git(cwd, env, ['diff', 'HEAD', '--', ...changedFiles]) ?? '')
      : [
          git(cwd, env, ['diff', '--cached', '--', ...changedFiles]) ?? '',
          git(cwd, env, ['diff', '--', ...changedFiles]) ?? '',
        ]
          .filter((part) => part !== '')
          .join('\n');
    rawStat = head ? (git(cwd, env, ['diff', '--stat', 'HEAD', '--', ...changedFiles]) ?? '') : '';
  }
  const diffRedacted = redactSecrets(rawDiff);
  const diff = cap(diffRedacted.text, MAX_DIFF_CHARS);
  let redactionCount = diffRedacted.count;

  // Small untracked text files: new work the diff cannot show. Collapsed
  // untracked directories (`dir/`) are listed in status but not expanded.
  const untrackedFiles: CloudGitInfo['untrackedFiles'] = [];
  let untrackedChars = 0;
  for (const line of statusLines) {
    if (untrackedFiles.length >= MAX_UNTRACKED_FILES || untrackedChars >= MAX_UNTRACKED_TOTAL_CHARS) break;
    if (!line.startsWith('?? ')) continue;
    const path = statusPath(line);
    if (path.endsWith('/') || path === goalSource) continue;
    if (path.split('/').includes('node_modules')) continue;
    try {
      const file = join(root, path);
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) continue;
      const content = readFileSync(file, 'utf8');
      if (content.includes('\0')) continue; // binary
      const redacted = redactSecrets(content);
      redactionCount += redacted.count;
      const capped = cap(redacted.text, Math.min(MAX_UNTRACKED_FILE_CHARS, MAX_UNTRACKED_TOTAL_CHARS - untrackedChars));
      untrackedChars += capped.text.length;
      untrackedFiles.push({ path, content: capped.text, truncated: capped.truncated });
    } catch {
      /* vanished or unreadable: status still names it */
    }
  }

  return {
    isRepo: true,
    rootName: basename(root),
    branch,
    head,
    status: status.text,
    statusTruncated: status.truncated || statusLines.length > 500,
    changedFiles,
    diff: diff.text,
    diffTruncated: diff.truncated,
    diffStat: cap(rawStat.trim(), MAX_STAT_CHARS).text,
    untrackedFiles,
    excludedSecretCount: excluded.size,
    redactionCount,
  };
}

/** Build the handoff payload for `cwd`. Pure packaging: no network, no writes. */
export function buildCloudPayload(
  cwd: string,
  opts: { prompt?: string; env?: NodeJS.ProcessEnv; now?: () => number } = {},
): CloudPayload {
  const env = opts.env ?? process.env;
  const root = git(cwd, env, ['rev-parse', '--show-toplevel'])?.trim();
  const goalCandidates = [
    { file: join(cwd, '.argonaut', 'goal.json'), source: '.argonaut/goal.json' },
    ...(root && root !== cwd
      ? [{ file: join(root, '.argonaut', 'goal.json'), source: '.argonaut/goal.json' }]
      : []),
    { file: join(cwd, 'goal.json'), source: 'goal.json' },
    ...(root && root !== cwd ? [{ file: join(root, 'goal.json'), source: 'goal.json' }] : []),
  ];
  const { goal, goalSource, goalError } = readGoal(goalCandidates);
  const gitInfo = packageGit(cwd, env, goalSource);
  const rawPrompt = opts.prompt?.trim() ?? '';
  const prompt = rawPrompt === '' ? null : cap(rawPrompt, MAX_PROMPT_CHARS);
  return {
    kind: 'argonaut.cloud-handoff',
    version: 1,
    createdAt: new Date((opts.now ?? Date.now)()).toISOString(),
    client: { name: 'argonaut', version: VERSION },
    project: gitInfo.rootName ?? basename(cwd),
    prompt: prompt?.text ?? null,
    promptTruncated: prompt?.truncated ?? false,
    goal,
    goalSource,
    goalError,
    git: gitInfo,
  };
}

/* ------------------------------------------------------------------ */
/* Command                                                             */
/* ------------------------------------------------------------------ */

function summarize(payload: CloudPayload, endpoint: string): string {
  const { git: g } = payload;
  const promptPreview =
    payload.prompt === null
      ? '(none — goal only)'
      : JSON.stringify(payload.prompt.length > 120 ? `${payload.prompt.slice(0, 120)}…` : payload.prompt);
  const lines = [
    'Cloud handoff payload:',
    `  prompt: ${promptPreview}${payload.promptTruncated ? ' (truncated)' : ''}`,
    `  goal: ${payload.goalSource ?? '(none)'}${payload.goalError ? ` — ${payload.goalError}` : ''}`,
    g.isRepo
      ? `  branch: ${g.branch ?? '(detached)'}${g.head ? ` @ ${g.head.slice(0, 7)}` : ' (no commits yet)'}`
      : '  git: not a git repository (prompt/goal only)',
  ];
  if (g.isRepo) {
    const statusCount = g.status === '' ? 0 : g.status.split('\n').length;
    lines.push(
      `  status: ${statusCount} changed path(s)${g.statusTruncated ? ' (truncated)' : ''}`,
      `  diff: ${g.diff.length} chars across ${g.changedFiles.length} file(s)${g.diffTruncated ? ` (truncated at ${MAX_DIFF_CHARS})` : ''}`,
      `  untracked contents: ${g.untrackedFiles.length} file(s)`,
      `  excluded secret paths: ${g.excludedSecretCount}; redactions: ${g.redactionCount}`,
    );
  }
  lines.push(`  payload: ${Buffer.byteLength(JSON.stringify(payload))} bytes -> POST ${endpoint}`);
  return lines.join('\n');
}

/** Write the payload to `.argonaut/cloud-handoff.json`; null when unwritable. */
function packageLocally(cwd: string, payload: CloudPayload): string | null {
  try {
    mkdirSync(join(cwd, '.argonaut'), { recursive: true });
    writeFileSync(join(cwd, CLOUD_HANDOFF_FILE), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return CLOUD_HANDOFF_FILE;
  } catch {
    return null;
  }
}

async function resolveToken(opts: CloudOptions, env: NodeJS.ProcessEnv, now: () => number): Promise<string | null> {
  if (opts.token !== undefined) return opts.token?.trim() ? opts.token : null;
  try {
    const signIn = await loadSignIn(getKeychain(env));
    if (!signIn) return null;
    if (signIn.expiresAt !== null && signIn.expiresAt <= now()) return null;
    return signIn.token;
  } catch {
    return null; // unreadable keychain reads as "not signed in", never a crash
  }
}

/** Run `argonaut cloud …` and return its exit code. */
export async function cloudMain(argv: string[], opts: CloudOptions = {}): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((line: string) => process.stdout.write(line));
  const err = opts.err ?? ((line: string) => process.stderr.write(line));
  const now = opts.now ?? (() => Date.now());

  let dryRun = false;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      out(`${CLOUD_USAGE}\n`);
      return 0;
    } else if (arg === '--prompt') {
      const value = argv[++i];
      if (value === undefined) {
        err(`argonaut cloud: --prompt needs a value\n${CLOUD_USAGE}\n`);
        return 2;
      }
      words.push(value);
    } else if (arg.startsWith('--prompt=')) words.push(arg.slice('--prompt='.length));
    else if (arg === '--') words.push(...argv.slice(i + 1)), (i = argv.length);
    else if (arg.startsWith('-') && arg !== '-') {
      err(`argonaut cloud: unknown option ${arg}\n${CLOUD_USAGE}\n`);
      return 2;
    } else words.push(arg);
  }

  const payload = buildCloudPayload(cwd, { prompt: words.join(' '), env, now });
  if (payload.prompt === null && payload.goal === null) {
    err(
      `argonaut cloud: give a prompt, or create .argonaut/goal.json first` +
        `${payload.goalError ? ` (${payload.goalError})` : ''}.\n${CLOUD_USAGE}\n`,
    );
    return 2;
  }

  const endpoint = `${argoSite(env)}${CLOUD_HANDOFF_PATH}`;
  out(`${summarize(payload, endpoint)}\n`);
  if (dryRun) {
    out('Dry run: nothing sent, nothing written.\n');
    return 0;
  }

  const fail = (message: string): number => {
    const packaged = packageLocally(cwd, payload);
    err(
      `${message}\n` +
        (packaged
          ? `Payload packaged to ${packaged} — retry \`argonaut cloud\` once this is resolved.\n`
          : `Could not write ${CLOUD_HANDOFF_FILE} either; the payload was not saved.\n`),
    );
    return 1;
  };

  const token = await resolveToken(opts, env, now);
  if (!token) {
    return fail('Not signed in to Argo. Run `argonaut login`, then retry the cloud handoff.');
  }

  const fetchFn = opts.fetchFn ?? defaultArgoFetch;
  let status: number;
  let body: string;
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Argonaut-Version': VERSION,
      },
      body: JSON.stringify(payload),
    });
    status = res.status;
    body = await res.text();
  } catch (e) {
    return fail(`Cloud handoff could not reach Argo: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (status >= 200 && status < 300) {
    let detail = '';
    try {
      const data = JSON.parse(body) as { id?: unknown; url?: unknown; message?: unknown };
      if (typeof data.id === 'string') detail += ` id: ${data.id}`;
      if (typeof data.url === 'string') detail += `\n  ${data.url}`;
      if (typeof data.message === 'string') detail += `\n  ${data.message}`;
    } catch {
      /* a bare 2xx is still a successful handoff */
    }
    out(`Cloud handoff sent.${detail}\n`);
    return 0;
  }
  if (status === 404) {
    return fail(
      `Cloud handoff beta is not enabled server-side yet (HTTP 404 from ${endpoint}). ` +
        'Your payload was packaged locally instead of being sent.',
    );
  }
  if (status === 401 || status === 403) {
    return fail('Argo rejected the sign-in token. Run `argonaut login` again, then retry the cloud handoff.');
  }
  const detail = serverMessage(body);
  return fail(`Cloud handoff failed: HTTP ${status}${detail ? `: ${detail}` : ''}`);
}
