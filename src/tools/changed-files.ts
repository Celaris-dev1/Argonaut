/** changed-files — which files a call touches, for permission checks and follow-up work. */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parsePatch } from './patch.ts';
import type { PatchOp } from './patch.ts';

const SINGLE_FILE_TOOLS = new Set(['write', 'edit', 'multiedit']);

function patchOps(input: Record<string, unknown>): PatchOp[] {
  try {
    return typeof input.patch === 'string' ? parsePatch(input.patch).ops : [];
  } catch {
    return []; // The tool itself reports a malformed patch.
  }
}

/** Every path a patch names, deletions included. */
export function patchPaths(input: Record<string, unknown>): string[] {
  return patchOps(input).map((op) => op.path);
}

/** Absolute paths of the files that exist after the call and may have new content. */
export function changedFiles(tool: string, input: Record<string, unknown>, cwd: string): string[] {
  const paths =
    tool === 'patch'
      ? patchOps(input)
          .filter((op) => op.kind !== 'delete')
          .map((op) => op.path)
      : SINGLE_FILE_TOOLS.has(tool) && typeof input.path === 'string'
        ? [input.path]
        : [];
  return paths.map((p) => {
    const expanded = p.startsWith('~/') && tool !== 'patch' ? join(homedir(), p.slice(2)) : p;
    return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  });
}
