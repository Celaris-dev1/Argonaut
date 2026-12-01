/**
 * commands-loader — custom slash commands.
 *
 * Commands are markdown files with optional frontmatter living under
 * `.argonaut/commands/**` (project) and the user config dir. Nested
 * directories become namespaced names (`team/review`).
 *
 * Bodies support three kinds of interpolation, applied in order:
 *   1. placeholders  — `$ARGUMENTS`, `$1`..`$9`, `$name`
 *   2. file includes — `@relative/path`
 *   3. shell         — `` !`cmd` `` (executed in the project cwd)
 *
 * The module deliberately has no runtime imports from other Argonaut
 * modules so it can be exercised in isolation.
 */

import { execSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface CustomCommand {
  name: string;
  description?: string;
  agent?: string;
  model?: string;
  subagent?: boolean;
  argumentHint?: string;
  allowedTools?: string[];
  body: string;
}

const SHELL_TIMEOUT_MS = 30_000;
const MAX_INCLUDE_BYTES = 1_000_000;

/* ------------------------------------------------------------------ */
/* frontmatter                                                         */
/* ------------------------------------------------------------------ */

function unquote(v: string): string {
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return v.slice(1, -1);
    }
  }
  return v;
}

function normalizeKey(key: string): string {
  const k = key.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (k === 'argument-hint' || k === 'arguments' || k === 'argumenthint') return 'argumentHint';
  if (k === 'allowed-tools' || k === 'allowedtools' || k === 'tools') return 'allowedTools';
  return key.trim();
}

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

function parseFrontmatter(raw: string): Frontmatter {
  const text = raw.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || (lines[0] ?? '').trim() !== '---') return { data: {}, body: text };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: text };

  const data: Record<string, unknown> = {};
  let listKey: string | null = null;

  for (let i = 1; i < end; i++) {
    const line = lines[i] ?? '';
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const bucket = data[listKey];
      if (Array.isArray(bucket)) bucket.push(unquote((item[1] ?? '').trim()));
      continue;
    }

    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;

    const key = normalizeKey(kv[1] ?? '');
    const value = (kv[2] ?? '').trim();

    if (value === '') {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = value
        .slice(1, -1)
        .split(',')
        .map((s) => unquote(s.trim()))
        .filter((s) => s.length > 0);
      listKey = null;
    } else {
      data[key] = unquote(value);
      listKey = null;
    }
  }

  return { data, body: lines.slice(end + 1).join('\n') };
}

function asString(v: unknown): string | undefined {
  if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  return undefined;
}

function asStringList(v: unknown): string[] | undefined {
  const split = (s: string): string[] =>
    s
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  if (Array.isArray(v)) {
    const out = v
      .filter((x): x is string => typeof x === 'string')
      .flatMap((x) => split(x));
    return out.length > 0 ? out : undefined;
  }
  if (typeof v === 'string' && v.trim().length > 0) {
    const out = split(v);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function asBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === 'on' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === 'off' || s === '0') return false;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* discovery                                                           */
/* ------------------------------------------------------------------ */

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
}

function userCommandDirs(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.ARGONAUT_CONFIG_DIR;
  const xdg = env.XDG_CONFIG_HOME;
  const home = homeDir(env);
  const base = explicit ?? (xdg ? join(xdg, 'argonaut') : join(home, '.config', 'argonaut'));
  const dirs = [join(base, 'commands')];
  if (!explicit) dirs.push(join(home, '.claude', 'commands'));
  return dirs;
}

interface DirEntry {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

async function walkMarkdown(dir: string, prefix: string, out: string[]): Promise<void> {
  let entries: DirEntry[];
  try {
    entries = (await readdir(dir, { withFileTypes: true })) as unknown as DirEntry[];
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkMarkdown(full, prefix ? `${prefix}/${entry.name}` : entry.name, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      const stem = entry.name.slice(0, -3);
      out.push(`${prefix ? `${prefix}/` : ''}${stem}\u0000${full}`);
    }
  }
}

function sanitizeName(name: string): string {
  return name
    .split('/')
    .map((seg) => seg.trim().replace(/\s+/g, '-'))
    .filter(Boolean)
    .join('/');
}

async function readCommandFile(name: string, file: string): Promise<CustomCommand | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }

  const { data, body } = parseFrontmatter(raw);
  const declared = asString(data.name);
  const finalName = sanitizeName(declared ?? name);
  if (!finalName) return null;

  const cmd: CustomCommand = { name: finalName, body: body.replace(/^\r?\n/, '').trimEnd() };

  const description = asString(data.description);
  if (description) cmd.description = description;
  const agent = asString(data.agent);
  if (agent) cmd.agent = agent;
  const model = asString(data.model);
  if (model) cmd.model = model;
  const subagent = asBool(data.subagent);
  if (subagent !== undefined) cmd.subagent = subagent;
  const hint = asString(data.argumentHint);
  if (hint) cmd.argumentHint = hint;
  const allowed = asStringList(data.allowedTools);
  if (allowed) cmd.allowedTools = allowed;

  return cmd;
}

/**
 * Load every custom command visible from `cwd`.
 *
 * Project commands shadow user-level commands with the same name; the
 * first definition wins. Results are sorted by name for determinism.
 */
