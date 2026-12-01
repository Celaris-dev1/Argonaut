/**
 * Gitignore-aware directory walker (shared by `glob` and `grep`).
 *
 * The walker is built for very large repositories (100k+ files): it streams
 * entries through an async generator, prunes ignored directories *before*
 * descending into them, and never materialises the whole tree in memory.
 *
 * Ignore semantics follow git closely enough for tooling:
 *
 *   - `.gitignore` files are read from the walk root down to each directory and
 *     apply to that directory's subtree (deeper files win over shallower ones).
 *   - `.git/info/exclude` and a global excludes file are honoured when present.
 *   - Patterns support `*`, `?`, `**`, character classes, leading `/` anchoring,
 *     trailing `/` directory-only matches and `!` negation.
 *   - `.git/` itself is always skipped.
 *
 * Options that relax filtering:
 *
 *   - `hidden: true` also yields dotfiles/dot-directories (except `.git`).
 *   - `noIgnore: true` skips every ignore *file* source (`.gitignore`,
 *     `.git/info/exclude`, the global excludes file). Explicit `ignore`
 *     patterns passed by the caller are still honoured, so tools can layer
 *     their own exclusions on top of an unfiltered walk.
 *
 * The walker never throws on unreadable directories: it yields what it can and
 * reports the failure through the optional `onError` hook, so a permission
 * problem deep in a tree cannot abort a glob.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep, isAbsolute, posix } from 'node:path';

/** A single file discovered by the walker. */
export interface WalkEntry {
  /** Absolute path on disk. */
  path: string;
  /** Path relative to the walk root, always using `/` separators. */
  relPath: string;
  /** File size in bytes. */
  size: number;
  /** Last modification time in epoch milliseconds. */
  mtimeMs: number;
}

export interface WalkOptions {
  /** Directory to start from. Defaults to `process.cwd()`. */
  root?: string;
  /** Include dotfiles/dot-directories (`.git` is always excluded). Default false. */
  hidden?: boolean;
  /** Disable all ignore-file sources (`.gitignore`, excludes). Explicit `ignore` still applies. Default false. */
  noIgnore?: boolean;
  /** Stop after yielding this many entries. Default 100. */
  limit?: number;
  /** Hard wall-clock budget in ms. Default 30_000. */
  timeoutMs?: number;
  /** Honour `.gitignore` / `.git/info/exclude` / global excludes. Default true. */
  gitignore?: boolean;
  /** Extra ignore patterns applied at the root (gitignore syntax). */
  ignore?: string[];
  /** Abort signal; checked between directory reads. */
  signal?: AbortSignal;
  /** Called for non-fatal errors (unreadable dir, bad pattern, ...). */
  onError?: (err: Error, path: string) => void;
  /** Called once the walk stops early (limit or timeout). */
  onTruncated?: (reason: 'limit' | 'timeout') => void;
}

/* ------------------------------------------------------------------ */
/* Pattern compilation                                                 */
/* ------------------------------------------------------------------ */

interface CompiledPattern {
  /** Matches a path relative to the ignore file's directory (`/` separated). */
  regex: RegExp;
  /** `true` when the pattern only matches directories. */
  dirOnly: boolean;
  /** `true` when the pattern is a negation (`!foo`). */
  negated: boolean;
  /** `true` when the pattern contains no `/` and may match any path segment. */
  basenameOnly: boolean;
}

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/g;

/** Translate one gitignore glob (already stripped of `!` and trailing `/`). */
function globToRegexSource(glob: string): string {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // `**` — match across separators. Consume an optional following slash.
        i += 2;
        if (glob[i] === '/') {
          out += '(?:.*/)?';
          i += 1;
        } else {
          out += '.*';
        }
        continue;
      }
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
      // Character class: copy through the closing bracket.
      let j = i + 1;
      let cls = '[';
      if (glob[j] === '!' || glob[j] === '^') {
        cls += '^';
        j += 1;
      }
      if (glob[j] === ']') {
        cls += '\\]';
        j += 1;
      }
      while (j < glob.length && glob[j] !== ']') {
        const c = glob[j];
        cls += c === '\\' ? '\\\\' : c;
        j += 1;
      }
      if (j >= glob.length) {
        // Unterminated class — treat `[` literally.
        out += '\\[';
        i += 1;
        continue;
      }
      cls += ']';
      out += cls;
      i = j + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < glob.length) {
      out += glob[i + 1]!.replace(REGEX_SPECIAL, '\\$&');
      i += 2;
      continue;
    }
    out += ch.replace(REGEX_SPECIAL, '\\$&');
    i += 1;
  }
  return out;
}

