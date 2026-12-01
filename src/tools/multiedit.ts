import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import * as path from 'node:path';

import { ArgoError, Codes } from '../core/errors.ts';
import type { Tool, ToolCtx } from './interface.ts';
import type { ToolOutput } from '../core/types.ts';

/** A single ordered replacement inside a multiedit batch. */
export interface MultieditEdit {
  /** Exact text to find. Must be non-empty. */
  old: string;
  /** Replacement text. May be empty (deletion). */
  new: string;
  /** Replace every occurrence instead of requiring a unique match. */
  replace_all?: boolean;
}

export interface MultieditInput {
  /** File to edit, resolved against `ctx.cwd` (no shell expansion). */
  path: string;
  /** Edits applied in order; each one sees the output of the previous one. */
  edits: MultieditEdit[];
}

interface AppliedEdit {
  /** 1-based index of the edit in the input array. */
  index: number;
  /** 1-based line number where the match started, in the pre-edit text. */
  line: number;
  /** How many occurrences were replaced. */
  count: number;
}

const NAME = 'multiedit';

const SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'edits'],
  properties: {
    path: {
      type: 'string',
      description: 'Path to the file to modify, relative to the working directory.',
    },
    edits: {
      type: 'array',
      minItems: 1,
      description:
        'Ordered list of edits. Each edit is applied to the result of the previous one. ' +
        'The whole batch is atomic: if any edit fails, the file is left untouched.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['old', 'new'],
        properties: {
          old: {
            type: 'string',
            description: 'Exact text to replace. Must match uniquely unless replace_all is set.',
          },
          new: { type: 'string', description: 'Replacement text (may be empty to delete).' },
          replace_all: {
            type: 'boolean',
            description: 'Replace every occurrence instead of requiring a unique match.',
          },
        },
      },
    },
  },
};

/* -------------------------------------------------------------------------- */
/* input validation                                                           */
/* -------------------------------------------------------------------------- */

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, `${NAME}: ${message}`);
}

