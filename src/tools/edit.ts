/**
 * edit tool (contract §2).
 *
 * Replaces an exact snippet in a text file:
 *
 *   { path, old, new, replace_all? }
 *
 * Rules:
 *  - `old` must match exactly once unless `replace_all` is set; a zero-match or
 *    ambiguous match fails with `tool.failed` and leaves the file untouched.
 *  - The file must have been read in this session (the read tool records a
 *    content hash via `SessionStore.markRead`). Editing an unread file fails.
 *  - If the on-disk content no longer matches the hash recorded at read time the
 *    file changed underneath us: we throw `tool.stale_file` so the model re-reads
 *    instead of clobbering someone else's work.
 *  - Writes are atomic (temp file + rename) and the read hash is refreshed so a
 *    follow-up edit in the same turn does not look stale.
 *  - The result text carries a word-level diff of the replaced block.
 *  - A leading UTF-8 BOM is preserved across the edit.
 *
 * Paths are resolved against `ctx.cwd`; no shell expansion (globs, `$VAR`, `*`)
 * is ever performed on model supplied paths (§21). A leading `~` is expanded.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ArgoError, Codes } from '../core/errors.ts';
import type { ToolOutput } from '../core/types.ts';
import type { Tool, ToolCtx } from './interface.ts';

export interface EditInput {
  path: string;
  old: string;
  new: string;
  replace_all?: boolean;
}

/** Cap on how many diff lines we render for one edit. */
const MAX_DIFF_LINES = 120;

/** Cap on LCS work; beyond this we fall back to a plain block diff. */
const MAX_LCS_CELLS = 250_000;

/** UTF-8 byte-order mark. */
const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, message);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`edit: "${field}" must be a string`);
  return value;
}

interface NormalizedEdit {
  path: string;
  old: string;
  new: string;
  replaceAll: boolean;
}

function normalizeInput(input: EditInput): NormalizedEdit {
  if (input === null || typeof input !== 'object') fail('edit: input must be an object');

  const rawPath = requireString(input.path, 'path');
  if (rawPath.trim() === '') fail('edit: "path" must not be empty');

  const old = requireString(input.old, 'old');
  if (old === '') fail('edit: "old" must not be empty (use write to create files)');

  const replacement = requireString(input.new, 'new');

  if (input.replace_all !== undefined && typeof input.replace_all !== 'boolean') {
    fail('edit: "replace_all" must be a boolean');
  }

  if (old === replacement) fail('edit: "old" and "new" are identical — nothing to change');

  return { path: rawPath, old, new: replacement, replaceAll: input.replace_all === true };
}

/* ------------------------------------------------------------------ */
/* Paths & hashing                                                     */
/* ------------------------------------------------------------------ */

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

function resolvePath(cwd: string, p: string): string {
  const expanded = expandHome(p);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function hashBytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hasBom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === BOM[0] && bytes[1] === BOM[1] && bytes[2] === BOM[2];
}

/** Encode `text` as UTF-8, re-prepending the BOM when the source file had one. */
function encodeText(text: string, bom: boolean): Uint8Array {
  const body = new TextEncoder().encode(text);
  if (!bom) return body;
  const out = new Uint8Array(body.length + BOM.length);
  out.set(BOM, 0);
  out.set(body, BOM.length);
  return out;
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

/**
 * Candidate spellings of `old` to try against the file. Models routinely emit
 * `\n` while the file on disk uses CRLF (and vice versa); we accept that
 * without rewriting the rest of the file.
 */
function oldCandidates(old: string, content: string): string[] {
  const out = [old];
  const fileCrlf = content.includes('\r\n');
  const oldCrlf = old.includes('\r\n');
  if (fileCrlf && !oldCrlf) out.push(old.replace(/\n/g, '\r\n'));
  if (!fileCrlf && oldCrlf) out.push(old.replace(/\r\n/g, '\n'));
  return out;
}

function findOccurrences(content: string, needle: string): number[] {
  const hits: number[] = [];
  if (needle === '') return hits;
  let from = 0;
  for (;;) {
    const at = content.indexOf(needle, from);
    if (at === -1) break;
    hits.push(at);
    from = at + needle.length;
  }
  return hits;
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

/* ------------------------------------------------------------------ */
/* Diffing                                                             */
/* ------------------------------------------------------------------ */

type DiffOp<T> = { type: 'same' | 'del' | 'ins'; value: T };

/**
 * Longest-common-subsequence diff over two sequences. Common prefix/suffix are
 * peeled off first so the quadratic table only covers the changed middle.
 */
function lcsDiff<T>(a: readonly T[], b: readonly T[]): Array<DiffOp<T>> {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Array<DiffOp<T>> = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'same', value: a[i]! });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n > 0 && m > 0 && n * m <= MAX_LCS_CELLS) {
    const dp: Uint32Array[] = [];
    for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i]!;
      const next = dp[i + 1]!;
      for (let j = m - 1; j >= 0; j--) {
        row[j] = midA[i] === midB[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'same', value: midA[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ type: 'del', value: midA[i]! });
        i++;
      } else {
        ops.push({ type: 'ins', value: midB[j]! });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'del', value: midA[i++]! });
    while (j < m) ops.push({ type: 'ins', value: midB[j++]! });
  } else {
    for (const value of midA) ops.push({ type: 'del', value });
    for (const value of midB) ops.push({ type: 'ins', value });
  }

  for (let k = endA; k < a.length; k++) ops.push({ type: 'same', value: a[k]! });
  return ops;
}

