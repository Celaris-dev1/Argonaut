/**
 * `glob` tool (contract §2).
 *
 * Finds files by glob pattern under an optional base directory. Results are
 * sorted newest-first by modification time (ties broken by path) so the model
 * sees recently touched files first, capped at `limit` (default 100).
 *
 * The heavy lifting — gitignore-aware traversal of potentially huge trees — is
 * delegated to `src/lib/walk.ts`. This module only owns pattern matching,
 * ordering and rendering.
 *
 * Supported pattern syntax:
 *
 *   - `*`      any run of characters except `/`
 *   - `?`      a single character except `/`
 *   - `**`     zero or more path segments (`src/**\/*.ts` matches `src/a.ts`)
 *   - `[abc]`  character class, `[!abc]` negated
 *   - `{a,b}`  alternation
 *
 * A pattern without a `/` matches the basename at any depth, mirroring git.
 */

import { resolve as resolvePath } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';
import { walk, type WalkEntry } from '../lib/walk';

/** Default cap on returned entries. */
const DEFAULT_LIMIT = 100;

/** Hard cap so a model cannot ask for an unbounded listing. */
const MAX_LIMIT = 10_000;

/** Wall-clock budget for a single glob call. */
const TIMEOUT_MS = 30_000;

export interface GlobInput {
  pattern: string;
  path?: string;
  hidden?: boolean;
  limit?: number;
}

/* ------------------------------------------------------------------ */
/* Pattern matching                                                    */
/* ------------------------------------------------------------------ */

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/g;

/**
 * Expand `{a,b}` alternation into a list of concrete patterns.
 *
 * Expansion is done up front (rather than emitting a regex alternation) so the
 * per-segment translator never has to reason about grouping characters.
 */
export function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];

  // Find the matching close brace, tracking nesting.
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === '{') depth += 1;
    else if (pattern[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [pattern];

  const head = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const tail = pattern.slice(close + 1);

  // Split on top-level commas only.
  const options: string[] = [];
  let current = '';
  let d = 0;
  for (const ch of body) {
    if (ch === '{') d += 1;
    if (ch === '}') d -= 1;
    if (ch === ',' && d === 0) {
      options.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  options.push(current);

  const out: string[] = [];
  for (const opt of options) {
    for (const expanded of expandBraces(head + opt + tail)) out.push(expanded);
  }
  return out;
}

/** Translate a single path segment (no `/`) into a regex source fragment. */
function segmentToRegex(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let cls = '[';
      if (segment[j] === '!' || segment[j] === '^') {
        cls += '^';
        j += 1;
      }
      if (segment[j] === ']') {
        cls += '\\]';
        j += 1;
      }
      while (j < segment.length && segment[j] !== ']') {
        const c = segment[j];
        cls += c === '\\' ? '\\\\' : c;
        j += 1;
      }
      if (j >= segment.length) {
        out += '\\[';
        i += 1;
        continue;
      }
      cls += ']';
      out += cls;
      i = j + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment[i + 1]!.replace(REGEX_SPECIAL, '\\$&');
      i += 2;
      continue;
    }
    out += ch.replace(REGEX_SPECIAL, '\\$&');
    i += 1;
  }
  return out;
}

/** Compile one brace-free pattern into a regex over `/`-separated paths. */
function compileSingle(pat: string): RegExp {
  const basenameOnly = !pat.includes('/');
  const segments = pat.split('/');

  // Build a regex where `**` spans zero or more segments.
  let source = '';
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const last = i === segments.length - 1;
    if (seg === '**') {
      // `**` as the final segment matches everything below.
      if (last) {
        source += '.*';
      } else {
        source += '(?:[^/]+/)*';
      }
      continue;
    }
    source += segmentToRegex(seg);
    if (!last) source += '/';
  }

  const body = `^${source}$`;
  return basenameOnly ? new RegExp(`(?:^|/)${source}$`) : new RegExp(body);
}

