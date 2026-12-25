/** `argonaut worktree` and the `--worktree` flag. */
import { configHome } from '../config/loader.ts';
import { copyTrust } from '../config/trust.ts';
import { closeWorktree, listWorktrees, openWorktree, removeWorktree } from '../core/worktree.ts';
import { resolvePaths } from '../lib/paths.ts';
import type { CliIO } from './mcp.ts';

export async function worktreeMain(argv: string[], io: CliIO): Promise<number> {
  const dataDir = resolvePaths(io.env).data;
  const [command = 'list', ...rest] = argv;
  const name = rest.find((a) => !a.startsWith('-'));
  try {
    if (command === 'list') {
      const trees = await listWorktrees(io.cwd, dataDir);
      if (trees.length === 0) io.out('No worktrees. Start one with: argonaut --worktree\n');
      for (const t of trees) io.out(`${t.name}  ${t.branch}  ${t.path}\n`);
      return 0;
    }
    if (command === 'remove' && name) {
      const { branchKept } = await removeWorktree(io.cwd, dataDir, name, rest.includes('--force'));
      io.out(`removed ${name}${branchKept ? `; branch argonaut/${name} has unmerged commits and was kept` : ''}\n`);
      return 0;
    }
  } catch (err) {
    io.err(`worktree: ${(err as Error).message}\n`);
    return 1;
  }
  io.err('Usage: argonaut worktree list | remove [--force] <name>\n');
  return 2;
}

/** Take `--worktree` or `--worktree=<name>` out of the arguments. */
export function takeWorktreeFlag(argv: string[]): { argv: string[]; wanted: boolean; name?: string } {
  // After `--`, or as another flag's value, it is not ours; both are rare enough to look only before `--`.
  const end = argv.indexOf('--') < 0 ? argv.length : argv.indexOf('--');
  const at = argv.findIndex((a, i) => i < end && (a === '--worktree' || a.startsWith('--worktree=')));
  if (at < 0) return { argv, wanted: false };
  const name = argv[at]!.split('=')[1];
  return { argv: argv.filter((_, i) => i !== at), wanted: true, ...(name ? { name } : {}) };
}

/** Run `session` in a worktree, then say where the work is or tidy up. */
export async function inWorktree(name: string | undefined, io: CliIO, session: (cwd: string) => Promise<number>): Promise<number> {
  const dataDir = resolvePaths(io.env).data;
  let tree;
  try {
    tree = await openWorktree(io.cwd, dataDir, name);
    await copyTrust(configHome(io.env), tree.source, tree.path);
  } catch (err) {
    io.err(`worktree: ${(err as Error).message}\n`);
    return 1;
  }
  io.err(`working in ${tree.path} on ${tree.branch}\n`);
  const code = await session(tree.cwd);
  try {
    if (await closeWorktree(tree, dataDir)) {
      io.err(`Work kept on branch ${tree.branch} in ${tree.path}\nRemove it with: argonaut worktree remove ${tree.name}\n`);
    }
  } catch (err) {
    io.err(`worktree: ${(err as Error).message}\n`);
  }
  return code;
}
