/**
 * instructions-loader — assembles the project rule set handed to the model.
 *
 * Sources, in ascending priority order:
 *   1. user-level `AGENTS.md` (fallback `CLAUDE.md`) in the Argonaut config dir
 *   2. `AGENTS.md` (fallback `CLAUDE.md`) in every ancestor of the working
 *      directory, walked root → cwd so the closest file wins
 *   3. `AGENTS.local.md` in a directory, which *replaces* the tracked file for
 *      that directory (local overrides are never committed)
 *   4. `cfg.config.instructions` entries: files, globs and URLs
 *
 * Every loaded document is post-processed: HTML comments are stripped and
 * `@path` lines are inlined recursively (at most four hops, cycle-safe).
 *
 * The loader is deliberately forgiving — a missing or unreadable source is
 * skipped rather than aborting the turn — because instructions are advisory
 * context, not a hard dependency.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { resolvePaths } from '../lib/paths';
import type { LoadedConfig } from '../config/loader';

/** Filenames probed in each directory, in priority order. */
const TRACKED_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;
/** Local override filename; wins over the tracked names in the same directory. */
const LOCAL_NAME = 'AGENTS.local.md';
/** Maximum `@path` import depth (hops below the root document). */
const MAX_IMPORT_HOPS = 4;
/** Per-document size ceiling; larger files are truncated. */
const MAX_DOC_BYTES = 512 * 1024;
/** Network budget for URL instructions. */
const URL_TIMEOUT_MS = 5_000;
/** Directories never descended into while expanding globs. */
const WALK_SKIP = new Set(['node_modules', '.git', '.hg', '.svn']);

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Load every instruction document that applies to `cwd`.
 *
 * Returns the documents in ascending priority order (lowest first). The caller
 * concatenates them into the system prompt.
 */
export async function loadInstructions(cwd: string, cfg: LoadedConfig): Promise<string[]> {
  return collect(resolve(cwd), resolve(cwd), cfg);
}

/**
 * Load instructions for a nested subtree of the project.
 *
 * Identical to {@link loadInstructions} except that the ancestor walk stops at
 * `subtree` instead of `cwd`, so a subagent working in `packages/api` picks up
 * the rules of that subtree without the ones from sibling branches. `cwd` still
 * anchors relative config entries and the project boundary.
 */
export async function loadInstructionsForSubtree(
  cwd: string,
  cfg: LoadedConfig,
  subtree: string,
): Promise<string[]> {
  const root = resolve(cwd);
  const target = resolve(root, subtree);
  return collect(root, target, cfg);
}

/* ------------------------------------------------------------------ */
/* Collection                                                          */
/* ------------------------------------------------------------------ */

async function collect(root: string, target: string, cfg: LoadedConfig): Promise<string[]> {
  const docs: string[] = [];
  const seen = new Set<string>();

  // 1. User-level rules.
  const userDir = resolvePaths().config;
  for (const doc of await readDirDocs(userDir, seen)) docs.push(doc);

  // 2. Ancestors, root → target (closest last).
  for (const dir of ancestors(target)) {
    for (const doc of await readDirDocs(dir, seen)) docs.push(doc);
  }

  // 3. Configured files, globs and URLs. Guard against malformed config so a
  //    bad value degrades to "no extra rules" instead of aborting the turn.
  const entries = cfg?.config?.instructions;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const spec = entry.trim();
      if (spec.length === 0) continue;
      for (const doc of await readConfigured(spec, root, seen)) docs.push(doc);
    }
  }

  return docs;
}

