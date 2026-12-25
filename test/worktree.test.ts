/** Sessions in their own checkout. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeWorktreeFlag } from '../src/cli/worktree.ts';
import { closeWorktree, listWorktrees, openWorktree, removeWorktree } from '../src/core/worktree.ts';

let root: string;
let repo: string;
let data: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'argo-worktree-')));
  repo = join(root, 'repo');
  data = join(root, 'data');
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src/a.txt'), 'one\n');
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'first');
  await mkdir(join(repo, '.argonaut'));
  await writeFile(join(repo, '.argonaut/settings.local.jsonc'), '{}');
});
afterEach(() => rm(root, { recursive: true, force: true }));

test('opens at the same folder, on its own branch, with local settings', async () => {
  const tree = await openWorktree(join(repo, 'src'), data, 'fix');
  expect(tree.cwd).toBe(join(tree.path, 'src'));
  expect(await git(tree.path, 'branch', '--show-current')).toBe('argonaut/fix');
  expect(existsSync(join(tree.path, '.argonaut/settings.local.jsonc'))).toBe(true);
  await writeFile(join(tree.cwd, 'a.txt'), 'two\n');
  expect(await readFile(join(repo, 'src/a.txt'), 'utf8')).toBe('one\n');
  expect((await listWorktrees(repo, data)).map((t) => t.name)).toEqual(['fix']);
  // The same name comes back to the same work.
  expect((await openWorktree(repo, data, 'fix')).path).toBe(tree.path);
});

test('an untouched checkout goes away by itself', async () => {
  const tree = await openWorktree(repo, data);
  expect(await closeWorktree(tree, data)).toBe(false);
  expect(existsSync(tree.path)).toBe(false);
  expect(await git(repo, 'branch', '--list', 'argonaut/*')).toBe('');
});

test('changed or committed work is kept until the user says otherwise', async () => {
  const tree = await openWorktree(repo, data, 'work');
  await writeFile(join(tree.path, 'new.txt'), 'x');
  expect(await closeWorktree(tree, data)).toBe(true);
  await expect(removeWorktree(repo, data, 'work')).rejects.toThrow('uncommitted');
  await git(tree.path, 'add', 'new.txt');
  await git(tree.path, 'commit', '-qm', 'second');
  expect(await closeWorktree(tree, data)).toBe(true);
  expect(await removeWorktree(repo, data, 'work')).toEqual({ branchKept: true });
  expect(await git(repo, 'branch', '--list', 'argonaut/work')).toContain('argonaut/work');
});

test('names cannot escape the folder, and a repository is needed', async () => {
  await expect(openWorktree(repo, data, '../x')).rejects.toThrow('name');
  await expect(openWorktree(root, data)).rejects.toThrow('git repository');
  await expect(removeWorktree(repo, data, 'nothing')).rejects.toThrow('no worktree');
});

test('the flag is taken out of the arguments', () => {
  expect(takeWorktreeFlag(['-p', 'hi', '--worktree=x'])).toEqual({ argv: ['-p', 'hi'], wanted: true, name: 'x' });
  expect(takeWorktreeFlag(['--worktree', 'fix it'])).toEqual({ argv: ['fix it'], wanted: true });
  expect(takeWorktreeFlag(['--', '--worktree']).wanted).toBe(false);
});
