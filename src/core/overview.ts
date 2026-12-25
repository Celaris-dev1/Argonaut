/**
 * What the project looked like when the session started: its files and uncommitted changes.
 *
 * Nearly every task begins with looking this up. Having it in the prompt saves those steps. It is
 * taken once per session and then stays the same, so that providers can cache the prompt.
 */
const MAX_CHARS = 2_500;
const MAX_CHANGES = 20;
const MAX_SESSIONS = 50;
const GIT_TIMEOUT_MS = 2_000;

const taken = new Map<string, string[]>();

/** Lines for the prompt. Empty outside a git repository. */
export function projectOverview(sessionId: string, cwd: string): string[] {
  const key = `${sessionId}\0${cwd}`;
  const known = taken.get(key);
  if (known) return known;
  const lines = look(cwd);
  if (taken.size >= MAX_SESSIONS) taken.delete(taken.keys().next().value!);
  taken.set(key, lines);
  return lines;
}

function look(cwd: string): string[] {
  const files = git(cwd, 'ls-files', '-z')?.split('\0').filter(Boolean).map(oneLine);
  if (!files) return [];
  const lines: string[] = [];
  const changes = git(cwd, 'status', '--porcelain')?.split('\n').filter(Boolean);
  if (changes) {
    lines.push(`Uncommitted changes at the start of the session: ${changes.length === 0 ? 'none' : ''}`.trimEnd());
    lines.push(...changes.slice(0, MAX_CHANGES));
    if (changes.length > MAX_CHANGES) lines.push(`and ${changes.length - MAX_CHANGES} more`);
  }
  if (files.length > 0) lines.push('', '# Files at the start of the session', listFiles(files, MAX_CHARS));
  return lines;
}

/** A file name can hold line breaks. It must not be able to pass for a line of the prompt. */
function oneLine(name: string): string {
  return name.replace(/\p{Cc}/gu, '?');
}

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    const run = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', timeout: GIT_TIMEOUT_MS });
    return run.exitCode === 0 ? run.stdout.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One line per folder: `src/lib/: a.ts b.ts`. When that is too long, the deepest folders are folded
 * into their parents, `src/ (120 files)`, until it fits.
 */
export function listFiles(files: string[], maxChars: number): string {
  const depth = Math.max(...files.map((f) => f.split('/').length - 1));
  for (let level = depth; level >= 0; level--) {
    const text = render(files, level);
    if (text.length <= maxChars) return text;
  }
  return `${files.length} files`;
}

function render(files: string[], level: number): string {
  const names = new Map<string, string[]>();
  const folded = new Map<string, number>();
  for (const file of [...files].sort()) {
    const parts = file.split('/');
    if (parts.length - 1 > level) {
      const dir = parts.slice(0, level + 1).join('/');
      folded.set(dir, (folded.get(dir) ?? 0) + 1);
      continue;
    }
    const dir = parts.slice(0, -1).join('/');
    names.set(dir, [...(names.get(dir) ?? []), parts.at(-1)!]);
  }
  const lines = [...names].map(([dir, list]) => `${dir === '' ? '.' : dir}/: ${list.join(' ')}`);
  lines.push(...[...folded].map(([dir, count]) => `${dir}/ (${count} files)`));
  return lines.sort().join('\n');
}