/** Split into words / whitespace / single punctuation marks. */
function tokenize(text: string): string[] {
  return text.match(/\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/gu) ?? [];
}

interface WordDiff {
  removed: string;
  added: string;
}

/**
 * Word-level diff of two lines. Removed words are wrapped in `[-…-]` on the
 * `-` side, inserted words in `{+…+}` on the `+` side.
 */
function wordDiff(before: string, after: string): WordDiff {
  const ops = lcsDiff(tokenize(before), tokenize(after));
  let removed = '';
  let added = '';
  for (const op of ops) {
    if (op.type === 'same') {
      removed += op.value;
      added += op.value;
    } else if (op.type === 'del') {
      removed += `[-${op.value}-]`;
    } else {
      added += `{+${op.value}+}`;
    }
  }
  return { removed, added };
}

function splitLines(text: string): string[] {
  return text.split('\n');
}

/**
 * Render a word-level diff between the replaced block and its replacement.
 * Line-level LCS decides which lines pair up; paired lines get inline word
 * markers, unpaired lines are shown verbatim.
 */
function renderDiff(before: string, after: string): string[] {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = lcsDiff(beforeLines, afterLines);

  const out: string[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.type === 'same') {
      i++;
      continue;
    }
    const dels: string[] = [];
    const inss: string[] = [];
    while (i < ops.length && ops[i]!.type !== 'same') {
      const op = ops[i]!;
      if (op.type === 'del') dels.push(op.value);
      else inss.push(op.value);
      i++;
    }
    const pairs = Math.max(dels.length, inss.length);
    for (let k = 0; k < pairs; k++) {
      const d = dels[k];
      const a = inss[k];
      if (d !== undefined && a !== undefined) {
        const wd = wordDiff(d, a);
        out.push(`- ${wd.removed}`);
        out.push(`+ ${wd.added}`);
      } else if (d !== undefined) {
        out.push(`- ${d}`);
      } else if (a !== undefined) {
        out.push(`+ ${a}`);
      }
    }
  }
  return out;
}

function capDiff(lines: string[]): string[] {
  if (lines.length <= MAX_DIFF_LINES) return lines;
  const head = lines.slice(0, MAX_DIFF_LINES);
  head.push(`… (${lines.length - MAX_DIFF_LINES} more diff lines omitted)`);
  return head;
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

interface ReadFileResult {
  /** Decoded text with any leading BOM stripped. */
  text: string;
  bytes: Uint8Array;
  mode: number;
  /** Whether the source file began with a UTF-8 BOM. */
  bom: boolean;
}

async function readTextFile(absPath: string): Promise<ReadFileResult> {
  let info;
  try {
    info = await stat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') fail(`edit: file not found: ${absPath}`);
    fail(`edit: cannot stat ${absPath}: ${(err as Error).message}`);
  }
  if (info.isDirectory()) fail(`edit: ${absPath} is a directory, not a file`);

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(absPath));
  } catch (err) {
    fail(`edit: cannot read ${absPath}: ${(err as Error).message}`);
  }
  // TextDecoder strips a leading BOM by default; remember it so we can restore
  // it on write instead of silently dropping it.
  return { text: new TextDecoder('utf-8').decode(bytes), bytes, mode: info.mode, bom: hasBom(bytes) };
}

