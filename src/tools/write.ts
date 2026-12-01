import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import type { Tool, ToolCtx } from './interface';
import type { ToolOutput } from '../core/types';

/**
 * `write` tool (contract §2).
 *
 * - Creates parent directories as needed.
 * - Refuses to overwrite an existing file that has not been read in this session
 *   (the read set lives in `SessionStore.readHash` / `markRead`).
 * - Detects stale files: if the on-disk hash no longer matches the hash recorded
 *   when the file was read, the write is rejected with `Codes.StaleFile`.
 * - Returns a bounded diff summary in the tool output.
 * - Paths are treated literally: no shell expansion (`~`, `$VAR`, globs) is applied.
 */

export interface WriteInput {
  path: string;
  content: string;
}

/** Maximum number of diff body lines included in the tool output. */
const MAX_DIFF_BODY_LINES = 60;
/** Number of unchanged context lines shown around a change. */
const CONTEXT_LINES = 2;

function sha256(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Split text into lines without inventing a trailing empty line. */
function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/** Resolve a model-supplied path against the project dir without shell expansion. */
function resolveTarget(cwd: string, rawPath: string): string {
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
}

/** Display path: relative to cwd when inside it, absolute otherwise. */
function displayPath(cwd: string, absPath: string): string {
  const rel = relative(cwd, absPath);
  if (rel === '') return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return absPath;
  return rel;
}

/**
 * The read tool may have recorded the hash under the absolute path, the raw
 * model-supplied path, or a cwd-relative path. Accept any of them.
 */
async function lookupReadHash(
  ctx: ToolCtx,
  absPath: string,
  rawPath: string,
): Promise<string | null> {
  const candidates: string[] = [];
  const push = (p: string | undefined) => {
    if (typeof p === 'string' && p.length > 0 && !candidates.includes(p)) candidates.push(p);
  };
  push(absPath);
  push(rawPath);
  push(relative(ctx.cwd, absPath));

  for (const candidate of candidates) {
    const hash = await ctx.sessions.readHash(ctx.sessionId, candidate);
    if (typeof hash === 'string' && hash.length > 0) return hash;
  }
  return null;
}

interface LineDiff {
  added: number;
  removed: number;
  body: string[];
}

/**
 * Cheap line diff: trims the common prefix/suffix, then reports the changed
 * middle region with a little context. Exact enough for a summary and O(n).
 */
function diffLines(before: string[], after: string[]): LineDiff {
  let start = 0;
  const maxStart = Math.min(before.length, after.length);
  while (start < maxStart && before[start] === after[start]) start += 1;

  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }

  const removedLines = before.slice(start, endBefore);
  const addedLines = after.slice(start, endAfter);

  const body: string[] = [];
  for (const line of before.slice(Math.max(0, start - CONTEXT_LINES), start)) body.push(` ${line}`);
  for (const line of removedLines) body.push(`-${line}`);
  for (const line of addedLines) body.push(`+${line}`);
  for (const line of after.slice(endAfter, Math.min(after.length, endAfter + CONTEXT_LINES))) {
    body.push(` ${line}`);
  }

  let capped = body;
  if (body.length > MAX_DIFF_BODY_LINES) {
    capped = body.slice(0, MAX_DIFF_BODY_LINES);
    capped.push(`... (${body.length - MAX_DIFF_BODY_LINES} more diff lines)`);
  }

  return { added: addedLines.length, removed: removedLines.length, body: capped };
}

function buildSummary(relPath: string, before: string[] | null, after: string[]): string {
  if (before === null) {
    const count = after.length;
    return `Created ${relPath} (${count} line${count === 1 ? '' : 's'})`;
  }

  const diff = diffLines(before, after);
  if (diff.added === 0 && diff.removed === 0) {
    return `Updated ${relPath} (no changes)`;
  }

  const header = `Updated ${relPath} (+${diff.added} -${diff.removed})`;
  if (diff.body.length === 0) return header;
  return [header, `--- a/${relPath}`, `+++ b/${relPath}`, ...diff.body].join('\n');
}

async function execute(input: WriteInput, ctx: ToolCtx): Promise<ToolOutput> {
  if (ctx.signal.aborted) {
    throw new ArgoError(Codes.Abort, 'write: aborted before execution');
  }

  const rawPath = typeof input?.path === 'string' ? input.path.trim() : '';
  if (rawPath.length === 0) {
    throw new ArgoError(Codes.ToolFailed, 'write: "path" is required and must be a non-empty string');
  }
  if (typeof input?.content !== 'string') {
    throw new ArgoError(Codes.ToolFailed, 'write: "content" is required and must be a string');
  }
  const content = input.content;

  const absPath = resolveTarget(ctx.cwd, rawPath);
  const relPath = displayPath(ctx.cwd, absPath);

  // Inspect the existing target (if any).
  let existing: string | null = null;
  try {
    const info = await stat(absPath);
    if (info.isDirectory()) {
      throw new ArgoError(Codes.ToolFailed, `write: ${relPath} is a directory, not a file`);
    }
    existing = await readFile(absPath, 'utf8');
  } catch (err) {
    if (err instanceof ArgoError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new ArgoError(Codes.ToolFailed, `write: cannot inspect ${relPath}: ${errorMessage(err)}`, err);
    }
    existing = null;
  }

  if (existing !== null) {
    const recordedHash = await lookupReadHash(ctx, absPath, rawPath);
    if (recordedHash === null) {
      throw new ArgoError(
        Codes.ToolFailed,
        `write: ${relPath} already exists and has not been read in this session; read it first (or use edit)`,
      );
    }
    const currentHash = sha256(existing);
    if (recordedHash !== currentHash) {
      throw new ArgoError(
        Codes.StaleFile,
        `write: ${relPath} changed on disk since it was read; re-read it before writing`,
      );
    }
  }

  try {
    await mkdir(dirname(absPath), { recursive: true });
  } catch (err) {
    throw new ArgoError(
      Codes.ToolFailed,
      `write: cannot create parent directories for ${relPath}: ${errorMessage(err)}`,
      err,
    );
  }

  try {
    await writeFile(absPath, content, 'utf8');
  } catch (err) {
    throw new ArgoError(Codes.ToolFailed, `write: failed to write ${relPath}: ${errorMessage(err)}`, err);
  }

  // Record the fresh hash so later writes/edits in this session see a clean state.
  try {
    await ctx.sessions.markRead(ctx.sessionId, absPath, sha256(content));
  } catch {
    // The file is already on disk; a read-set bookkeeping failure must not fail the write.
  }

  const before = existing === null ? null : splitLines(existing);
  const after = splitLines(content);

  return { text: buildSummary(relPath, before, after) };
}

export const writeTool: Tool<WriteInput> = {
  name: 'write',
  description:
    'Create a file with the given content, creating parent directories as needed. ' +
    'Overwriting an existing file requires that the file was read earlier in this session.',
  schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path, relative to the project root or absolute. No shell expansion is applied.',
      },
      content: {
        type: 'string',
        description: 'The complete content to write to the file.',
      },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  isReadOnly: false,
  concurrencySafe: false,
  execute,
};

export const tool = writeTool;
export default writeTool;