/**
 * Compile a glob pattern into a predicate over `/`-separated relative paths.
 */
export function compileGlob(pattern: string): (relPath: string) => boolean {
  let pat = pattern.trim();
  if (pat === '') return () => false;

  // Normalise separators and strip a leading `./` or `/`.
  pat = pat.replace(/\\/g, '/');
  while (pat.startsWith('./')) pat = pat.slice(2);
  if (pat.startsWith('/')) pat = pat.slice(1);

  const regexes = expandBraces(pat).map(compileSingle);
  return (relPath: string) => regexes.some((re) => re.test(relPath));
}

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

function parseLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ArgoError(Codes.ToolFailed, 'glob: limit must be a number');
  }
  const n = Math.floor(value);
  if (n <= 0) throw new ArgoError(Codes.ToolFailed, 'glob: limit must be positive');
  return Math.min(n, MAX_LIMIT);
}

function parsePattern(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ArgoError(Codes.ToolFailed, 'glob: pattern must be a non-empty string');
  }
  return value;
}

function parsePath(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ArgoError(Codes.ToolFailed, 'glob: path must be a string');
  return value;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render(entries: WalkEntry[], truncated: boolean, limit: number): string {
  if (entries.length === 0) return 'No files matched.';
  const lines = entries.map((e) => e.relPath);
  let text = lines.join('\n');
  if (truncated) {
    text += `\n\n[truncated: showing first ${entries.length} of at least ${limit} matches]`;
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

export const globTool: Tool<GlobInput> = {
  name: 'glob',
  description:
    'Find files by glob pattern (e.g. "**/*.ts", "src/**/test_*.py"). ' +
    'Results are sorted by modification time, newest first, and capped at `limit` (default 100). ' +
    'Respects .gitignore and skips hidden files unless `hidden` is true.',
  schema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern. Supports *, ?, **, [abc] and {a,b}.',
      },
      path: {
        type: 'string',
        description: 'Directory to search in. Defaults to the working directory.',
      },
      hidden: {
        type: 'boolean',
        description: 'Include dotfiles and dot-directories. Default false.',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of results. Default 100.',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  isReadOnly: true,
  concurrencySafe: true,

  async execute(input: GlobInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'glob: aborted before execution');

    const pattern = parsePattern(input?.pattern);
    const limit = parseLimit(input?.limit);
    const hidden = input?.hidden === true;
    const searchPath = parsePath(input?.path);

    const root = searchPath ? resolveRoot(ctx.cwd, searchPath) : ctx.cwd;
    const matches = compileGlob(pattern);

    const errors: string[] = [];
    let truncated = false;

    const entries: WalkEntry[] = [];
    for await (const entry of walk({
      root,
      hidden,
      limit: Number.POSITIVE_INFINITY,
      timeoutMs: TIMEOUT_MS,
      signal: ctx.signal,
      onError: (err, path) => {
        errors.push(`${path}: ${err.message}`);
      },
      onTruncated: () => {
        truncated = true;
      },
    })) {
      if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'glob: aborted during walk');
      if (!matches(entry.relPath)) continue;
      entries.push(entry);
    }

    // Newest first, stable by path.
    entries.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
    });

    const limited = entries.slice(0, limit);
    const wasTruncated = truncated || entries.length > limit;

    let text = render(limited, wasTruncated, limit);
    if (errors.length > 0) {
      text += `\n\n[${errors.length} path(s) could not be read]`;
    }

    ctx.emitProgress?.(`glob ${pattern}: ${limited.length} match(es)`);
    return { text, truncated: wasTruncated || undefined };
  },
};

/** Resolve the search root against `cwd` (absolute paths are used as-is). */
function resolveRoot(cwd: string, searchPath: string): string {
  if (searchPath === '') return cwd;
  return resolvePath(cwd, searchPath);
}

/** Register the glob tool on a registry (or any object with `add`). */
export function registerGlobTool(registry: { add(t: Tool): void }): void {
  registry.add(globTool);
}

export default globTool;
