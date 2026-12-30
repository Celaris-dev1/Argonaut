/**
 * import — migrate a Claude Code / Codex setup into Argonaut
 * (`argonaut import`).
 *
 * Detected sources (project first, then home; project wins conflicts):
 *
 *   instructions  CLAUDE.md, CLAUDE.local.md, .claude/CLAUDE.md,
 *                 ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md
 *                 (AGENTS.md itself is detected as already-native)
 *   settings/mcp  .mcp.json, .claude/settings.json,
 *                 .claude/settings.local.json, ~/.claude.json,
 *                 ~/.claude/settings.json   (Claude `mcpServers`)
 *                 .codex/config.toml, ~/.codex/config.toml
 *                 (Codex `[mcp_servers.*]`)
 *   skills        .claude/skills, .codex/skills, .agents/skills and the
 *                 same three under the home directory
 *
 * Apply step:
 *   - instructions are copied/merged into `<cwd>/AGENTS.md`. An existing
 *     AGENTS.md is backed up (`AGENTS.md.bak`, then `.bak-2`, …) before it
 *     is appended to, and content that is already present (matched by an
 *     `argonaut:imported` marker carrying the source hash) is not
 *     duplicated, so re-running import is a no-op.
 *   - MCP servers are merged into `<cwd>/.argonaut/settings.json` under
 *     Argonaut's native `mcp.servers` key (the Claude/Codex `mcpServers`
 *     spelling is translated; see src/config/schema.ts). Existing target
 *     keys and same-named servers are preserved unless `--force`, and the
 *     previous file is backed up before any rewrite. A legacy top-level
 *     `mcpServers` key in the target is folded into `mcp.servers`.
 *   - skills are copied to `<cwd>/.argonaut/skills/<name>`; an existing
 *     skill is skipped unless `--force` (the old copy is moved to
 *     `.argonaut/backups/skills/` first).
 *
 * Secrets are never imported:
 *   - every MCP `env` value is stripped and replaced with an
 *     `{env:KEY}` placeholder (which the config loader expands from the
 *     process environment); the skipped key names are reported, values
 *     never are;
 *   - `headers` / `http_headers` / `env_http_headers`, `bearer_token*`,
 *     Claude `env` / `apiKeyHelper` / credential helpers and Codex
 *     provider keys are dropped and reported by name;
 *   - secret-looking `args` (`--api-key <v>`, `--token=<v>`, known token
 *     prefixes) and URL passwords / sensitive query params are redacted;
 *   - `.env*`, key/certificate and credential files inside skills, and
 *     symlinks, are not copied.
 *
 * This module is standalone: wiring `import` into src/cli.ts (and help)
 * is left to the caller. `importMain(argv, io)` mirrors `skillsMain`.
 */

import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { toSlashes } from '../lib/paths.ts';
import type { McpServerConfig } from '../config/schema.ts';

export type ImportSourceKind = 'claude' | 'codex';
export type ImportScope = 'project' | 'home';

/** A sanitized MCP server, in Argonaut's native settings shape. */
export type ImportedMcpServer = McpServerConfig;

export interface DetectedSource {
  kind: ImportSourceKind;
  scope: ImportScope;
  /** instructions | settings | mcp | skills */
  type: 'instructions' | 'settings' | 'mcp' | 'skills';
  path: string;
  label: string;
}

export interface ImportAction {
  kind: 'instructions' | 'settings' | 'skill';
  action: 'create' | 'merge' | 'copy' | 'skip' | 'none';
  source?: string;
  target: string;
  detail: string;
}

export interface PlannedSkill {
  name: string;
  source: string;
  target: string;
  /** True when the target already exists (skipped unless forced). */
  exists: boolean;
}

export interface ImportPlan {
  cwd: string;
  home: string;
  detected: DetectedSource[];
  actions: ImportAction[];
  instructions: {
    /** Instruction files that will be copied/merged, in order. */
    sources: string[];
    target: string;
    mode: 'create' | 'merge' | 'none';
  };
  /** Sanitized servers to merge, keyed by name (project wins). */
  mcpServers: Record<string, ImportedMcpServer>;
  /** Server name -> file it was read from. */
  mcpSources: Record<string, string>;
  settingsTarget: string;
  skills: PlannedSkill[];
  /** Secrets / unsupported settings that were deliberately not imported. */
  skipped: string[];
  warnings: string[];
}

export interface ImportResult {
  written: string[];
  backups: string[];
  serversAdded: string[];
  serversSkipped: string[];
  skillsCopied: string[];
  skillsSkipped: string[];
  errors: string[];
}

export interface ImportOptions {
  /** Restrict to one ecosystem. Default: both. */
  from?: ImportSourceKind | 'all';
  /** Include home-directory sources. Default: true. */
  includeHome?: boolean;
  /** Overwrite conflicting servers/skills (still backed up). */
  force?: boolean;
}

export interface ImportIO {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  dryRun?: boolean;
  force?: boolean;
}

