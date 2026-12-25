/**
 * grep tool (contract §2).
 *
 * Thin, deterministic wrapper around the ripgrep binary that ships in
 * `vendor/ripgrep/<platform>-<arch>/rg`. The binary is spawned directly with an
 * argv array — never through a shell — so model supplied patterns are not
 * subject to shell expansion (§21).
 *
 * Parameters (contract §2):
 *   pattern      required regex (ripgrep syntax)
 *   path         file or directory to search (defaults to ctx.cwd)
 *   include      glob filter for file names, e.g. "*.ts"
 *   type         ripgrep file type, e.g. "ts", "rust"
 *   output_mode  "files" | "content" | "count"  (default "content")
 *   context      lines of context around matches (content mode)
 *   case         "sensitive" | "insensitive" | "smart" (default "smart")
 *   multiline    allow patterns to span lines
 *   head_limit   max result rows (default 250, 0 = unlimited)
 *   offset       rows to skip before applying head_limit
 *
 * `content` mode consumes ripgrep's `--json` event stream so paths, line
 * numbers and columns stay exact. `files` and `count` modes use the plain
 * `--null` separated output, which is already unambiguous.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { toSlashes } from '../lib/paths.ts';
import { fileURLToPath } from 'node:url';
import { ArgoError, Codes } from '../core/errors.ts';
import { SECRET_DIRS, SECRET_FILE_GLOBS, SECRET_PATHS } from '../permissions/protected.ts';
import type { ToolOutput } from '../core/types.ts';
import type { Tool, ToolCtx } from './interface.ts';

export type GrepOutputMode = 'files' | 'content' | 'count';
export type GrepCase = 'sensitive' | 'insensitive' | 'smart';

export interface GrepInput {
  pattern: string;
  path?: string;
  include?: string;
  type?: string;
  output_mode?: GrepOutputMode;
  context?: number;
  case?: GrepCase;
  multiline?: boolean;
  head_limit?: number;
  offset?: number;
}

/** Default number of result rows returned to the model. */
const DEFAULT_HEAD_LIMIT = 250;

/** Hard cap on context lines requested from ripgrep. */
const MAX_CONTEXT = 50;

/** Wall clock budget for a single search. */
const TIMEOUT_MS = 30_000;

/** Bytes of stderr kept for error reporting. */
const MAX_STDERR = 8 * 1024;

const OUTPUT_MODES: readonly GrepOutputMode[] = ['files', 'content', 'count'];
const CASES: readonly GrepCase[] = ['sensitive', 'insensitive', 'smart'];

/* ------------------------------------------------------------------ */
/* Binary discovery                                                    */
/* ------------------------------------------------------------------ */

function platformDir(): string {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
  return `${process.platform}-${arch}`;
}

function binaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

/**
 * Locate the bundled ripgrep binary.
 *
 * Search order: `ARGO_RG_PATH` override, the repo `vendor/` tree (walking up
 * from this module), then `rg` on PATH. Throws `Codes.ToolFailed` when nothing
 * is found so `doctor` and the model both get an actionable message.
 */
export function resolveRipgrepBinary(): string {
  const override = process.env.ARGO_RG_PATH;
  if (override && override.trim() !== '') return override;

  const name = binaryName();

  // Installed layout: the installer drops `rg` next to the argonaut binary
  // (~/.argonaut/bin/rg). In a compiled binary import.meta.url points into
  // the embedded filesystem, so the vendor walk below cannot find it.
  const execDir = dirname(process.execPath);
  for (const candidate of [
    join(execDir, name),
    join(execDir, 'vendor', 'ripgrep', platformDir(), name),
    join(process.env.HOME ?? '', '.argonaut', 'bin', name),
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, 'vendor', 'ripgrep', platformDir(), name);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Fall back to PATH lookup; spawn reports ENOENT if it is missing too.
  return name;
}

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, `grep: ${message}`);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(`"${field}" must be a string`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`"${field}" must be a number`);
  const n = Math.floor(value);
  if (n < min || n > max) fail(`"${field}" must be between ${min} and ${max}`);
  return n;
}

function optionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') fail(`"${field}" must be a boolean`);
  return value;
}