/** Directories from the filesystem root down to `target`, inclusive. */
function ancestors(target: string): string[] {
  const chain: string[] = [];
  let dir = target;
  for (;;) {
    chain.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return chain.reverse();
}

/** Read the tracked (or local-override) document of a single directory. */
async function readDirDocs(dir: string, seen: Set<string>): Promise<string[]> {
  const local = join(dir, LOCAL_NAME);
  if (await isFile(local)) {
    const doc = await readDocument(local, seen);
    return doc === null ? [] : [doc];
  }
  // Fall back to the next tracked name when a higher-priority file exists but
  // yields no content (empty or comment-only), so `CLAUDE.md` still applies.
  for (const name of TRACKED_NAMES) {
    const candidate = join(dir, name);
    if (!(await isFile(candidate))) continue;
    const doc = await readDocument(candidate, seen);
    if (doc !== null) return [doc];
  }
  return [];
}

/** Resolve one `instructions` config entry into zero or more documents. */
async function readConfigured(spec: string, root: string, seen: Set<string>): Promise<string[]> {
  if (isUrl(spec)) {
    // `file://` URLs point at a local document, so route them through the same
    // reader as files: this dedupes against documents already loaded and
    // expands their `@path` imports like any other local source.
    if (spec.startsWith('file://')) {
      const path = decodeURIComponent(spec.slice('file://'.length));
      const doc = await readDocument(path, seen);
      return doc === null ? [] : [doc];
    }
    const doc = await readUrl(spec, seen);
    return doc === null ? [] : [doc];
  }

  const abs = isAbsolute(spec) ? spec : resolve(root, spec);
  if (!hasGlobMagic(spec)) {
    if (!(await isFile(abs))) return [];
    const doc = await readDocument(abs, seen);
    return doc === null ? [] : [doc];
  }

  const matches = await expandGlob(spec, root);
  const docs: string[] = [];
  for (const match of matches) {
    const doc = await readDocument(match, seen);
    if (doc !== null) docs.push(doc);
  }
  return docs;
}

/* ------------------------------------------------------------------ */
/* Document reading                                                    */
/* ------------------------------------------------------------------ */

/**
 * Read, sanitize and import-expand a single document.
 *
 * Returns `null` when the file is unreadable, already visited, or yields no
 * content after comment stripping.
 */
async function readDocument(path: string, seen: Set<string>, hops = 0): Promise<string | null> {
  const abs = resolve(path);
  if (seen.has(abs)) return null;
  seen.add(abs);

  let raw: string;
  try {
    const info = await stat(abs);
    if (!info.isFile()) return null;
    raw = await readFile(abs, 'utf8');
  } catch {
    return null;
  }
  if (raw.length > MAX_DOC_BYTES) raw = raw.slice(0, MAX_DOC_BYTES);

  const cleaned = stripHtmlComments(raw);
  const expanded = await expandImports(cleaned, dirname(abs), seen, hops);
  const trimmed = expanded.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Remove `<!-- ... -->` blocks, including multi-line ones. An unterminated
 * comment is stripped through to the end of the document so a stray opener
 * never leaks markup into the prompt.
 */
function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

/**
 * Inline `@relative/path` lines. A line qualifies when, after trimming, it is a
 * lone `@`-prefixed token that resolves to an existing file.
 */
async function expandImports(
  text: string,
  baseDir: string,
  seen: Set<string>,
  hops: number,
): Promise<string> {
  if (hops >= MAX_IMPORT_HOPS) return text;

  const lines = text.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const target = importTarget(line);
    if (target === null) {
      out.push(line);
      continue;
    }
    const abs = isAbsolute(target) ? target : resolve(baseDir, target);
    if (!(await isFile(abs))) {
      out.push(line);
      continue;
    }
    // Already inlined somewhere up the chain: drop the line instead of
    // repeating the document (also breaks import cycles).
    if (seen.has(abs)) continue;
    const nested = await readDocument(abs, seen, hops + 1);
    // The file exists but contributes nothing (empty or comment-only): drop the
    // directive rather than leaving a dangling `@path` line in the prompt.
    if (nested !== null) out.push(nested);
  }
  return out.join('\n');
}

/** Extract the path of an `@path` line, or `null` when the line is not one. */
function importTarget(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('@')) return null;
  const rest = trimmed.slice(1).trim();
  if (rest.length === 0 || /\s/.test(rest)) return null;
  return rest;
}

/* ------------------------------------------------------------------ */
/* URLs                                                                */
/* ------------------------------------------------------------------ */

function isUrl(spec: string): boolean {
  return /^https?:\/\//i.test(spec) || spec.startsWith('file://');
}

async function readUrl(spec: string, seen: Set<string>): Promise<string | null> {
  // Dedupe repeated URL entries within a single load.
  const key = `url:${spec}`;
  if (seen.has(key)) return null;
  seen.add(key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), URL_TIMEOUT_MS);
  try {
    const res = await fetch(spec, { signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.text();
    const trimmed = stripHtmlComments(body).trim();
    return trimmed.length === 0 ? null : trimmed;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Globs                                                               */
/* ------------------------------------------------------------------ */

function hasGlobMagic(spec: string): boolean {
  return /[*?[{]/.test(spec);
}

/**
 * Expand a glob, returning absolute paths in sorted order.
 *
 * The pattern is resolved against `root` first (so `../rules/*.md` and absolute
 * patterns work), then the walk starts at the longest literal prefix directory
 * instead of the filesystem root — keeping absolute globs cheap.
 */
async function expandGlob(pattern: string, root: string): Promise<string[]> {
  const abs = isAbsolute(pattern) ? resolve(pattern) : resolve(root, pattern);
  const segments = abs.split(sep);

  let split = 0;
  while (split < segments.length && !hasGlobMagic(segments[split]!)) split++;

  const base = segments.slice(0, split).join(sep) || sep;
  const relPattern = segments.slice(split).join('/');
  const matcher = globToRegExp(relPattern);

  const results: string[] = [];
  await walk(base, '', matcher, results);
  results.sort();
  return results;
}

async function walk(dir: string, rel: string, matcher: RegExp, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
    const childAbs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (WALK_SKIP.has(entry.name)) continue;
      await walk(childAbs, childRel, matcher, out);
    } else if (entry.isFile() && matcher.test(childRel)) {
      out.push(childAbs);
    }
  }
}

/** Translate a glob into an anchored regular expression. */
function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close === -1) {
        out += '\\[';
      } else {
        let cls = pattern.slice(i + 1, close);
        let negated = false;
        if (cls.startsWith('!') || cls.startsWith('^')) {
          negated = true;
          cls = cls.slice(1);
        }
        // Escape regex-significant characters inside the class body.
        cls = cls.replace(/[\\\]^]/g, '\\$&');
        out += `[${negated ? '^' : ''}${cls}]`;
        i = close;
      }
    } else if (ch === '{') {
      const close = pattern.indexOf('}', i);
      if (close === -1) {
        out += '\\{';
      } else {
        const options = pattern
          .slice(i + 1, close)
          .split(',')
          .map((o) => o.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        out += `(?:${options.join('|')})`;
        i = close;
      }
    } else if ('\\^$.+()|]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function isFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}