export const IMPORT_USAGE = `Usage:
  argonaut import [--dry-run] [--json] [--force] [--from claude|codex|all] [--no-home] [path]

Import a Claude Code / Codex setup into Argonaut:
  CLAUDE.md            -> AGENTS.md (merged, existing file backed up first)
  mcpServers           -> .argonaut/settings.json (as mcp.servers)
  .claude/skills etc.  -> .argonaut/skills/

Secrets are never imported: MCP env values become {env:KEY} placeholders
and skipped keys are reported by name. Use --dry-run to preview the plan.
`;

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
const SECRET_KEY_RE =
  /(api[_-]?key|access[_-]?token|auth|bearer|client[_-]?secret|credential|password|passwd|private[_-]?key|secret|token)/i;
const SECRET_VALUE_RES: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
];

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function displayPath(cwd: string, home: string, path: string): string {
  const rel = relative(cwd, path);
  if (rel && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) return toSlashes(rel);
  const homeRel = relative(home, path);
  if (homeRel && !homeRel.startsWith(`..${sep}`) && homeRel !== '..' && !isAbsolute(homeRel)) {
    return toSlashes(join('~', homeRel));
  }
  return path;
}

/** First free backup path: `<path>.bak`, then `<path>.bak-2`, … */
async function backupPath(path: string): Promise<string> {
  if (!(await exists(`${path}.bak`))) return `${path}.bak`;
  for (let i = 2; ; i++) {
    const candidate = `${path}.bak-${i}`;
    if (!(await exists(candidate))) return candidate;
  }
}

async function backupFile(path: string): Promise<string> {
  const dest = await backupPath(path);
  const content = await readFile(path);
  await writeFile(dest, content);
  return dest;
}

/* ------------------------------------------------------------------ */
/* JSONC (comments + trailing commas), string-aware                    */
/* ------------------------------------------------------------------ */

function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next;
        i++;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else if (ch === ',') {
      // Drop trailing commas: look ahead past whitespace/comments.
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] !== '}' && text[j] !== ']') out += ch;
    } else out += ch;
  }
  return out;
}

function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text.replace(/^\uFEFF/, '')));
}

/* ------------------------------------------------------------------ */
/* Minimal TOML parser (enough for .codex/config.toml)                 */
/* ------------------------------------------------------------------ */

/** Remove a trailing `# comment` that is outside any string. */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** Net bracket depth outside strings; >0 means the value continues. */
function bracketDepth(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return depth;
}

function splitTomlTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

function parseTomlKey(text: string): string[] {
  // Split on dots that are outside quotes: mcp_servers."my.server".env
  const parts: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '.') {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  const keys: string[] = [];
  for (const part of parts) {
    const key = part.trim();
    if (!key) continue;
    if (
      (key.startsWith('"') && key.endsWith('"')) ||
      (key.startsWith("'") && key.endsWith("'"))
    ) {
      keys.push(String(parseTomlValue(key)));
    } else keys.push(key);
  }
  return keys;
}

function parseTomlValue(raw: string): unknown {
  const text = raw.trim();
  if (text.startsWith('"""') || text.startsWith("'''")) {
    const quote = text.slice(0, 3);
    const end = text.indexOf(quote, 3);
    const body = end === -1 ? text.slice(3) : text.slice(3, end);
    return quote === '"""' ? unescapeToml(body.replace(/^\r?\n/, '')) : body.replace(/^\r?\n/, '');
  }
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return unescapeToml(text.slice(1, text.endsWith('"') ? -1 : undefined));
    }
  }
  if (text.startsWith("'")) return text.slice(1, text.endsWith("'") ? -1 : undefined);
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    return inner ? splitTomlTopLevel(inner).map(parseTomlValue) : [];
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const obj: Record<string, unknown> = {};
    for (const pair of splitTomlTopLevel(text.slice(1, -1))) {
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      setNested(obj, parseTomlKey(pair.slice(0, eq)), parseTomlValue(pair.slice(eq + 1)));
    }
    return obj;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  const num = Number(text.replace(/_/g, ''));
  if (text !== '' && !Number.isNaN(num) && /^[+-]?[0-9]/.test(text)) return num;
  return text; // dates and anything else: keep raw, callers ignore it
}

function unescapeToml(text: string): string {
  return text.replace(/\\(.)/g, (_m, c: string) =>
    c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c,
  );
}

function setNested(root: Record<string, unknown>, keys: string[], value: unknown): void {
  let cur: Record<string, unknown> = root;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (last !== undefined) cur[last] = value;
}