interface NormalizedInput {
  pattern: string;
  path: string;
  include?: string;
  type?: string;
  outputMode: GrepOutputMode;
  context: number;
  case: GrepCase;
  multiline: boolean;
  headLimit: number;
  offset: number;
}

function normalize(input: GrepInput, cwd: string): NormalizedInput {
  if (input === null || typeof input !== 'object') fail('input must be an object');
  const pattern = optionalString(input.pattern, 'pattern');
  if (pattern === undefined) fail('"pattern" is required');

  const rawPath = optionalString(input.path, 'path');
  const path = rawPath === undefined ? cwd : resolve(cwd, rawPath);

  const outputMode = (optionalString(input.output_mode, 'output_mode') ?? 'content') as GrepOutputMode;
  if (!OUTPUT_MODES.includes(outputMode)) {
    fail(`"output_mode" must be one of ${OUTPUT_MODES.join(', ')}`);
  }

  const caseMode = (optionalString(input.case, 'case') ?? 'smart') as GrepCase;
  if (!CASES.includes(caseMode)) fail(`"case" must be one of ${CASES.join(', ')}`);

  return {
    pattern,
    path,
    include: optionalString(input.include, 'include'),
    type: optionalString(input.type, 'type'),
    outputMode,
    context: optionalInt(input.context, 'context', 0, MAX_CONTEXT) ?? 0,
    case: caseMode,
    multiline: optionalBool(input.multiline, 'multiline') ?? false,
    headLimit: optionalInt(input.head_limit, 'head_limit', 0, 100_000) ?? DEFAULT_HEAD_LIMIT,
    offset: optionalInt(input.offset, 'offset', 0, 1_000_000) ?? 0,
  };
}

/* ------------------------------------------------------------------ */
/* argv construction                                                   */
/* ------------------------------------------------------------------ */

/**
 * Escape `$` characters that ripgrep would otherwise read as an end-of-line
 * anchor. A `$` is only an anchor at the end of the pattern or directly before
 * `)` / `|`; anywhere else (`$HOME`, `a$b`) it is meant literally.
 */
export function escapeBareDollars(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      out += ch;
      if (i + 1 < pattern.length) {
        out += pattern[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (ch === '$') {
      const next = pattern[i + 1];
      const isAnchor = next === undefined || next === ')' || next === '|';
      out += isAnchor ? '$' : '\\$';
      continue;
    }
    out += ch;
  }
  return out;
}

/** True when the pattern needs a newline to match (only valid in multiline mode). */
export function patternNeedsNewline(pattern: string): boolean {
  const stripped = pattern.replace(/\\\\/g, '');
  return /\\[nrx]|\\x0[ad]/.test(stripped);
}

function buildArgs(input: NormalizedInput): string[] {
  // `--no-require-git` keeps `.gitignore` filtering active outside git repos,
  // and `--text` lets binary files be searched (they are flagged in the output).
  const args: string[] = ['--no-config', '--no-require-git', '--text'];

  switch (input.case) {
    case 'insensitive':
      args.push('--ignore-case');
      break;
    case 'sensitive':
      args.push('--case-sensitive');
      break;
    default:
      args.push('--smart-case');
  }

  if (input.multiline) args.push('--multiline', '--multiline-dotall');
  if (input.include) args.push('--glob', input.include);
  if (input.type) args.push('--type', input.type);

  // Folder searches leave out files that usually hold keys. Last glob wins, so this also beats
  // `include`. A file named directly in `path` is still searched, after the permission check.
  for (const glob of SECRET_FILE_GLOBS) args.push('--iglob', `!${glob}`);
  for (const dir of SECRET_DIRS) args.push('--iglob', `!**/${dir}/**`);
  for (const file of SECRET_PATHS) args.push('--iglob', `!**/${file}`);

  if (input.outputMode === 'files') {
    args.push('--files-with-matches', '--null');
  } else if (input.outputMode === 'count') {
    args.push('--count-matches', '--null');
  } else {
    args.push('--json');
    if (input.context > 0) args.push('--context', String(input.context));
  }

  // `--` terminates option parsing so patterns starting with `-` are safe.
  args.push('--', escapeBareDollars(input.pattern), input.path);
  return args;
}

/* ------------------------------------------------------------------ */
/* Output parsing                                                      */
/* ------------------------------------------------------------------ */

interface Row {
  path: string;
  line?: number;
  text?: string;
  count?: number;
}

interface ParseResult {
  rows: Row[];
  binaryFiles: string[];
}

function relativeTo(path: string, cwd: string): string {
  const file = toSlashes(path);
  const base = toSlashes(cwd).replace(/\/$/, '') + '/';
  return file.startsWith(base) ? file.slice(base.length) : file;
}

/** Strip the single trailing newline ripgrep appends to each line payload. */
function trimLine(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/** ripgrep escapes NUL bytes as the literal text `\x00` in JSON payloads. */
function looksBinary(text: string): boolean {
  return text.includes('\u0000');
}

interface RgEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
}

function textOf(value: { text?: string } | undefined): string {
  return typeof value?.text === 'string' ? value.text : '';
}

/**
 * Parse the ripgrep `--json` stream into flat rows.
 *
 * One JSON object is emitted per line; malformed lines are skipped rather than
 * failing the whole search (ripgrep can interleave diagnostics).
 */
function parseJsonEvents(stdout: string, cwd: string): ParseResult {
  const rows: Row[] = [];
  const binaryFiles: string[] = [];
  const seenBinary = new Set<string>();

  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    let event: RgEvent;
    try {
      event = JSON.parse(line) as RgEvent;
    } catch {
      continue;
    }
    const data = event.data;
    if (!data) continue;
    if (event.type !== 'match' && event.type !== 'context') continue;

    const path = relativeTo(textOf(data.path), cwd);
    const text = trimLine(textOf(data.lines));
    if (looksBinary(text) && !seenBinary.has(path)) {
      seenBinary.add(path);
      binaryFiles.push(path);
    }
    rows.push({ path, line: data.line_number ?? 0, text });
  }

  return { rows, binaryFiles };
}

