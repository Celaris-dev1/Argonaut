/** git — cheap, read-only facts about the checkout a folder belongs to (no subprocess). */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The `.git` directory for `cwd`, following parents and linked worktrees. */
function gitDir(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const candidate = join(dir, '.git');
    try {
      if (statSync(candidate).isDirectory()) return candidate;
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(candidate, 'utf8'));
      if (match) return resolve(dir, match[1]!.trim());
    } catch {
      // Not here: look in the parent.
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Current branch, the short commit when detached, or '' outside a git checkout. */
export function gitBranch(cwd: string): string {
  const dir = gitDir(cwd);
  if (dir === undefined) return '';
  try {
    const head = readFileSync(join(dir, 'HEAD'), 'utf8').trim();
    const match = /^ref: refs\/heads\/(.+)$/.exec(head);
    return match ? match[1]! : head.slice(0, 8);
  } catch {
    return '';
  }
}
