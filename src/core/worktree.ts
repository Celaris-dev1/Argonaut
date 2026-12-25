/**
 * worktree — a separate checkout for a session, so that several can work on one
 * repository at once and none of them touches the user's own files.
 *
 * Checkouts live in the data directory, each on its own `argonaut/<name>` branch.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { runProcess } from '../lib/process.ts';

const BRANCH_PREFIX = 'argonaut/';
const LOCAL_SETTINGS = '.argonaut/settings.local.jsonc';

export interface Worktree {
  name: string;
  branch: string;
  /** Root of the checkout. */
  path: string;
}

export interface OpenedWorktree extends Worktree {
  /** Root of the repository it was made from. */
  source: string;
  /** The folder in it that corresponds to where the user was. */
  cwd: string;
  /** The commit it started from, or undefined when it existed before. */
  base?: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = await runProcess({ file: 'git', args, cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBytes: 1024 * 1024 });
  if (run.exitCode !== 0) throw new Error(run.stderr.trim() || `git ${args[0]} failed`);
  return run.stdout.trim();
}

async function rootOf(cwd: string): Promise<string> {
  try {
    return await git(cwd, 'rev-parse', '--show-toplevel');
  } catch {
    throw new Error('worktrees need a git repository');
  }
}

/** Where a repository's checkouts live; the same from the repository and from a checkout. */
async function homeOf(cwd: string, dataDir: string): Promise<string> {
  const common = await realpath(await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const id = createHash('sha256').update(common).digest('hex').slice(0, 8);
  return join(dataDir, 'worktrees', `${basename(dirname(common))}-${id}`);
}

export async function openWorktree(cwd: string, dataDir: string, name = `w${Date.now().toString(36)}`): Promise<OpenedWorktree> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error('a worktree name may have letters, digits, - and _');
  const source = await rootOf(cwd);
  const path = join(await homeOf(cwd, dataDir), name);
  const branch = BRANCH_PREFIX + name;
  const inside = join(path, relative(await realpath(source), await realpath(cwd)));
  if (existsSync(path)) return { name, branch, path, source, cwd: existsSync(inside) ? inside : path };

  await mkdir(dirname(path), { recursive: true });
  let hasBranch = true;
  await git(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).catch(() => (hasBranch = false));
  await git(source, 'worktree', 'add', '--quiet', ...(hasBranch ? [path, branch] : ['-b', branch, path]));
  const base = await git(path, 'rev-parse', 'HEAD');
  // Rules the user approved here are usually not committed.
  if (existsSync(join(source, LOCAL_SETTINGS)) && !existsSync(join(path, LOCAL_SETTINGS))) {
    await mkdir(join(path, '.argonaut'), { recursive: true });
    await copyFile(join(source, LOCAL_SETTINGS), join(path, LOCAL_SETTINGS));
  }
  return { name, branch, path, source, cwd: existsSync(inside) ? inside : path, base };
}

export async function listWorktrees(cwd: string, dataDir: string): Promise<Worktree[]> {
  await rootOf(cwd);
  const home = await realpath(await homeOf(cwd, dataDir)).catch(() => null);
  if (home === null) return [];
  const listed = await git(cwd, 'worktree', 'list', '--porcelain');
  return listed.split('\n\n').flatMap((entry) => {
    const listedPath = /^worktree (.+)$/m.exec(entry)?.[1];
    if (listedPath === undefined) return [];
    // Git prints forward slashes, also on Windows.
    const path = resolve(listedPath);
    if (relative(home, dirname(path)) !== '') return [];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? '(detached)';
    return [{ name: basename(path), branch, path }];
  });
}

async function hasUncommitted(tree: Worktree): Promise<boolean> {
  const changed = (await git(tree.path, 'status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean);
  return changed.some((line) => !line.endsWith(LOCAL_SETTINGS));
}

/** Remove a checkout. Its branch goes too when it is merged; other work is never lost silently. */
export async function removeWorktree(cwd: string, dataDir: string, name: string, force = false): Promise<{ branchKept: boolean }> {
  const tree = (await listWorktrees(cwd, dataDir)).find((t) => t.name === name);
  if (!tree) throw new Error(`no worktree named ${name}`);
  if (!force && (await hasUncommitted(tree))) throw new Error(`${name} has uncommitted changes; use --force to discard them`);
  await git(cwd, 'worktree', 'remove', '--force', tree.path);
  try {
    await git(cwd, 'branch', '--quiet', '-d', tree.branch);
    return { branchKept: false };
  } catch {
    return { branchKept: true };
  }
}

/** After a session: remove the checkout if nothing happened in it. Returns whether it is still there. */
export async function closeWorktree(tree: OpenedWorktree, dataDir: string): Promise<boolean> {
  if (tree.base === undefined || (await hasUncommitted(tree)) || (await git(tree.path, 'rev-parse', 'HEAD')) !== tree.base) return true;
  await removeWorktree(tree.source, dataDir, tree.name);
  return false;
}