function getNested(root: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  let cur = root;
  for (const key of keys) {
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  return cur;
}

/** Parse the TOML subset found in Codex configs. Never throws. */
export function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let section: Record<string, unknown> = root;
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = stripTomlComment(lines[i]!).trim();
    if (!line) continue;
    // Join continuation lines for multi-line arrays / inline tables /
    // triple-quoted strings.
    while (
      i + 1 < lines.length &&
      (bracketDepth(line) > 0 ||
        ((line.includes('"""') || line.includes("'''")) &&
          (line.match(/"""|'''/g) ?? []).length % 2 === 1))
    ) {
      i++;
      line += `\n${stripTomlComment(lines[i]!)}`;
    }
    const arraySection = /^\[\[(.+)\]\]$/.exec(line);
    const plainSection = /^\[(.+)\]$/.exec(line);
    if (arraySection) {
      const keys = parseTomlKey(arraySection[1]!);
      const parent = getNested(root, keys.slice(0, -1));
      const last = keys[keys.length - 1]!;
      if (!Array.isArray(parent[last])) parent[last] = [];
      const entry: Record<string, unknown> = {};
      (parent[last] as unknown[]).push(entry);
      section = entry;
      continue;
    }
    if (plainSection) {
      section = getNested(root, parseTomlKey(plainSection[1]!));
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const keys = parseTomlKey(line.slice(0, eq));
    if (keys.length === 0) continue;
    setNested(section, keys, parseTomlValue(line.slice(eq + 1)));
  }
  return root;
}

/* ------------------------------------------------------------------ */
/* secret scrubbing                                                    */
/* ------------------------------------------------------------------ */

function scrubSecretValues(text: string): { text: string; changed: boolean } {
  let changed = false;
  let out = text;
  for (const re of SECRET_VALUE_RES) {
    out = out.replace(re, () => {
      changed = true;
      return '***';
    });
  }
  return { text: out, changed };
}

function scrubUrl(raw: string, label: string, skipped: string[]): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    const scrubbed = scrubSecretValues(raw);
    if (scrubbed.changed) skipped.push(`${label}: secret-looking value redacted from url`);
    return scrubbed.text;
  }
  let changed = false;
  if (url.password) {
    url.password = '';
    changed = true;
  }
  for (const key of [...url.searchParams.keys()]) {
    if (SECRET_KEY_RE.test(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) skipped.push(`${label}: credentials stripped from url`);
  return url.toString();
}

function scrubArgs(args: string[], label: string, skipped: string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push('***');
      redactNext = false;
      continue;
    }
    const kv = /^(--?[A-Za-z0-9_-]+)=(.*)$/.exec(arg);
    if (kv && SECRET_KEY_RE.test(kv[1]!)) {
      out.push(`${kv[1]}=***`);
      skipped.push(`${label}: value of ${kv[1]} redacted from args`);
      continue;
    }
    if (/^--?[A-Za-z0-9_-]+$/.test(arg) && SECRET_KEY_RE.test(arg)) {
      out.push(arg);
      redactNext = true;
      skipped.push(`${label}: value of ${arg} redacted from args`);
      continue;
    }
    const scrubbed = scrubSecretValues(arg);
    if (scrubbed.changed) skipped.push(`${label}: secret-looking value redacted from args`);
    out.push(scrubbed.text);
  }
  return out;
}

/**
 * Normalize one Claude/Codex MCP server entry into Argonaut's shape,
 * stripping every secret. Returns null when the entry is unusable.
 */
function sanitizeServer(
  name: string,
  raw: unknown,
  sourceLabel: string,
  skipped: string[],
  warnings: string[],
): ImportedMcpServer | null {
  const label = `${sourceLabel} mcpServers.${name}`;
  if (!isPlainObject(raw)) {
    warnings.push(`${label}: not an object, skipped`);
    return null;
  }
  const server: ImportedMcpServer = {};

  if (typeof raw.command === 'string' && raw.command.trim()) {
    const scrubbed = scrubSecretValues(raw.command.trim());
    if (scrubbed.changed) skipped.push(`${label}: secret-looking value redacted from command`);
    server.command = scrubbed.text;
  }
  if (Array.isArray(raw.args)) {
    const args = raw.args.filter((a): a is string => typeof a === 'string');
    if (args.length !== raw.args.length) warnings.push(`${label}: non-string args dropped`);
    if (args.length > 0) server.args = scrubArgs(args, label, skipped);
  }
  if (typeof raw.url === 'string' && raw.url.trim()) {
    server.url = scrubUrl(raw.url.trim(), label, skipped);
  }
  if (typeof raw.enabled === 'boolean') server.enabled = raw.enabled;
  const timeoutSec = raw.startup_timeout_sec;
  if (typeof timeoutSec === 'number' && timeoutSec > 0) {
    server.timeoutMs = Math.round(timeoutSec * 1000);
  } else if (typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0) {
    server.timeoutMs = raw.timeoutMs;
  } else if (typeof raw.timeout === 'number' && raw.timeout > 0) {
    server.timeoutMs = raw.timeout;
  }

  // env: values are never imported. Keep the key as an {env:KEY}
  // placeholder so the server still receives it from the environment.
  const env: Record<string, string> = {};
  const addEnvKey = (key: string, value: unknown): void => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      skipped.push(`${label}.env.${key}: invalid env name, not imported`);
      return;
    }
    const ref =
      typeof value === 'string'
        ? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim()) ??
          /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value.trim())
        : null;
    if (ref) {
      env[key] = `{env:${ref[1]}}`;
    } else {
      env[key] = `{env:${key}}`;
      skipped.push(`${label}.env.${key}: env value stripped (replaced with {env:${key}})`);
    }
  };
  if (isPlainObject(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) addEnvKey(key, value);
  }
  // Codex `env_vars = ["NAME", …]` passes variables through by name.
  if (Array.isArray(raw.env_vars)) {
    for (const key of raw.env_vars) {
      if (typeof key === 'string') env[key] = `{env:${key}}`;
    }
  }
  if (Object.keys(env).length > 0) server.env = env;

  // Anything that can carry a credential and has no Argonaut equivalent.
  for (const key of ['headers', 'http_headers', 'env_http_headers']) {
    if (isPlainObject(raw[key]) && Object.keys(raw[key]).length > 0) {
      skipped.push(
        `${label}.${key}: headers not imported (${Object.keys(raw[key]).join(', ')})`,
      );
    }
  }
  for (const key of Object.keys(raw)) {
    if (
      key.startsWith('bearer_token') ||
      (SECRET_KEY_RE.test(key) &&
        !['command', 'args', 'env', 'env_vars', 'url', 'enabled'].includes(key))
    ) {
      skipped.push(`${label}.${key}: not imported (may hold a secret)`);
    }
  }

  if (!server.command && !server.url) {
    warnings.push(`${label}: no command or url, skipped`);
    return null;
  }
  return server;
}

/* ------------------------------------------------------------------ */
/* source extraction                                                   */
/* ------------------------------------------------------------------ */

interface Collected {
  servers: Record<string, ImportedMcpServer>;
  sources: Record<string, string>;
}

function collectServers(
  into: Collected,
  rawServers: unknown,
  sourcePath: string,
  sourceLabel: string,
  skipped: string[],
  warnings: string[],
): void {
  if (!isPlainObject(rawServers)) return;
  for (const [name, raw] of Object.entries(rawServers)) {
    if (!name.trim()) continue;
    if (into.servers[name]) {
      skipped.push(
        `${sourceLabel} mcpServers.${name}: duplicate, keeping the earlier (higher-priority) definition`,
      );
      continue;
    }
    const server = sanitizeServer(name, raw, sourceLabel, skipped, warnings);
    if (server) {
      into.servers[name] = server;
      into.sources[name] = sourcePath;
    }
  }
}

const CLAUDE_SECRET_KEYS = new Set([
  'env',
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'otelHeadersHelper',
  'gcpAuthRefresh',
]);

/** Pull mcpServers out of a Claude JSON file; report the rest. */
async function collectClaudeJson(
  path: string,
  label: string,
  cwd: string,
  into: Collected,
  skipped: string[],
  warnings: string[],
): Promise<void> {
  const text = await readText(path);
  if (text === null) return;
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch (e) {
    warnings.push(`${label}: could not parse JSON (${(e as Error).message}), skipped`);
    return;
  }
  if (!isPlainObject(parsed)) {
    warnings.push(`${label}: top level is not an object, skipped`);
    return;
  }
  collectServers(into, parsed.mcpServers, path, label, skipped, warnings);
  // ~/.claude.json also carries per-project servers.
  if (isPlainObject(parsed.projects)) {
    const project = parsed.projects[cwd];
    if (isPlainObject(project)) {
      collectServers(into, project.mcpServers, path, `${label} (project)`, skipped, warnings);
    }
  }
  const other = Object.keys(parsed).filter((k) => k !== 'mcpServers' && k !== 'projects');
  const secretKeys = other.filter((k) => CLAUDE_SECRET_KEYS.has(k) || SECRET_KEY_RE.test(k));
  const plainKeys = other.filter((k) => !secretKeys.includes(k));
  for (const key of secretKeys) {
    skipped.push(`${label}.${key}: not imported (may hold a secret)`);
  }
  if (plainKeys.length > 0) {
    skipped.push(`${label}: settings not imported (${plainKeys.join(', ')})`);
  }
}

/** Pull [mcp_servers.*] out of a Codex config.toml; report the rest. */
async function collectCodexToml(
  path: string,
  label: string,
  into: Collected,
  skipped: string[],
  warnings: string[],
): Promise<void> {
  const text = await readText(path);
  if (text === null) return;
  const parsed = parseToml(text);
  collectServers(into, parsed.mcp_servers, path, label, skipped, warnings);
  if (isPlainObject(parsed.model_providers)) {
    for (const [name, provider] of Object.entries(parsed.model_providers)) {
      if (isPlainObject(provider)) {
        for (const key of Object.keys(provider)) {
          if (SECRET_KEY_RE.test(key) || key === 'env_key') {
            skipped.push(`${label} model_providers.${name}.${key}: not imported (may hold a secret)`);
          }
        }
      }
    }
  }
  const other = Object.keys(parsed).filter((k) => k !== 'mcp_servers');
  if (other.length > 0) {
    skipped.push(`${label}: settings not imported (${other.join(', ')})`);
  }
}

/* ------------------------------------------------------------------ */
/* skills discovery                                                    */
/* ------------------------------------------------------------------ */

function sanitizeSkillName(name: string): string | null {
  const clean = name
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '');
  return clean && clean !== '.' && clean !== '..' ? clean : null;
}

async function discoverSkills(
  roots: Array<{ dir: string; kind: ImportSourceKind; scope: ImportScope }>,
  targetRoot: string,
  detected: DetectedSource[],
  skipped: string[],
  display: (p: string) => string,
): Promise<PlannedSkill[]> {
  const skills: PlannedSkill[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    detected.push({
      kind: root.kind,
      scope: root.scope,
      type: 'skills',
      path: root.dir,
      label: `${display(root.dir)}/`,
    });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const full = join(root.dir, entry.name);
      let rawName: string | null = null;
      if (entry.isDirectory()) {
        const children = await readdir(full).catch(() => [] as string[]);
        if (children.some((c) => c.toLowerCase() === 'skill.md')) rawName = entry.name;
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const stem = entry.name.slice(0, -3);
        if (stem.toLowerCase() !== 'readme') rawName = stem;
      }
      if (!rawName) continue;
      const name = sanitizeSkillName(rawName);
      if (!name) continue;
      if (seen.has(name)) {
        skipped.push(
          `skill ${name} (${display(full)}): duplicate, keeping the earlier (higher-priority) copy`,
        );
        continue;
      }
      seen.add(name);
      const target = join(targetRoot, entry.isDirectory() ? name : `${name}.md`);
      skills.push({ name, source: full, target, exists: await exists(target) });
    }
  }
  return skills;
}

/* ------------------------------------------------------------------ */
/* plan                                                                */
/* ------------------------------------------------------------------ */

/**
 * Inspect `cwd` (project) and `home` for Claude Code / Codex config and
 * return everything `applyImport` would do. Reads only; never writes.
 */
export async function planImport(
  cwd: string,
  home: string = homedir(),
  opts: ImportOptions = {},
): Promise<ImportPlan> {
  const root = resolve(cwd);
  const homeDir = resolve(home);
  const from = opts.from ?? 'all';
  const includeHome = opts.includeHome ?? true;
  const wantClaude = from === 'all' || from === 'claude';
  const wantCodex = from === 'all' || from === 'codex';
  const display = (p: string): string => displayPath(root, homeDir, p);

  const detected: DetectedSource[] = [];
  const skipped: string[] = [];
  const warnings: string[] = [];
  const collected: Collected = { servers: {}, sources: {} };

  const detect = async (
    kind: ImportSourceKind,
    scope: ImportScope,
    type: DetectedSource['type'],
    path: string,
  ): Promise<boolean> => {
    if (!(await exists(path))) return false;
    detected.push({ kind, scope, type, path, label: display(path) });
    return true;
  };

  /* instructions ---------------------------------------------------- */
  const agentsTarget = join(root, 'AGENTS.md');
  const agentsExists = await detect('codex', 'project', 'instructions', agentsTarget);

  const projectInstructions: string[] = [];
  if (wantClaude) {
    for (const rel of ['CLAUDE.md', 'CLAUDE.local.md', join('.claude', 'CLAUDE.md')]) {
      const path = join(root, rel);
      if (await detect('claude', 'project', 'instructions', path)) {
        projectInstructions.push(path);
      }
    }
  }
  const homeInstructions: string[] = [];
  if (includeHome) {
    if (wantClaude) {
      const path = join(homeDir, '.claude', 'CLAUDE.md');
      if (await detect('claude', 'home', 'instructions', path)) homeInstructions.push(path);
    }
    if (wantCodex) {
      const path = join(homeDir, '.codex', 'AGENTS.md');
      if (await detect('codex', 'home', 'instructions', path)) homeInstructions.push(path);
    }
  }
  // Home instructions are personal preferences; only fall back to them
  // when the project has none of its own.
  let instructionSources = projectInstructions;
  if (projectInstructions.length === 0) {
    instructionSources = homeInstructions;
  } else {
    for (const path of homeInstructions) {
      skipped.push(
        `${display(path)}: home instructions not copied (project instructions take precedence)`,
      );
    }
  }
  const agentsText = agentsExists ? ((await readText(agentsTarget)) ?? '') : '';
  const pendingInstructions: string[] = [];
  for (const source of instructionSources) {
    const content = await readText(source);
    if (content === null || content.trim() === '') {
      if (content !== null) warnings.push(`${display(source)}: empty, skipped`);
      continue;
    }
    if (agentsExists && alreadyImported(agentsText, content)) {
      skipped.push(`${display(source)}: already present in AGENTS.md`);
      continue;
    }
    pendingInstructions.push(source);
  }
  const instructionMode: ImportPlan['instructions']['mode'] =
    pendingInstructions.length === 0 ? 'none' : agentsExists ? 'merge' : 'create';

  /* settings / MCP --------------------------------------------------- */
  if (wantClaude) {
    const candidates: Array<{ path: string; scope: ImportScope; type: DetectedSource['type'] }> = [
      { path: join(root, '.mcp.json'), scope: 'project', type: 'mcp' },
      { path: join(root, '.claude', 'settings.json'), scope: 'project', type: 'settings' },
      { path: join(root, '.claude', 'settings.local.json'), scope: 'project', type: 'settings' },
    ];
    if (includeHome) {
      candidates.push(
        { path: join(homeDir, '.claude.json'), scope: 'home', type: 'mcp' },
        { path: join(homeDir, '.claude', 'settings.json'), scope: 'home', type: 'settings' },
      );
    }
    for (const c of candidates) {
      if (await detect('claude', c.scope, c.type, c.path)) {
        await collectClaudeJson(c.path, display(c.path), root, collected, skipped, warnings);
      }
    }
  }
  if (wantCodex) {
    const candidates: Array<{ path: string; scope: ImportScope }> = [
      { path: join(root, '.codex', 'config.toml'), scope: 'project' },
    ];
    if (includeHome) candidates.push({ path: join(homeDir, '.codex', 'config.toml'), scope: 'home' });
    for (const c of candidates) {
      if (await detect('codex', c.scope, 'settings', c.path)) {
        await collectCodexToml(c.path, display(c.path), collected, skipped, warnings);
      }
    }
  }

  const settingsTarget = join(root, '.argonaut', 'settings.json');
  const existingSettings = await readExistingSettings(settingsTarget, display, warnings);
  const existingServers = existingServerNames(existingSettings);
  const serverNames = Object.keys(collected.servers);
  const conflicting = serverNames.filter((n) => existingServers.has(n));

  /* skills ------------------------------------------------------------ */
  const skillRoots: Array<{ dir: string; kind: ImportSourceKind; scope: ImportScope }> = [];
  if (wantClaude) skillRoots.push({ dir: join(root, '.claude', 'skills'), kind: 'claude', scope: 'project' });
  if (wantCodex) {
    skillRoots.push(
      { dir: join(root, '.codex', 'skills'), kind: 'codex', scope: 'project' },
      { dir: join(root, '.agents', 'skills'), kind: 'codex', scope: 'project' },
    );
  }
  if (includeHome) {
    if (wantClaude) skillRoots.push({ dir: join(homeDir, '.claude', 'skills'), kind: 'claude', scope: 'home' });
    if (wantCodex) {
      skillRoots.push(
        { dir: join(homeDir, '.codex', 'skills'), kind: 'codex', scope: 'home' },
        { dir: join(homeDir, '.agents', 'skills'), kind: 'codex', scope: 'home' },
      );
    }
  }
  const skills = await discoverSkills(
    skillRoots,
    join(root, '.argonaut', 'skills'),
    detected,
    skipped,
    display,
  );

  /* actions ----------------------------------------------------------- */
  const actions: ImportAction[] = [];
  if (instructionMode !== 'none') {
    actions.push({
      kind: 'instructions',
      action: instructionMode,
      source: pendingInstructions[0],
      target: agentsTarget,
      detail:
        instructionMode === 'create'
          ? `create AGENTS.md from ${pendingInstructions.map(display).join(', ')}`
          : `merge ${pendingInstructions.map(display).join(', ')} into AGENTS.md (backed up first)`,
    });
  } else if (agentsExists) {
    actions.push({
      kind: 'instructions',
      action: 'none',
      target: agentsTarget,
      detail: 'AGENTS.md already present; nothing to merge',
    });
  }
  if (serverNames.length > 0) {
    const fresh = serverNames.filter((n) => !existingServers.has(n));
    actions.push({
      kind: 'settings',
      action: 'merge',
      target: settingsTarget,
      detail:
        `merge ${serverNames.length} MCP server(s) into ${display(settingsTarget)} as mcp.servers: ` +
        serverNames.join(', ') +
        (conflicting.length > 0
          ? ` (${conflicting.join(', ')} already defined there${opts.force ? ', will overwrite with backup' : ', kept as-is'})`
          : '') +
        (fresh.length === 0 && !opts.force ? ' — no change' : ''),
    });
  }
  for (const skill of skills) {
    actions.push({
      kind: 'skill',
      action: skill.exists && !opts.force ? 'skip' : 'copy',
      source: skill.source,
      target: skill.target,
      detail:
        skill.exists && !opts.force
          ? `skill ${skill.name} already exists at ${display(skill.target)}, skipped`
          : `copy skill ${skill.name} from ${display(skill.source)} to ${display(skill.target)}`,
    });
  }

  return {
    cwd: root,
    home: homeDir,
    detected,
    actions,
    instructions: { sources: pendingInstructions, target: agentsTarget, mode: instructionMode },
    mcpServers: collected.servers,
    mcpSources: collected.sources,
    settingsTarget,
    skills,
    skipped,
    warnings,
  };
}

function importMarker(sourceLabel: string, content: string): string {
  return `<!-- argonaut:imported source="${sourceLabel}" sha256="${sha256(content.trim())}" -->`;
}

function alreadyImported(agentsText: string, content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (agentsText.includes(`sha256="${sha256(trimmed)}"`)) return true;
  return agentsText.includes(trimmed);
}

async function readExistingSettings(
  path: string,
  display: (p: string) => string,
  warnings: string[],
): Promise<Record<string, unknown> | null> {
  const text = await readText(path);
  if (text === null) return null;
  try {
    const parsed = parseJsonc(text);
    if (!isPlainObject(parsed)) {
      warnings.push(`${display(path)}: top level is not an object; it will not be modified`);
      return null;
    }
    return parsed;
  } catch (e) {
    warnings.push(
      `${display(path)}: could not parse existing settings (${(e as Error).message}); it will not be modified`,
    );
    return null;
  }
}

function existingServerNames(settings: Record<string, unknown> | null): Set<string> {
  const names = new Set<string>();
  if (!settings) return names;
  if (isPlainObject(settings.mcp) && isPlainObject(settings.mcp.servers)) {
    for (const name of Object.keys(settings.mcp.servers)) names.add(name);
  }
  if (isPlainObject(settings.mcpServers)) {
    for (const name of Object.keys(settings.mcpServers)) names.add(name);
  }
  return names;
}

/* ------------------------------------------------------------------ */
/* apply                                                               */
/* ------------------------------------------------------------------ */

const SECRET_FILE_RE =
  /(^\.env(\..*)?$|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)|credentials)/i;

async function copySkill(source: string, target: string, skippedFiles: string[]): Promise<void> {
  const sourceStat = await stat(source);
  await mkdir(dirname(target), { recursive: true });
  if (!sourceStat.isDirectory()) {
    await cp(source, target);
    return;
  }
  await cp(source, target, {
    recursive: true,
    dereference: false,
    filter: (from) => {
      const name = basename(from);
      if (SKIP_DIRS.has(name)) return false;
      if (from !== source && SECRET_FILE_RE.test(name)) {
        skippedFiles.push(`${from}: secret-looking file not copied`);
        return false;
      }
      return true;
    },
  });
  // cp copies symlinks as symlinks; drop them so an imported skill can
  // never point outside its folder.
  const prune = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        await rm(full, { force: true });
        skippedFiles.push(`${full}: symlink not copied`);
      } else if (entry.isDirectory()) await prune(full);
    }
  };
  await prune(target);
}

/**
 * Execute a plan produced by `planImport`. Existing files are backed up
 * before they are modified; nothing is overwritten silently. Per-action
 * failures are collected in `result.errors` and do not stop other actions.
 */
export async function applyImport(
  plan: ImportPlan,
  opts: { force?: boolean } = {},
): Promise<ImportResult> {
  const result: ImportResult = {
    written: [],
    backups: [],
    serversAdded: [],
    serversSkipped: [],
    skillsCopied: [],
    skillsSkipped: [],
    errors: [],
  };
  const display = (p: string): string => displayPath(plan.cwd, plan.home, p);

  /* instructions */
  if (plan.instructions.mode !== 'none') {
    try {
      const target = plan.instructions.target;
      const existing = (await readText(target)) ?? '';
      const additions: string[] = [];
      for (const source of plan.instructions.sources) {
        const content = await readText(source);
        if (content === null || content.trim() === '') continue;
        if (existing && alreadyImported(existing, content)) continue;
        const label = display(source);
        additions.push(
          plan.instructions.mode === 'create' && additions.length === 0
            ? `${content.trimEnd()}\n\n${importMarker(label, content)}\n`
            : `## Imported from ${label}\n\n${content.trim()}\n\n${importMarker(label, content)}`,
        );
      }
      if (additions.length > 0) {
        if (existing) result.backups.push(await backupFile(target));
        const next = existing
          ? `${existing.trimEnd()}\n\n${additions.join('\n\n')}\n`
          : additions.join('\n\n') + (additions.length > 1 ? '\n' : '');
        await writeFile(target, next, 'utf8');
        result.written.push(target);
      }
    } catch (e) {
      result.errors.push(`instructions: ${(e as Error).message}`);
    }
  }

  /* settings / MCP servers */
  const serverNames = Object.keys(plan.mcpServers);
  if (serverNames.length > 0) {
    try {
      const target = plan.settingsTarget;
      const targetExists = await exists(target);
      const warnings: string[] = [];
      const current = targetExists
        ? await readExistingSettings(target, display, warnings)
        : {};
      if (current === null) {
        result.errors.push(
          `settings: ${display(target)} exists but could not be parsed; left untouched`,
        );
      } else {
        const next: Record<string, unknown> = { ...current };
        const mcp: Record<string, unknown> = isPlainObject(next.mcp) ? { ...next.mcp } : {};
        const servers: Record<string, unknown> = isPlainObject(mcp.servers)
          ? { ...mcp.servers }
          : {};
        // Fold a legacy top-level mcpServers key into mcp.servers.
        let changed = false;
        if (isPlainObject(next.mcpServers)) {
          for (const [name, raw] of Object.entries(next.mcpServers)) {
            if (!(name in servers)) servers[name] = raw;
          }
          delete next.mcpServers;
          changed = true;
        }
        for (const name of serverNames) {
          if (name in servers && !opts.force) {
            result.serversSkipped.push(name);
            continue;
          }
          const before = JSON.stringify(servers[name]);
          servers[name] = plan.mcpServers[name];
          if (JSON.stringify(servers[name]) !== before) changed = true;
          result.serversAdded.push(name);
        }
        if (changed) {
          mcp.servers = servers;
          next.mcp = mcp;
          await mkdir(dirname(target), { recursive: true });
          if (targetExists) result.backups.push(await backupFile(target));
          await writeFile(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
          result.written.push(target);
        } else {
          // Everything already defined identically: report as skipped.
          result.serversAdded = result.serversAdded.filter(
            (n) => !result.serversSkipped.includes(n),
          );
          for (const name of serverNames) {
            if (!result.serversSkipped.includes(name)) result.serversSkipped.push(name);
          }
          result.serversAdded = [];
        }
      }
    } catch (e) {
      result.errors.push(`settings: ${(e as Error).message}`);
    }
  }

  /* skills */
  for (const skill of plan.skills) {
    try {
      const targetExists = await exists(skill.target);
      if (targetExists && !opts.force) {
        result.skillsSkipped.push(skill.name);
        continue;
      }
      if (targetExists && opts.force) {
        const backupDir = join(plan.cwd, '.argonaut', 'backups', 'skills');
        await mkdir(backupDir, { recursive: true });
        let backup = join(backupDir, basename(skill.target));
        for (let i = 2; await exists(backup); i++) {
          backup = join(backupDir, `${basename(skill.target)}-${i}`);
        }
        await rename(skill.target, backup);
        result.backups.push(backup);
      }
      const skippedFiles: string[] = [];
      await copySkill(skill.source, skill.target, skippedFiles);
      for (const s of skippedFiles) plan.skipped.push(s);
      result.skillsCopied.push(skill.name);
      result.written.push(skill.target);
    } catch (e) {
      result.errors.push(`skill ${skill.name}: ${(e as Error).message}`);
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* CLI entry                                                           */
/* ------------------------------------------------------------------ */

function renderPlan(plan: ImportPlan, dryRun: boolean): string {
  const lines: string[] = [];
  lines.push(dryRun ? 'Import plan (dry run — nothing will be written):' : 'Import plan:');
  if (plan.detected.length === 0) {
    lines.push('  No Claude Code or Codex configuration found.');
  } else {
    lines.push('Detected:');
    for (const d of plan.detected) {
      lines.push(`  ${d.kind} (${d.scope})  ${d.label}`);
    }
  }
  if (plan.actions.length > 0) {
    lines.push('Actions:');
    for (const action of plan.actions) lines.push(`  ${action.detail}`);
  } else if (plan.detected.length > 0) {
    lines.push('Actions: none — everything is already imported.');
  }
  if (plan.skipped.length > 0) {
    lines.push('Skipped (secrets and unsupported settings are never imported):');
    for (const s of plan.skipped) lines.push(`  - ${s}`);
  }
  for (const w of plan.warnings) lines.push(`Warning: ${w}`);
  return `${lines.join('\n')}\n`;
}

function renderResult(plan: ImportPlan, result: ImportResult): string {
  const display = (p: string): string => displayPath(plan.cwd, plan.home, p);
  const lines: string[] = [];
  if (result.written.length > 0) {
    lines.push('Written:');
    for (const p of result.written) lines.push(`  ${display(p)}`);
  } else {
    lines.push('Nothing written.');
  }
  if (result.serversAdded.length > 0) {
    lines.push(`MCP servers merged: ${result.serversAdded.join(', ')}`);
  }
  if (result.serversSkipped.length > 0) {
    lines.push(`MCP servers kept as already defined: ${result.serversSkipped.join(', ')}`);
  }
  if (result.skillsCopied.length > 0) {
    lines.push(`Skills copied: ${result.skillsCopied.join(', ')}`);
  }
  if (result.skillsSkipped.length > 0) {
    lines.push(`Skills skipped (already exist): ${result.skillsSkipped.join(', ')}`);
  }
  if (result.backups.length > 0) {
    lines.push('Backups:');
    for (const p of result.backups) lines.push(`  ${display(p)}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function importMain(argv: string[], io: ImportIO = {}): Promise<number> {
  const baseCwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const out = io.out ?? ((s: string) => process.stdout.write(s));
  const err = io.err ?? ((s: string) => process.stderr.write(s));

  let dryRun = io.dryRun ?? false;
  let force = io.force ?? false;
  let json = false;
  let includeHome = true;
  let from: ImportSourceKind | 'all' = 'all';
  let positional: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case '--dry-run':
      case '-n':
        dryRun = true;
        break;
      case '--force':
        force = true;
        break;
      case '--json':
        json = true;
        break;
      case '--no-home':
        includeHome = false;
        break;
      case '--help':
      case '-h':
        out(IMPORT_USAGE);
        return EXIT_OK;
      case '--from': {
        const value = argv[++i];
        if (value !== 'claude' && value !== 'codex' && value !== 'all') {
          err(`import: --from expects claude, codex or all\n${IMPORT_USAGE}`);
          return EXIT_USAGE;
        }
        from = value;
        break;
      }
      default:
        if (arg.startsWith('--from=')) {
          const value = arg.slice('--from='.length);
          if (value !== 'claude' && value !== 'codex' && value !== 'all') {
            err(`import: --from expects claude, codex or all\n${IMPORT_USAGE}`);
            return EXIT_USAGE;
          }
          from = value;
        } else if (arg.startsWith('-')) {
          err(`import: unknown option ${arg}\n${IMPORT_USAGE}`);
          return EXIT_USAGE;
        } else if (positional === undefined) {
          positional = arg;
        } else {
          err(`import: unexpected argument ${arg}\n${IMPORT_USAGE}`);
          return EXIT_USAGE;
        }
    }
  }

  const cwd = positional ? resolve(baseCwd, positional) : resolve(baseCwd);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();

  try {
    const plan = await planImport(cwd, home, { from, includeHome, force });
    if (dryRun) {
      out(json ? `${JSON.stringify({ dryRun: true, plan }, null, 2)}\n` : renderPlan(plan, true));
      return EXIT_OK;
    }
    const result = await applyImport(plan, { force });
    if (json) {
      out(`${JSON.stringify({ dryRun: false, plan, result }, null, 2)}\n`);
    } else {
      out(renderPlan(plan, false));
      out(renderResult(plan, result));
    }
    for (const e of result.errors) err(`import: ${e}\n`);
    return result.errors.length > 0 ? EXIT_ERROR : EXIT_OK;
  } catch (e) {
    err(`import: ${(e as Error).message}\n`);
    return EXIT_ERROR;
  }
}
