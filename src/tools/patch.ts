/**
 * `patch` tool (contract §2).
 *
 * Applies a multi-file patch expressed in the "Add / Update / Delete File"
 * envelope format. Unlike a unified diff, this format is line-oriented and
 * carries no line numbers, so it is robust against small drift and needs no
 * fuzz: every hunk must match exactly, or the whole patch is rejected.
 *
 * Grammar (whitespace-insensitive around the markers):
 *
 *   *** Begin Patch
 *   *** Add File: path/to/new.ts
 *   +line one
 *   +line two
 *   *** Update File: path/to/existing.ts
 *   @@ optional context label @@
 *    unchanged line
 *   -removed line
 *   +added line
 *   *** Delete File: path/to/gone.ts
 *   *** End Patch
 *
 * Rules:
 *   - `Add File` fails if the file already exists.
 *   - `Delete File` fails if the file is missing.
 *   - `Update File` hunks are matched exactly (no fuzz). A hunk whose context
 *     does not appear is an error naming the file and hunk index.
 *   - An empty `Update File` block (no hunks) is a no-op touch.
 *   - Every file is validated before anything is written; writes then go
 *     through a temp file + rename so a failure mid-way never leaves a
 *     half-written file. If a later write fails, earlier writes are rolled
 *     back to their original contents.
 *
 * All failures are `ArgoError` with `Codes.ToolFailed` and a message that
 * starts with the offending path, so the model can fix one file at a time.
 */
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

/** Marker that opens a patch document. */
const BEGIN = '*** Begin Patch';
/** Marker that closes a patch document. */
const END = '*** End Patch';

const ADD_RE = /^\*\*\* Add File:\s*(.+?)\s*$/;
const UPDATE_RE = /^\*\*\* Update File:\s*(.+?)\s*$/;
const DELETE_RE = /^\*\*\* Delete File:\s*(.+?)\s*$/;
const HUNK_RE = /^@@(?: (.*?))? @@\s*$/;

export type PatchOpKind = 'add' | 'update' | 'delete';

export interface PatchHunk {
  /** Optional `@@ label @@` text, kept for error messages only. */
  label?: string;
  /** Context + removed lines, in order, that must match the file exactly. */
  before: string[];
  /** Context + added lines, in order, that replace `before`. */
  after: string[];
}

export interface PatchOp {
  kind: PatchOpKind;
  /** Path exactly as written in the patch (relative to cwd unless absolute). */
  path: string;
  /** Content for `add` ops (no trailing newline unless the patch had one). */
  content?: string;
  /** Hunks for `update` ops. */
  hunks?: PatchHunk[];
}

export interface ParsedPatch {
  ops: PatchOp[];
}

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Normalise CRLF to LF so patches authored on any platform match. */
function normaliseNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Split text into lines without a trailing empty element. A file ending in a
 * newline and one that does not are treated identically for matching; the
 * trailing-newline state is preserved separately when writing.
 */
function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function endsWithNewline(text: string): boolean {
  return text.length > 0 && text.endsWith('\n');
}

/**
 * Parse a patch document into operations. Throws `Codes.ToolFailed` with a
 * message pointing at the line number for any structural problem.
 */