/**
 * Compile a single gitignore line. Returns `null` for blanks and comments.
 */
export function compileIgnorePattern(line: string): CompiledPattern | null {
  let raw = line.replace(/\r$/, '');
  if (raw === '' || raw.startsWith('#')) return null;

  // Trailing spaces are ignored unless escaped.
  raw = raw.replace(/(?<!\\)\s+$/, '');
  if (raw === '') return null;

  let negated = false;
  if (raw.startsWith('!')) {
    negated = true;
    raw = raw.slice(1);
  } else if (raw.startsWith('\\!') || raw.startsWith('\\#')) {
    raw = raw.slice(1);
  }

  let dirOnly = false;
  if (raw.endsWith('/')) {
    dirOnly = true;
    raw = raw.slice(0, -1);
  }
  if (raw === '') return null;

  // A leading `/` anchors to the ignore file's directory.
  let anchored = false;
  if (raw.startsWith('/')) {
    anchored = true;
    raw = raw.slice(1);
  }

  const basenameOnly = !anchored && !raw.includes('/');
  const body = globToRegexSource(raw);

  // Anchored or slash-containing patterns match the whole relative path;
  // basename-only patterns match any trailing segment.
  const source = basenameOnly ? `(?:^|/)${body}$` : `^${body}$`;

  return {
    regex: new RegExp(source),
    dirOnly,
    negated,
    basenameOnly,
  };
}

/** A compiled ignore file plus the directory it applies to. */
export interface IgnoreLayer {
  /** Directory (relative to root, `/` separated, '' for root) the file lives in. */
  base: string;
  patterns: CompiledPattern[];
}

function parseIgnoreFile(text: string): CompiledPattern[] {
  const out: CompiledPattern[] = [];
  for (const line of text.split('\n')) {
    const compiled = compileIgnorePattern(line);
    if (compiled) out.push(compiled);
  }
  return out;
}

/**
 * Decide whether `relPath` (relative to root, `/` separated) is ignored.
 *
 * `isDir` selects whether directory-only patterns apply. Layers are evaluated
 * shallowest-first so deeper `.gitignore` files override shallower ones, and
 * the last matching pattern wins (git semantics).
 */
export function isIgnored(
  relPath: string,
  isDir: boolean,
  layers: IgnoreLayer[],
): boolean {
  let ignored = false;
  for (const layer of layers) {
    let candidate = relPath;
    if (layer.base !== '') {
      if (relPath === layer.base) continue;
      if (!relPath.startsWith(layer.base + '/')) continue;
      candidate = relPath.slice(layer.base.length + 1);
    }
    for (const pattern of layer.patterns) {
      if (pattern.dirOnly && !isDir) continue;
      if (pattern.regex.test(candidate)) {
        ignored = !pattern.negated;
      }
    }
  }
  return ignored;
}

/* ------------------------------------------------------------------ */
/* Walker                                                              */
/* ------------------------------------------------------------------ */

async function readIgnoreFile(path: string): Promise<CompiledPattern[]> {
  try {
    const text = await readFile(path, 'utf8');
    return parseIgnoreFile(text);
  } catch {
    return [];
  }
}