function parseInput(input: unknown): MultieditInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    fail('input must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.path !== 'string' || raw.path.trim() === '') {
    fail('`path` must be a non-empty string');
  }
  if (!Array.isArray(raw.edits)) {
    fail('`edits` must be an array');
  }
  if (raw.edits.length === 0) {
    fail('`edits` must contain at least one edit');
  }

  const edits: MultieditEdit[] = raw.edits.map((entry, i) => {
    const at = `edits[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${at} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.old !== 'string') fail(`${at}.old must be a string`);
    if (e.old === '') fail(`${at}.old must not be empty`);
    if (typeof e.new !== 'string') fail(`${at}.new must be a string`);
    if (e.replace_all !== undefined && typeof e.replace_all !== 'boolean') {
      fail(`${at}.replace_all must be a boolean`);
    }
    return { old: e.old, new: e.new, replace_all: e.replace_all === true };
  });

  return { path: raw.path, edits };
}

/* -------------------------------------------------------------------------- */
/* paths                                                                      */
/* -------------------------------------------------------------------------- */

/** Expand a leading `~` exactly like the read/edit tools do (§21: no shell). */
function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homedir(), p.slice(2));
  return p;
}

function resolvePath(cwd: string, raw: string): string {
  const expanded = expandHome(raw);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

/* -------------------------------------------------------------------------- */
/* text helpers                                                               */
/* -------------------------------------------------------------------------- */

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Tolerate `sha256:<hex>` / upper-case digests recorded by other modules. */
function normalizeHash(hash: string): string {
  const trimmed = hash.trim().toLowerCase();
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

function displayPath(cwd: string, absPath: string): string {
  const rel = path.relative(cwd, absPath);
  if (rel === '') return path.basename(absPath);
  return rel.startsWith('..') ? absPath : rel;
}

/**
 * The `read` tool strips trailing `\r` from displayed lines, so a model working
 * on a CRLF file naturally emits `\n` in `old`. Mirror `edit`: accept the
 * line-ending variant that actually matches the file, and adapt `new` the same
 * way so a replacement never mixes CRLF and LF inside one file.
 */
function matchVariant(
  text: string,
  old: string,
): { needle: string; replacement: string } | null {
  if (countOccurrences(text, old) > 0) return { needle: old, replacement: old };

  const fileCrlf = text.includes('\r\n');
  const oldCrlf = old.includes('\r\n');

  if (fileCrlf && !oldCrlf) {
    const crlf = old.replace(/\n/g, '\r\n');
    if (countOccurrences(text, crlf) > 0) return { needle: crlf, replacement: crlf };
  }
  if (!fileCrlf && oldCrlf) {
    const lf = old.replace(/\r\n/g, '\n');
    if (countOccurrences(text, lf) > 0) return { needle: lf, replacement: lf };
  }
  return null;
}

/** Rewrite `new` to use the same line endings as the needle we matched. */
function adaptReplacement(needle: string, old: string, replacement: string): string {
  if (needle === old) return replacement;
  if (needle.includes('\r\n')) return replacement.replace(/\r?\n/g, '\r\n');
  return replacement.replace(/\r\n/g, '\n');
}

/* -------------------------------------------------------------------------- */
/* edit application (pure, in memory)                                         */
/* -------------------------------------------------------------------------- */

function applyEdits(
  content: string,
  edits: MultieditEdit[],
  shown: string,
): { text: string; applied: AppliedEdit[] } {
  let text = content;
  const applied: AppliedEdit[] = [];

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!;
    const index = i + 1;

    const variant = matchVariant(text, edit.old);
    if (variant === null) {
      fail(`edit ${index} of ${edits.length}: text to replace was not found in ${shown}`);
    }

    const needle = variant.needle;
    const replacement = adaptReplacement(needle, edit.old, edit.new);
    const count = countOccurrences(text, needle);

    if (!edit.replace_all && count > 1) {
      fail(
        `edit ${index} of ${edits.length}: text to replace is not unique in ${shown} ` +
          `(${count} matches); include more surrounding context or set replace_all`,
      );
    }

    const at = text.indexOf(needle);
    const line = lineAt(text, at);
    text = edit.replace_all
      ? text.split(needle).join(replacement)
      : text.slice(0, at) + replacement + text.slice(at + needle.length);

    applied.push({ index, line, count: edit.replace_all ? count : 1 });
  }

  return { text, applied };
}

/* -------------------------------------------------------------------------- */
/* atomic write                                                               */
/* -------------------------------------------------------------------------- */

async function atomicWrite(absPath: string, content: string): Promise<void> {
  const dir = path.dirname(absPath);
  const tmp = path.join(
    dir,
    `.${path.basename(absPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try {
      const st = await stat(absPath);
      await chmod(tmp, st.mode & 0o777);
    } catch {
      // Best effort: keep the restrictive default mode if the original is gone.
    }
    await rename(tmp, absPath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // tmp may never have been created; nothing to clean up.
    }
    throw new ArgoError(
      Codes.ToolFailed,
      `${NAME}: failed to write ${absPath}: ${(err as Error).message}`,
      err,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* read-set bookkeeping                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The read tool records hashes under whatever key it was handed (absolute path,
 * relative path, or the raw model-supplied path). Probe all plausible keys so
 * multiedit interoperates regardless of which convention `read` picked.
 */
async function lookupReadHash(
  ctx: ToolCtx,
  absPath: string,
  relPath: string,
  rawPath: string,
): Promise<string | null> {
  const keys = [...new Set([absPath, relPath, rawPath])];
  for (const key of keys) {
    const hash = await ctx.sessions.readHash(ctx.sessionId, key);
    if (hash !== null && hash !== undefined && hash !== '') return hash;
  }
  return null;
}

async function recordReadHash(
  ctx: ToolCtx,
  absPath: string,
  relPath: string,
  hash: string,
): Promise<void> {
  const keys = [...new Set([absPath, relPath])];
  for (const key of keys) {
    await ctx.sessions.markRead(ctx.sessionId, key, hash);
  }
}

/* -------------------------------------------------------------------------- */
/* tool                                                                       */
/* -------------------------------------------------------------------------- */

export const multieditTool: Tool<MultieditInput> = {
  name: NAME,
  description:
    'Apply an ordered batch of exact-text replacements to a single file. ' +
    'The batch is atomic: either every edit is applied and the file is replaced in one ' +
    'rename, or nothing changes on disk. The file must have been read in this session and ' +
    'must not have changed since (stale-file detection).',
  schema: SCHEMA,
  isReadOnly: false,
  concurrencySafe: false,

  async execute(input: MultieditInput, ctx: ToolCtx): Promise<ToolOutput> {
    const parsed = parseInput(input);

    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, `${NAME}: aborted before applying edits`);
    }

    const absPath = resolvePath(ctx.cwd, parsed.path);
    const relPath = displayPath(ctx.cwd, absPath);

    const recorded = await lookupReadHash(ctx, absPath, relPath, parsed.path);
    if (recorded === null) {
      fail(`file has not been read in this session: ${relPath}. Read it before editing.`);
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') fail(`file not found: ${relPath}`);
      if (code === 'EISDIR') fail(`path is a directory, not a file: ${relPath}`);
      fail(`cannot read ${relPath}: ${(err as Error).message}`);
    }

    const currentHash = sha256(buffer);
    if (normalizeHash(recorded) !== currentHash) {
      throw new ArgoError(
        Codes.StaleFile,
        `${NAME}: ${relPath} changed on disk since it was read. Re-read it before editing.`,
      );
    }

    const original = buffer.toString('utf8');
    const { text, applied } = applyEdits(original, parsed.edits, relPath);

    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, `${NAME}: aborted before writing ${relPath}`);
    }

    if (text !== original) {
      await atomicWrite(absPath, text);
      await recordReadHash(ctx, absPath, relPath, sha256(Buffer.from(text, 'utf8')));
    }

    const replacements = applied.reduce((sum, a) => sum + a.count, 0);
    const header =
      `Applied ${applied.length} edit${applied.length === 1 ? '' : 's'} to ${relPath} ` +
      `(${replacements} replacement${replacements === 1 ? '' : 's'}).`;
    const detail = applied
      .map(
        (a) =>
          `  ${a.index}. line ${a.line}: ${a.count} replacement${a.count === 1 ? '' : 's'}`,
      )
      .join('\n');

    return { text: `${header}\n${detail}` };
  },
};

export const tool = multieditTool;
export default multieditTool;