export function parsePatch(patchText: string): ParsedPatch {
  if (typeof patchText !== 'string' || patchText.trim() === '') {
    fail('patch: empty patch text');
  }

  const rawLines = normaliseNewlines(patchText).split('\n');

  // Locate the envelope. Leading/trailing blank lines are tolerated.
  let start = -1;
  let end = -1;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (line === BEGIN) {
      start = i;
      break;
    }
  }
  if (start === -1) fail(`patch: missing "${BEGIN}" marker`);
  for (let i = rawLines.length - 1; i > start; i--) {
    if (rawLines[i].trim() === END) {
      end = i;
      break;
    }
  }
  if (end === -1) fail(`patch: missing "${END}" marker`);

  const body = rawLines.slice(start + 1, end);
  const ops: PatchOp[] = [];

  let i = 0;
  while (i < body.length) {
    const line = body[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      i++;
      continue;
    }

    const add = ADD_RE.exec(trimmed);
    const update = UPDATE_RE.exec(trimmed);
    const del = DELETE_RE.exec(trimmed);

    if (add) {
      const path = add[1];
      i++;
      const contentLines: string[] = [];
      while (i < body.length) {
        const next = body[i];
        const nextTrimmed = next.trim();
        if (ADD_RE.test(nextTrimmed) || UPDATE_RE.test(nextTrimmed) || DELETE_RE.test(nextTrimmed)) break;
        if (nextTrimmed === '') {
          // Blank line inside an Add block is a blank content line.
          contentLines.push('');
          i++;
          continue;
        }
        if (next.startsWith('+')) {
          contentLines.push(next.slice(1));
          i++;
          continue;
        }
        fail(`patch: ${path}: Add File lines must start with "+" (line ${start + i + 2})`);
      }
      // Drop trailing blank lines that were only separators before the next op.
      while (contentLines.length > 0 && contentLines[contentLines.length - 1] === '') contentLines.pop();
      ops.push({
        kind: 'add',
        path,
        content: contentLines.length > 0 ? contentLines.join('\n') + '\n' : '',
      });
      continue;
    }

    if (del) {
      ops.push({ kind: 'delete', path: del[1] });
      i++;
      continue;
    }

    if (update) {
      const path = update[1];
      i++;
      const hunks: PatchHunk[] = [];
      let current: PatchHunk | null = null;

      const flush = () => {
        if (current) {
          hunks.push(current);
          current = null;
        }
      };

      while (i < body.length) {
        const next = body[i];
        const nextTrimmed = next.trim();
        if (ADD_RE.test(nextTrimmed) || UPDATE_RE.test(nextTrimmed) || DELETE_RE.test(nextTrimmed)) break;

        const hunkMatch = HUNK_RE.exec(nextTrimmed);
        if (hunkMatch) {
          flush();
          current = { label: hunkMatch[1], before: [], after: [] };
          i++;
          continue;
        }

        if (nextTrimmed === '') {
          // Blank line: treat as a context blank line when inside a hunk.
          if (current) {
            current.before.push('');
            current.after.push('');
          }
          i++;
          continue;
        }

        const marker = next[0];
        const text = next.slice(1);
        if (marker === ' ') {
          if (!current) fail(`patch: ${path}: context line before any "@@" hunk (line ${start + i + 2})`);
          current!.before.push(text);
          current!.after.push(text);
        } else if (marker === '-') {
          if (!current) fail(`patch: ${path}: removed line before any "@@" hunk (line ${start + i + 2})`);
          current!.before.push(text);
        } else if (marker === '+') {
          if (!current) fail(`patch: ${path}: added line before any "@@" hunk (line ${start + i + 2})`);
          current!.after.push(text);
        } else {
          fail(`patch: ${path}: unexpected line "${next}" (line ${start + i + 2})`);
        }
        i++;
      }
      flush();
      ops.push({ kind: 'update', path, hunks });
      continue;
    }

    fail(`patch: unexpected line "${line}" (line ${start + i + 2})`);
  }

  if (ops.length === 0) fail('patch: no file operations found between markers');
  return { ops };
}

/** Resolve a patch path against the tool cwd. Absolute paths pass through. */
function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/**
 * Apply a single hunk to `lines`, returning the new line array. Matching is
 * exact and non-overlapping; the first match wins. Throws with a per-file,
 * per-hunk message when the context is absent.
 */