export async function loadCommands(cwd: string): Promise<CustomCommand[]> {
  const root = resolve(cwd);
  const env = process.env;

  const projectDirs = [join(root, '.argonaut', 'commands'), join(root, '.claude', 'commands')];
  const dirs = [...projectDirs, ...userCommandDirs(env)];

  const found: string[] = [];
  for (const dir of dirs) {
    await walkMarkdown(dir, '', found);
  }

  const byName = new Map<string, string>();
  for (const entry of found) {
    const idx = entry.indexOf('\u0000');
    const name = entry.slice(0, idx);
    const file = entry.slice(idx + 1);
    const key = sanitizeName(name);
    if (!key || byName.has(key)) continue;
    byName.set(key, file);
  }

  const commands: CustomCommand[] = [];
  for (const [name, file] of byName) {
    const cmd = await readCommandFile(name, file);
    if (cmd) commands.push(cmd);
  }

  commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return commands;
}

/* ------------------------------------------------------------------ */
/* expansion                                                           */
/* ------------------------------------------------------------------ */

function namedArgumentNames(hint: string | undefined): string[] {
  if (!hint) return [];
  const names: string[] = [];
  const re = /<([A-Za-z_][\w-]*)>|\[([A-Za-z_][\w-]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(hint)) !== null) {
    const name = m[1] ?? m[2];
    if (name) names.push(name);
  }
  return names;
}

function buildNamedArgs(args: string[], hint: string | undefined): Map<string, string> {
  const named = new Map<string, string>();
  const positional: string[] = [];

  for (const arg of args) {
    const kv = /^([A-Za-z_][\w-]*)=(.*)$/s.exec(arg);
    if (kv && kv[1] !== undefined && kv[2] !== undefined) named.set(kv[1], kv[2]);
    else positional.push(arg);
  }

  const names = namedArgumentNames(hint);
  for (let i = 0; i < names.length && i < positional.length; i++) {
    const name = names[i];
    const value = positional[i];
    if (name !== undefined && value !== undefined && !named.has(name)) named.set(name, value);
  }

  return named;
}

function substitutePlaceholders(body: string, args: string[], hint: string | undefined): string {
  const named = buildNamedArgs(args, hint);
  const positional = args.filter((a) => !/^[A-Za-z_][\w-]*=/s.test(a));

  // Single pass so that text inserted for one placeholder is never
  // re-scanned as another placeholder.
  return body.replace(/\$(ARGUMENTS(?![A-Za-z0-9_])|\d+|[A-Za-z_][\w-]*)/g, (match, token: string) => {
    if (token === 'ARGUMENTS') return args.join(' ');
    if (/^\d+$/.test(token)) {
      const index = Number(token) - 1;
      const value = index >= 0 && index < positional.length ? positional[index] : '';
      return value ?? '';
    }
    const value = named.get(token);
    return value === undefined ? match : value;
  });
}

/** Trailing characters that commonly follow an `@path` reference in prose. */
const TRAILING_PUNCT = /[.,;:!?)\]}"'>]+$/;

/**
 * Resolve an `@path` reference, tolerating trailing punctuation that is
 * not part of the filename (e.g. `@a.txt.` or `(@a.txt)`). Returns the
 * file contents plus the punctuation that must be re-emitted verbatim,
 * or `null` when no readable file matches.
 */
function resolveInclude(rawPath: string, cwd: string): { content: string; rest: string } | null {
  let candidate = rawPath;
  while (candidate.length > 0) {
    const target = resolve(cwd, candidate);
    try {
      if (existsSync(target) && statSync(target).isFile() && statSync(target).size <= MAX_INCLUDE_BYTES) {
        return { content: readFileSync(target, 'utf8'), rest: rawPath.slice(candidate.length) };
      }
    } catch {
      /* fall through to trimming */
    }
    const trimmed = candidate.replace(TRAILING_PUNCT, '');
    if (trimmed === candidate) break;
    candidate = trimmed;
  }
  return null;
}

function expandIncludesInText(text: string, cwd: string): string {
  // `@` must start a reference: at the beginning of the text or after a
  // non-word character (so `user@example.com` is left alone).
  return text.replace(/(^|[^\w])@([^\s@`]+)/g, (match, lead: string, rawPath: string) => {
    const resolved = resolveInclude(rawPath, cwd);
    if (!resolved) return match;
    return `${lead}${resolved.content}${resolved.rest}`;
  });
}

function includeFiles(body: string, cwd: string): string {
  // Includes are resolved before shell expansion (documented order), so
  // an `@path` inside an inline command is expanded too.
  return expandIncludesInText(body, cwd);
}

function runShell(body: string, cwd: string): string {
  return body.replace(/!`([^`\n]+)`/g, (_match, command: string) => {
    try {
      const stdout = execSync(command, {
        cwd,
        encoding: 'utf8',
        timeout: SHELL_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
      return stdout.replace(/\r?\n$/, '');
    } catch (err) {
      const e = err as { stderr?: string | Buffer; stdout?: string | Buffer };
      const stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr ? e.stderr.toString() : '';
      const stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString() : '';
      return (stdout || stderr).replace(/\r?\n$/, '');
    }
  });
}

/**
 * Expand a command body into the prompt text handed to the agent.
 *
 * Placeholders are filled first, then `@file` includes, then inline
 * shell commands. Unknown `$name` tokens are left untouched so shell
 * variables survive.
 */
export async function expandCommand(cmd: CustomCommand, args: string[], cwd: string): Promise<string> {
  const root = resolve(cwd);
  const withArgs = substitutePlaceholders(cmd.body, args, cmd.argumentHint);
  const withFiles = includeFiles(withArgs, root);
  return runShell(withFiles, root);
}