/** Locate the global git excludes file, if the environment points at one. */
function globalExcludesPath(): string | null {
  const env = process.env;
  if (env.GIT_CONFIG_GLOBAL) return null; // too costly to parse; skip
  const xdg = env.XDG_CONFIG_HOME;
  const home = env.HOME ?? env.USERPROFILE;
  if (xdg) return join(xdg, 'git', 'ignore');
  if (home) return join(home, '.config', 'git', 'ignore');
  return null;
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

/**
 * Walk `opts.root` yielding regular files (symlinks to files included, symlinked
 * directories are not followed to avoid cycles).
 *
 * Entries are yielded in directory-read order; callers that need ordering sort
 * the collected results. The generator honours `limit`, `timeoutMs` and
 * `signal`, and prunes ignored directories before descending.
 */
export async function* walk(opts: WalkOptions = {}): AsyncIterable<WalkEntry> {
  const root = resolve(opts.root ?? process.cwd());
  const limit = opts.limit === undefined ? 100 : Math.max(0, Math.floor(opts.limit));
  const timeoutMs = opts.timeoutMs === undefined ? 30_000 : opts.timeoutMs;
  const includeHidden = opts.hidden === true;
  const useGitignore = opts.gitignore !== false && opts.noIgnore !== true;
  const signal = opts.signal;
  const onError = opts.onError;
  const onTruncated = opts.onTruncated;

  if (limit === 0) return;

  const deadline = Date.now() + timeoutMs;

  // Root-level ignore layers: explicit patterns, global excludes, .git/info/exclude.
  const rootLayers: IgnoreLayer[] = [];
  if (opts.ignore && opts.ignore.length > 0) {
    const patterns = opts.ignore
      .map((line) => compileIgnorePattern(line))
      .filter((p): p is CompiledPattern => p !== null);
    if (patterns.length > 0) rootLayers.push({ base: '', patterns });
  }
  if (useGitignore) {
    const globalPath = globalExcludesPath();
    if (globalPath) {
      const patterns = await readIgnoreFile(globalPath);
      if (patterns.length > 0) rootLayers.push({ base: '', patterns });
    }
    const infoExclude = await readIgnoreFile(join(root, '.git', 'info', 'exclude'));
    if (infoExclude.length > 0) rootLayers.push({ base: '', patterns: infoExclude });
  }

  let yielded = 0;
  let truncated: 'limit' | 'timeout' | null = null;

  // Depth-first stack of directories to visit, each with its inherited layers.
  const stack: Array<{ dir: string; rel: string; layers: IgnoreLayer[] }> = [
    { dir: root, rel: '', layers: rootLayers },
  ];

  while (stack.length > 0) {
    if (signal?.aborted) return;
    if (Date.now() > deadline) {
      truncated = 'timeout';
      break;
    }

    const frame = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(frame.dir, { withFileTypes: true });
    } catch (err) {
      onError?.(err instanceof Error ? err : new Error(String(err)), frame.dir);
      continue;
    }

    // Load this directory's .gitignore for its subtree.
    let layers = frame.layers;
    if (useGitignore) {
      const patterns = await readIgnoreFile(join(frame.dir, '.gitignore'));
      if (patterns.length > 0) {
        layers = [...frame.layers, { base: frame.rel, patterns }];
      }
    }

    // Collect subdirectories to push after processing files, so files in this
    // directory are yielded before descending (breadth-ish, stable order).
    const subdirs: Array<{ dir: string; rel: string; layers: IgnoreLayer[] }> = [];

    for (const entry of entries) {
      if (signal?.aborted) return;

      const name = entry.name;
      const relPath = frame.rel === '' ? name : `${frame.rel}/${name}`;

      // `.git` is always pruned.
      if (name === '.git') continue;
      if (!includeHidden && name.startsWith('.')) continue;

      const isDir = entry.isDirectory();
      const isFile = entry.isFile();
      const isSymlink = entry.isSymbolicLink();

      if (isIgnored(relPath, isDir, layers)) continue;

      if (isDir) {
        subdirs.push({ dir: join(frame.dir, name), rel: relPath, layers });
        continue;
      }

      // Symlinks: include only if they resolve to a file (avoid cycles).
      if (isSymlink) {
        try {
          const st = await stat(join(frame.dir, name));
          if (!st.isFile()) continue;
          if (yielded >= limit) {
            truncated = 'limit';
            break;
          }
          yielded += 1;
          yield {
            path: join(frame.dir, name),
            relPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
          };
          continue;
        } catch {
          continue;
        }
      }

      if (!isFile) continue;

      if (yielded >= limit) {
        truncated = 'limit';
        break;
      }

      let size = 0;
      let mtimeMs = 0;
      try {
        const st = await stat(join(frame.dir, name));
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)), join(frame.dir, name));
        continue;
      }

      yielded += 1;
      yield { path: join(frame.dir, name), relPath, size, mtimeMs };
    }

    if (truncated === 'limit') break;

    // Push subdirectories in reverse so they pop in readdir order.
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
  }

  if (truncated) onTruncated?.(truncated);
}

/**
 * Collect walk results into an array, sorted by modification time (newest
 * first) with a stable path tie-breaker. Convenience wrapper around `walk`.
 */
export async function walkSorted(opts: WalkOptions = {}): Promise<WalkEntry[]> {
  const out: WalkEntry[] = [];
  for await (const entry of walk(opts)) out.push(entry);
  out.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
  });
  return out;
}

/** Normalise a user-supplied path to a `/`-separated relative path. */
export function normaliseRelPath(p: string): string {
  const posixPath = toPosix(p);
  const cleaned = posix.normalize(posixPath);
  return cleaned === '.' ? '' : cleaned.replace(/^\.\//, '');
}

/** Resolve `p` against `root`, returning an absolute path. */
export function resolveWithin(root: string, p: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(root, p);
}

/** Compute the `/`-separated path of `target` relative to `root`. */
export function relativePosix(root: string, target: string): string {
  return toPosix(relative(root, target));
}
