/**
 * grep tool (contract §2).
 *
 * Thin, deterministic wrapper around the ripgrep binary that ships in
 * `vendor/ripgrep/<platform>-<arch>/rg`. The tool never shells out through a
 * shell: the binary is spawned directly with an argv array, so model supplied
 * patterns are not subject to shell expansion (§21).
 *
 * Supported parameters (contract §2):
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
 * Output is produced by asking ripgrep for `--json` and parsing the event
 * stream, which keeps paths/line numbers/columns exact and avoids parsing
 * human oriented text output.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArgoError, Codes } from '../core/errors.ts';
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
  const platform = process.platform;
  return `${platform}-${arch}`;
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

  const context = optionalInt(input.context, 'context', 0, MAX_CONTEXT) ?? 0;
  const headLimit = optionalInt(input.head_limit, 'head_limit', 0, 100_000) ?? DEFAULT_HEAD_LIMIT;
  const offset = optionalInt(input.offset, 'offset', 0, 1_000_000) ?? 0;

  return {
    pattern,
    path,
    include: optionalString(input.include, 'include'),
    type: optionalString(input.type, 'type'),
    outputMode,
    context,
    case: caseMode,
    multiline: optionalBool(input.multiline, 'multiline') ?? false,
    headLimit,
    offset,
  };
}

/* ------------------------------------------------------------------ */
/* argv construction                                                   */
/* ------------------------------------------------------------------ */

function buildArgs(input: NormalizedInput): string[] {
  const args: string[] = ['--json', '--no-config', '--no-messages', '--hidden'];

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

  if (input.outputMode === 'files') {
    args.push('--files-with-matches');
  } else if (input.outputMode === 'count') {
    args.push('--count-matches');
  } else if (input.context > 0) {
    args.push('--context', String(input.context));
  }

  // `--` terminates option parsing so patterns starting with `-` are safe.
  args.push('--', input.pattern, input.path);
  return args;
}

/* ------------------------------------------------------------------ */
/* ripgrep JSON event parsing                                          */
/* ------------------------------------------------------------------ */

interface RgText {
  text?: string;
}

interface RgMatch {
  path?: RgText;
  lines?: RgText;
  line_number?: number;
  absolute_offset?: number;
  submatches?: Array<{ start?: number; end?: number }>;
}

interface RgEvent {
  type?: string;
  data?: {
    path?: RgText;
    lines?: RgText;
    line_number?: number;
    absolute_offset?: number;
    submatches?: Array<{ start?: number; end?: number }>;
    stats?: { matched_lines?: number; matches?: number };
    binary_offset?: number | null;
  };
}

function textOf(value: RgText | undefined): string {
  return typeof value?.text === 'string' ? value.text : '';
}

/** Strip the single trailing newline ripgrep appends to each line payload. */
function trimLine(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

function relativeTo(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
  return path.startsWith(base) ? path.slice(base.length) : path;
}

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

/**
 * Parse the ripgrep JSON stream into flat rows.
 *
 * `--json` emits one JSON object per line; malformed lines are skipped rather
 * than failing the whole search (ripgrep can interleave diagnostics).
 */
function parseEvents(stdout: string, cwd: string, mode: GrepOutputMode): ParseResult {
  const rows: Row[] = [];
  const binaryFiles: string[] = [];
  const seenFiles = new Set<string>();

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

    if (event.type === 'begin') {
      if (data.binary_offset !== undefined && data.binary_offset !== null) {
        const p = textOf(data.path);
        if (p) binaryFiles.push(relativeTo(p, cwd));
      }
      continue;
    }

    if (event.type === 'match') {
      const path = relativeTo(textOf(data.path), cwd);
      if (mode === 'files') {
        if (!seenFiles.has(path)) {
          seenFiles.add(path);
          rows.push({ path });
        }
        continue;
      }
      if (mode === 'count') continue;
      rows.push({ path, line: data.line_number ?? 0, text: trimLine(textOf(data.lines)) });
      continue;
    }

    if (event.type === 'context') {
      if (mode !== 'content') continue;
      const path = relativeTo(textOf(data.path), cwd);
      rows.push({ path, line: data.line_number ?? 0, text: trimLine(textOf(data.lines)) });
      continue;
    }

    if (event.type === 'end') {
      if (mode === 'count') {
        const path = relativeTo(textOf(data.path), cwd);
        const count = data.stats?.matches ?? 0;
        if (count > 0) rows.push({ path, count });
      }
      continue;
    }
  }

  return { rows, binaryFiles };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render(rows: Row[], mode: GrepOutputMode, total: number, offset: number, headLimit: number): string {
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

  const shown = rows.length;
  if (offset > 0 || shown < total) {
    const end = offset + shown;
    lines.push('');
    lines.push(
      `[showing ${offset + 1}-${end} of ${total}${shown < total ? `; use offset=${end} for more` : ''}]`,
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
    'matching lines, or per-file match counts. Use head_limit/offset to page.',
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

    const bin = resolveRipgrepBinary();
    const args = buildArgs(normalized);

    ctx.emitProgress?.(`grep ${normalized.pattern}`);

    let result: RunResult;
    try {
      result = await runRipgrep(bin, args, ctx.cwd, ctx.signal);
    } catch (err) {
      if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'grep aborted');
      const message = err instanceof Error ? err.message : String(err);
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new ArgoError(
          Codes.ToolFailed,
          `grep: ripgrep binary not found (looked for "${bin}"); set ARGO_RG_PATH or install ripgrep`,
          err,
        );
      }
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

    const parsed = parseEvents(result.stdout, ctx.cwd, normalized.outputMode);
    const total = parsed.rows.length;
    const sliced =
      normalized.headLimit === 0
        ? parsed.rows.slice(normalized.offset)
        : parsed.rows.slice(normalized.offset, normalized.offset + normalized.headLimit);

    const body = render(sliced, normalized.outputMode, total, normalized.offset, normalized.headLimit);
    const notes: string[] = [];
    if (parsed.binaryFiles.length > 0) {
      notes.push(`binary files skipped: ${parsed.binaryFiles.join(', ')}`);
    }

    return { text: notes.length > 0 ? `${body}\n\n${notes.join('\n')}` : body };
  },
};

export default grepTool;