/**
 * Parse `--null` separated output.
 *
 * `files` mode emits a flat `path\0path\0` stream (no newlines), while `count`
 * mode emits one `path\0count\n` record per line. Both are handled here so the
 * caller never has to know which shape it is looking at.
 */
function parseNullSeparated(stdout: string, cwd: string, mode: GrepOutputMode): ParseResult {
  const rows: Row[] = [];
  if (mode === 'files') {
    for (const chunk of stdout.split('\0')) {
      if (chunk === '') continue;
      rows.push({ path: relativeTo(chunk.replace(/\n$/, ''), cwd) });
    }
    return { rows, binaryFiles: [] };
  }
  for (const chunk of stdout.split('\n')) {
    if (chunk === '') continue;
    const sep = chunk.indexOf('\0');
    if (sep === -1) continue;
    const path = relativeTo(chunk.slice(0, sep), cwd);
    const count = Number.parseInt(chunk.slice(sep + 1), 10);
    if (Number.isFinite(count) && count > 0) rows.push({ path, count });
  }
  return { rows, binaryFiles: [] };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render(rows: Row[], mode: GrepOutputMode, total: number, offset: number): string {
  if (rows.length === 0) return 'No matches found.';

  const lines: string[] = [];
  if (mode === 'count') {
    let sum = 0;
    for (const row of rows) {
      sum += row.count ?? 0;
      lines.push(`${row.path}: ${row.count ?? 0}`);
    }
    lines.push('');
    lines.push(`${sum} match${sum === 1 ? '' : 'es'} across ${rows.length} file${rows.length === 1 ? '' : 's'}`);
  } else if (mode === 'files') {
    for (const row of rows) lines.push(row.path);
  } else {
    let lastPath: string | undefined;
    for (const row of rows) {
      if (row.path !== lastPath) {
        if (lastPath !== undefined) lines.push('');
        lines.push(`${row.path}:`);
        lastPath = row.path;
      }
      lines.push(`${row.line}:${row.text ?? ''}`);
    }
  }

  if (offset > 0 || rows.length < total) {
    const end = offset + rows.length;
    lines.push('');
    lines.push(
      `[showing ${offset + 1}-${end} of ${total}${rows.length < total ? `; use offset=${end} for more` : ''}]`,
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Process execution                                                   */
/* ------------------------------------------------------------------ */

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runRipgrep(bin: string, args: string[], cwd: string, signal: AbortSignal): Promise<RunResult> {
  return new Promise<RunResult>((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, signal, windowsHide: true });
    } catch (err) {
      rejectPromise(err);
      return;
    }

    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let stderrBytes = 0;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR) return;
      stderrBytes += chunk.length;
      errOut.push(chunk);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 0,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errOut).toString('utf8'),
        timedOut,
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

export const grepTool: Tool<GrepInput> = {
  name: 'grep',
  description:
    'Search file contents with ripgrep. Supports regex patterns, glob/type filters, ' +
    'context lines, case modes and multiline matching. output_mode selects file paths, ' +
    'matching lines, or per-file match counts. Use head_limit/offset to page. ' +
    'Files that usually hold keys (.env, *.pem) are left out unless `path` names one.',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression (ripgrep syntax).' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the project root.' },
      include: { type: 'string', description: 'Glob filter for file names, e.g. "*.ts".' },
      type: { type: 'string', description: 'ripgrep file type, e.g. "ts" or "rust".' },
      output_mode: {
        type: 'string',
        enum: ['files', 'content', 'count'],
        description: 'files = paths only, content = matching lines, count = matches per file.',
      },
      context: { type: 'number', description: 'Context lines around each match (content mode).' },
      case: {
        type: 'string',
        enum: ['sensitive', 'insensitive', 'smart'],
        description: 'Case sensitivity. Defaults to smart.',
      },
      multiline: { type: 'boolean', description: 'Allow the pattern to span multiple lines.' },
      head_limit: { type: 'number', description: 'Maximum rows to return. 0 means unlimited.' },
      offset: { type: 'number', description: 'Rows to skip before returning results.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },

  async execute(input: GrepInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'grep aborted');

    const normalized = normalize(input, ctx.cwd);

    if (!existsSync(normalized.path)) {
      fail(`path not found: ${normalized.path}`);
    }

    // A pattern containing a newline escape can never match a single line, and
    // ripgrep rejects it outright unless `--multiline` is set.
    if (!normalized.multiline && patternNeedsNewline(normalized.pattern)) {
      ctx.emitProgress?.(`grep ${normalized.pattern}`);
      return { text: 'No matches found.' };
    }

    const bin = resolveRipgrepBinary();
    const args = buildArgs(normalized);

    ctx.emitProgress?.(`grep ${normalized.pattern}`);

    let result: RunResult;
    try {
      result = await runRipgrep(bin, args, ctx.cwd, ctx.signal);
    } catch (err) {
      if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'grep aborted');
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new ArgoError(
          Codes.ToolFailed,
          `grep: ripgrep binary not found (looked for "${bin}"); set ARGO_RG_PATH or install ripgrep`,
          err,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new ArgoError(Codes.ToolFailed, `grep: failed to run ripgrep: ${message}`, err);
    }

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'grep aborted');

    if (result.timedOut) {
      throw new ArgoError(Codes.ToolFailed, `grep: search timed out after ${TIMEOUT_MS}ms`);
    }

    // ripgrep exit codes: 0 = matches, 1 = no matches, 2 = error.
    if (result.code === 2) {
      const detail = result.stderr.trim() || 'unknown ripgrep error';
      throw new ArgoError(Codes.ToolFailed, `grep: ${detail}`);
    }

    const parsed =
      normalized.outputMode === 'content'
        ? parseJsonEvents(result.stdout, ctx.cwd)
        : parseNullSeparated(result.stdout, ctx.cwd, normalized.outputMode);

    const total = parsed.rows.length;
    const sliced =
      normalized.headLimit === 0
        ? parsed.rows.slice(normalized.offset)
        : parsed.rows.slice(normalized.offset, normalized.offset + normalized.headLimit);

    const body = render(sliced, normalized.outputMode, total, normalized.offset);
    if (parsed.binaryFiles.length === 0) return { text: body };

    const unique = [...new Set(parsed.binaryFiles)];
    return { text: `${body}\n\n[binary files matched: ${unique.join(', ')}]` };
  },
};

export default grepTool;