async function writeAtomic(absPath: string, data: Uint8Array, mode: number): Promise<void> {
  const dir = dirname(absPath);
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.argo-edit.tmp`);
  try {
    await writeFile(tmp, data);
    try {
      await chmod(tmp, mode & 0o7777);
    } catch {
      // Best effort: a filesystem without chmod support still gets the content.
    }
    await rename(tmp, absPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    fail(`edit: cannot write ${absPath}: ${(err as Error).message}`);
  }
}

export const editTool: Tool<EditInput> = {
  name: 'edit',
  description:
    'Replace an exact snippet in an existing text file. `old` must match exactly once ' +
    'unless `replace_all` is true. The file must have been read in this session; if it ' +
    'changed on disk since then the edit fails as stale and must be retried after re-reading.',
  isReadOnly: false,
  concurrencySafe: false,
  schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File to edit, absolute or relative to the working directory.',
      },
      old: {
        type: 'string',
        description: 'Exact text to replace. Must be unique unless replace_all is set.',
      },
      new: {
        type: 'string',
        description: 'Replacement text.',
      },
      replace_all: {
        type: 'boolean',
        description: 'Replace every occurrence instead of requiring a unique match.',
      },
    },
    required: ['path', 'old', 'new'],
    additionalProperties: false,
  },

  async execute(input: EditInput, ctx: ToolCtx): Promise<ToolOutput> {
    const edit = normalizeInput(input);
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'edit: aborted before execution');

    const absPath = resolvePath(ctx.cwd, edit.path);
    const file = await readTextFile(absPath);
    const currentHash = hashBytes(file.bytes);

    // --- must-read-first + stale detection -------------------------------
    const recordedHash = await ctx.sessions.readHash(ctx.sessionId, absPath);
    if (recordedHash === null) {
      fail(
        `edit: ${absPath} has not been read in this session — read it before editing ` +
          `so the edit is applied to the current content`,
      );
    }
    if (recordedHash !== currentHash) {
      throw new ArgoError(
        Codes.StaleFile,
        `edit: ${absPath} changed on disk since it was read ` +
          `(expected ${recordedHash.slice(0, 12)}, found ${currentHash.slice(0, 12)}) — re-read it and retry`,
        { path: absPath, expected: recordedHash, actual: currentHash },
      );
    }

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'edit: aborted before matching');

    // --- locate the snippet ----------------------------------------------
    let needle = edit.old;
    let hits = findOccurrences(file.text, needle);
    if (hits.length === 0) {
      for (const candidate of oldCandidates(edit.old, file.text)) {
        const found = findOccurrences(file.text, candidate);
        if (found.length > 0) {
          needle = candidate;
          hits = found;
          break;
        }
      }
    }

    if (hits.length === 0) {
      fail(
        `edit: "old" text was not found in ${absPath}. ` +
          `The file may have changed or the snippet may not match exactly (whitespace, indentation).`,
      );
    }
    if (hits.length > 1 && !edit.replaceAll) {
      const lines = hits.slice(0, 10).map((at) => lineNumberAt(file.text, at));
      const more = hits.length > lines.length ? `, …` : '';
      fail(
        `edit: "old" text matches ${hits.length} times in ${absPath} ` +
          `(lines ${lines.join(', ')}${more}). Add surrounding context to make it unique ` +
          `or pass replace_all: true.`,
      );
    }

    // When we adapted `old` to the file's line endings, adapt `new` the same
    // way so the replacement does not mix CRLF and LF in one file.
    const fileCrlf = file.text.includes('\r\n');
    const replacement =
      needle !== edit.old
        ? fileCrlf
          ? edit.new.replace(/\r?\n/g, '\r\n')
          : edit.new.replace(/\r\n/g, '\n')
        : edit.new;

    // --- apply ------------------------------------------------------------
    const count = edit.replaceAll ? hits.length : 1;
    const nextText = edit.replaceAll
      ? file.text.split(needle).join(replacement)
      : file.text.slice(0, hits[0]!) + replacement + file.text.slice(hits[0]! + needle.length);

    if (nextText === file.text) fail(`edit: ${absPath} was not changed`);

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'edit: aborted before write');
    const nextBytes = encodeText(nextText, file.bom);
    await writeAtomic(absPath, nextBytes, file.mode);

    // Refresh the read hash so the next edit in this turn is not "stale". Hash
    // the exact bytes we wrote (including any BOM) so it matches the read tool.
    await ctx.sessions.markRead(ctx.sessionId, absPath, hashBytes(nextBytes));

    // --- report -----------------------------------------------------------
    const startLine = lineNumberAt(file.text, hits[0]!);
    const diff = capDiff(renderDiff(needle, replacement));
    const header =
      count === 1
        ? `edited ${absPath} (1 replacement at line ${startLine})`
        : `edited ${absPath} (${count} replacements, first at line ${startLine})`;

    return { text: [header, ...diff].join('\n') };
  },
};

export default editTool;
