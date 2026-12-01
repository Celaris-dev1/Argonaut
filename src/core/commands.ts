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
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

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
  const k = key.trim().toLowerCase();
  if (k === 'argument-hint' || k === 'argument_hint' || k === 'arguments') return 'argumentHint';
  if (k === 'allowed-tools' || k === 'allowed_tools' || k === 'allowedtools') return 'allowedTools';
  return key.trim();
}

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

function parseFrontmatter(raw: string): Frontmatter {
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== '---') return { data: {}, body: raw };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: raw };

  const data: Record<string, unknown> = {};
  let listKey: string | null = null;

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1].trim()));
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;

    const key = normalizeKey(kv[1]);
    const value = kv[2].trim();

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
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
    return out.length > 0 ? out : undefined;
  }
  if (typeof v === 'string' && v.trim().length > 0) {
    const out = v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function asBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === '0') return false;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* discovery                                                           */
/* ------------------------------------------------------------------ */

function userCommandDirs(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.ARGONAUT_CONFIG_DIR;
  const xdg = env.XDG_CONFIG_HOME;
  const base = explicit ?? (xdg ? join(xdg, 'argonaut') : join(homedir(), '.config', 'argonaut'));
  const dirs = [join(base, 'commands')];
  if (!explicit) dirs.push(join(homedir(), '.claude', 'commands'));
  return dirs;
}

async function walkMarkdown(dir: string, prefix: string, out: string[]): Promise<void> {
  let entries: Awaited<ReturnType<typeof readdir>>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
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
    names.push(m[1] ?? m[2]);
  }
  return names;
}

function buildNamedArgs(args: string[], hint: string | undefined): Map<string, string> {
  const named = new Map<string, string>();
  const positional: string[] = [];

  for (const arg of args) {
    const kv = /^([A-Za-z_][\w-]*)=(.*)$/s.exec(arg);
    if (kv) named.set(kv[1], kv[2]);
    else positional.push(arg);
  }

  const names = namedArgumentNames(hint);
  for (let i = 0; i < names.length && i < positional.length; i++) {
    if (!named.has(names[i])) named.set(names[i], positional[i]);
  }

  return named;
}

function substitutePlaceholders(body: string, args: string[], hint: string | undefined): string {
  const named = buildNamedArgs(args, hint);
  const positional = args.filter((a) => !/^[A-Za-z_][\w-]*=/s.test(a));

  let out = body.split('$ARGUMENTS').join(args.join(' '));

  out = out.replace(/\$(\d+)/g, (_m, digits: string) => {
    const index = Number(digits) - 1;
    return index >= 0 && index < positional.length ? positional[index] : '';
  });

  out = out.replace(/\$([A-Za-z_][\w-]*)/g, (match, name: string) => {
    const value = named.get(name);
    return value === undefined ? match : value;
  });

  return out;
}

function includeFiles(body: string, cwd: string): string {
  return body.replace(/(^|[\s(])@([^\s@`]+)/g, (match, lead: string, rawPath: string) => {
    const target = resolve(cwd, rawPath);
    try {
      if (!existsSync(target) || !statSync(target).isFile()) return match;
      if (statSync(target).size > MAX_INCLUDE_BYTES) return match;
      return `${lead}${require_read(target)}`;
    } catch {
      return match;
    }
  });
}

function require_read(path: string): string {
  // Synchronous read keeps the include pass simple and ordered.
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  return readFileSync(path, 'utf8');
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

/** Exported for tests: the directory separator used when nesting. */
export const COMMAND_NAME_SEPARATOR = sep === '\\' ? '/' : '/';