function applyHunk(path: string, lines: string[], hunk: PatchHunk, index: number): string[] {
  const { before, after } = hunk;
  const label = hunk.label ? ` (@@ ${hunk.label} @@)` : '';

  if (before.length === 0) {
    // Pure insertion with no context: append at end of file.
    return [...lines, ...after];
  }

  const limit = lines.length - before.length;
  for (let start = 0; start <= limit; start++) {
    let ok = true;
    for (let k = 0; k < before.length; k++) {
      if (lines[start + k] !== before[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return [...lines.slice(0, start), ...after, ...lines.slice(start + before.length)];
    }
  }

  const preview = before.slice(0, 3).join('\\n');
  fail(
    `patch: ${path}: hunk ${index + 1}${label} did not match any location ` +
      `(expected: ${JSON.stringify(preview)}${before.length > 3 ? '…' : ''})`,
  );
}

/** Apply all hunks of an update op to the file's current text. */
export function applyHunks(path: string, text: string, hunks: PatchHunk[]): string {
  let lines = splitLines(normaliseNewlines(text));
  const hadTrailingNewline = endsWithNewline(normaliseNewlines(text));

  for (let i = 0; i < hunks.length; i++) {
    lines = applyHunk(path, lines, hunks[i], i);
  }

  if (lines.length === 0) return '';
  // Preserve the original trailing-newline convention unless the patch
  // explicitly added lines (in which case a trailing newline is conventional).
  const trailing = hadTrailingNewline || hunks.some((h) => h.after.length > 0);
  return lines.join('\n') + (trailing ? '\n' : '');
}

interface PlannedWrite {
  abs: string;
  /** Original content, or null when the file did not exist. */
  original: string | null;
  /** New content, or null to delete. */
  next: string | null;
}

/** Write `content` to `abs` atomically via a sibling temp file + rename. */
function atomicWrite(abs: string, content: string): void {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.argo-patch-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, abs);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
}

function readIfFile(abs: string): string | null {
  try {
    const st = statSync(abs);
    if (!st.isFile()) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Plan every operation against the filesystem, validating existence rules and
 * computing the final content. Nothing is written here.
 */
function plan(ops: PatchOp[], cwd: string): PlannedWrite[] {
  const writes: PlannedWrite[] = [];
  const seen = new Set<string>();

  for (const op of ops) {
    const abs = resolvePath(cwd, op.path);
    if (seen.has(abs)) fail(`patch: ${op.path}: file appears more than once in the patch`);
    seen.add(abs);

    const existing = readIfFile(abs);

    if (op.kind === 'add') {
      if (existing !== null) fail(`patch: ${op.path}: Add File but the file already exists`);
      writes.push({ abs, original: null, next: op.content ?? '' });
      continue;
    }

    if (op.kind === 'delete') {
      if (existing === null) fail(`patch: ${op.path}: Delete File but the file does not exist`);
      writes.push({ abs, original: existing, next: null });
      continue;
    }

    // update
    if (existing === null) fail(`patch: ${op.path}: Update File but the file does not exist`);
    const hunks = op.hunks ?? [];
    const next = hunks.length === 0 ? existing : applyHunks(op.path, existing, hunks);
    writes.push({ abs, original: existing, next });
  }

  return writes;
}

/** Apply planned writes, rolling back earlier files if a later write fails. */
function commit(writes: PlannedWrite[]): void {
  const done: PlannedWrite[] = [];
  try {
    for (const w of writes) {
      if (w.next === null) {
        rmSync(w.abs, { force: true });
      } else {
        atomicWrite(w.abs, w.next);
      }
      done.push(w);
    }
  } catch (err) {
    // Roll back in reverse order.
    for (let i = done.length - 1; i >= 0; i--) {
      const w = done[i];
      try {
        if (w.original === null) {
          rmSync(w.abs, { force: true });
        } else {
          atomicWrite(w.abs, w.original);
        }
      } catch {
        /* best effort */
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new ArgoError(Codes.ToolFailed, `patch: write failed: ${message}`, err);
  }
}

/** Human-readable summary of what a patch did. */
function summarise(writes: PlannedWrite[], ops: PatchOp[]): string {
  const lines: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const w = writes[i];
    if (op.kind === 'add') {
      const count = splitLines(w.next ?? '').length;
      lines.push(`A ${op.path} (+${count})`);
    } else if (op.kind === 'delete') {
      const count = splitLines(w.original ?? '').length;
      lines.push(`D ${op.path} (-${count})`);
    } else {
      const before = splitLines(w.original ?? '').length;
      const after = splitLines(w.next ?? '').length;
      const delta = after - before;
      const sign = delta >= 0 ? `+${delta}` : `${delta}`;
      lines.push(`M ${op.path} (${sign})`);
    }
  }
  return lines.join('\n');
}

export interface PatchInput {
  patch: string;
}

const schema: Record<string, unknown> = {
  type: 'object',
  properties: {
    patch: {
      type: 'string',
      description:
        'Patch text using the "*** Begin Patch" / "*** Add File:" / "*** Update File:" / ' +
        '"*** Delete File:" / "*** End Patch" envelope. Update hunks use "@@" headers with ' +
        'leading space (context), "-" (remove) and "+" (add) lines.',
    },
  },
  required: ['patch'],
  additionalProperties: false,
};

export const patchTool: Tool<PatchInput> = {
  name: 'patch',
  description:
    'Apply a multi-file patch atomically. Supports adding, updating and deleting files in one ' +
    'call. Update hunks must match the current file exactly (no fuzz); if any file fails, no ' +
    'file is changed.',
  schema,
  isReadOnly: false,
  concurrencySafe: false,

  async execute(input: PatchInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'patch: aborted before execution');

    if (!isRecord(input) || typeof input.patch !== 'string') {
      fail('patch: input.patch must be a string');
    }

    const { ops } = parsePatch(input.patch);
    const writes = plan(ops, ctx.cwd);

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'patch: aborted before write');

    commit(writes);

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'patch: aborted after write');

    const text = summarise(writes, ops);
    ctx.emitProgress?.(text);
    return { text };
  },
};

export default patchTool;
