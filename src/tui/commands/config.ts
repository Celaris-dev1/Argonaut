/**
 * cmd-config — slash commands that read and mutate persisted settings.
 *
 * Commands (§6/§15):
 *   /config key=value     set (or read) a settings key
 *   /permissions          inspect / edit permission mode and rules
 *   /theme [name]         pick a theme (stored in tui.jsonc)
 *   /keybinds [a=keys]    override a keybinding (stored in tui.jsonc)
 *   /init [--force]       create a starter AGENTS.md
 *   /memory [add|clear]   stored memory notes (UI lands in wave 3)
 *   /add-dir <path>       register an extra working directory
 *   /statusline [text]    stored status-line template (UI lands in wave 3)
 *   /output-style [name]  stored output style (UI lands in wave 3)
 *
 * The module is deliberately self-contained: it only depends on `lib/paths`
 * and `node:fs`, so it can be exercised in isolation before the rest of the
 * TUI exists. The `SlashCommand`/`SlashCtx`/`SlashRegistry` shapes mirror the
 * shared contract structurally, so a real registry accepts these commands
 * without adapters.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { resolvePaths } from '../../lib/paths';

/* ------------------------------------------------------------------ */
/* Contract-shaped types (structural mirrors)                          */
/* ------------------------------------------------------------------ */

export interface SlashCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: SlashCtx): Promise<void> | void;
}

export interface SlashCtx {
  app: unknown;
  client: unknown;
  print(text: string): void;
  /** Optional working directory; defaults to `process.cwd()`. */
  cwd?: string;
}

export interface SlashRegistryLike {
  register(c: SlashCommand): void;
}

/* ------------------------------------------------------------------ */
/* Settings storage                                                    */
/* ------------------------------------------------------------------ */

/** Absolute path of the user settings file (`<config>/settings.json`). */
export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaths(env).config, 'settings.json');
}

/** Absolute path of the TUI settings file (`<config>/tui.jsonc`). */
export function tuiConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaths(env).config, 'tui.jsonc');
}

/**
 * Strip JSONC comments and trailing commas so `JSON.parse` accepts the file.
 * String literals (including escapes) are preserved verbatim.
 */
export function stripJsonc(src: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let inLine = false;
  let inBlock = false;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      i++;
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (next !== undefined) out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before `}` or `]` (outside strings — the pass above
  // already dropped comments, and a comma inside a string is never followed by
  // a closing bracket in valid JSONC).
  return out.replace(/,(\s*[}\]])/g, '$1');
}

async function readJsoncObject(path: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (raw.trim() === '') return {};
  const parsed = JSON.parse(stripJsonc(raw)) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path}: expected a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonObject(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Read the user settings object (empty when the file does not exist). */
export async function readSettings(env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown>> {
  return readJsoncObject(settingsPath(env));
}

/** Persist the user settings object. */
export async function writeSettings(
  value: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await writeJsonObject(settingsPath(env), value);
}

/** Read the TUI settings object (empty when the file does not exist). */
export async function readTuiSettings(env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown>> {
  return readJsoncObject(tuiConfigPath(env));
}

/** Persist the TUI settings object. */
export async function writeTuiSettings(
  value: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await writeJsonObject(tuiConfigPath(env), value);
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Split `a.b.c` into path segments, honouring `a["b.c"]`-free simple syntax. */
function splitKey(key: string): string[] {
  return key.split('.').filter((s) => s.length > 0);
}

function getPath(obj: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    const next = cur[seg];
    if (!isPlainObject(next)) {
      const created: Record<string, unknown> = {};
      cur[seg] = created;
      cur = created;
    } else {
      cur = next;
    }
  }
  cur[path[path.length - 1]!] = value;
}

function deletePath(obj: Record<string, unknown>, path: string[]): boolean {
  let cur: unknown = obj;
  for (let i = 0; i < path.length - 1; i++) {
    if (!isPlainObject(cur)) return false;
    cur = cur[path[i]!];
  }
  if (!isPlainObject(cur)) return false;
  const last = path[path.length - 1]!;
  if (!(last in cur)) return false;
  delete cur[last];
  return true;
}

/** Parse a CLI value: JSON when it looks structured, otherwise a raw string. */
function parseValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined) return '(unset)';
  return JSON.stringify(v);
}

function flatten(obj: Record<string, unknown>, prefix = ''): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) out.push(...flatten(v, key));
    else out.push([key, v]);
  }
  return out;
}

function cwdOf(ctx: SlashCtx): string {
  return ctx.cwd ?? process.cwd();
}

/* ------------------------------------------------------------------ */
/* /config                                                             */
/* ------------------------------------------------------------------ */

const configCommand: SlashCommand = {
  name: 'config',
  description: 'Show or set a configuration value',
  args: '[key[=value]]',
  async run(args, ctx) {
    const trimmed = args.trim();
    if (trimmed === '') {
      const settings = await readSettings();
      const entries = flatten(settings);
      if (entries.length === 0) {
        ctx.print('No settings configured.');
        return;
      }
      for (const [key, value] of entries) ctx.print(`${key}=${formatValue(value)}`);
      return;
    }

    const eq = trimmed.indexOf('=');
    if (eq === -1) {
      const key = trimmed;
      const settings = await readSettings();
      const value = getPath(settings, splitKey(key));
      ctx.print(`${key}=${formatValue(value)}`);
      return;
    }

    const key = trimmed.slice(0, eq).trim();
    const rawValue = trimmed.slice(eq + 1);
    if (key === '') {
      ctx.print('error: missing key (usage: /config key=value)');
      return;
    }
    const settings = await readSettings();
    const path = splitKey(key);
    if (rawValue.trim() === '') {
      deletePath(settings, path);
      await writeSettings(settings);
      ctx.print(`unset ${key}`);
      return;
    }
    const value = parseValue(rawValue);
    setPath(settings, path, value);
    await writeSettings(settings);
    ctx.print(`${key}=${formatValue(value)}`);
  },
};

/* ------------------------------------------------------------------ */
/* /permissions                                                        */
/* ------------------------------------------------------------------ */

interface PermissionRuleShape {
  action: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
}

const PERMISSION_MODES = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'] as const;

function readRules(settings: Record<string, unknown>): PermissionRuleShape[] {
  const perms = settings.permissions;
  if (!isPlainObject(perms)) return [];
  const rules = perms.rules;
  if (!Array.isArray(rules)) return [];
  return rules.filter(
    (r): r is PermissionRuleShape =>
      isPlainObject(r) &&
      typeof r.action === 'string' &&
      typeof r.pattern === 'string' &&
      (r.effect === 'allow' || r.effect === 'ask' || r.effect === 'deny'),
  );
}

const permissionsCommand: SlashCommand = {
  name: 'permissions',
  description: 'Show or edit permission mode and rules',
  args: '[mode=<m> | add <action> <pattern> <effect> | remove <index>]',
  async run(args, ctx) {
    const parts = args.trim().split(/\s+/).filter((s) => s.length > 0);
    const settings = await readSettings();

    if (parts.length === 0) {
      const perms = isPlainObject(settings.permissions) ? settings.permissions : {};
      const mode = typeof perms.mode === 'string' ? perms.mode : typeof settings.mode === 'string' ? settings.mode : 'ask';
      ctx.print(`mode: ${mode}`);
      const rules = readRules(settings);
      if (rules.length === 0) {
        ctx.print('rules: (none)');
      } else {
        rules.forEach((r, i) => ctx.print(`rules[${i}]: ${r.effect} ${r.action} ${r.pattern}`));
      }
      return;
    }

    const head = parts[0]!;
    if (head.startsWith('mode=')) {
      const mode = head.slice('mode='.length);
      if (!(PERMISSION_MODES as readonly string[]).includes(mode)) {
        ctx.print(`error: unknown mode '${mode}' (expected ${PERMISSION_MODES.join(', ')})`);
        return;
      }
      const perms = isPlainObject(settings.permissions) ? { ...settings.permissions } : {};
      perms.mode = mode;
      settings.permissions = perms;
      await writeSettings(settings);
      ctx.print(`mode: ${mode}`);
      return;
    }

    if (head === 'add') {
      const [, action, pattern, effect] = parts;
      if (!action || !pattern || !effect) {
        ctx.print('error: usage: /permissions add <action> <pattern> <effect>');
        return;
      }
      if (effect !== 'allow' && effect !== 'ask' && effect !== 'deny') {
        ctx.print(`error: unknown effect '${effect}' (expected allow, ask, deny)`);
        return;
      }
      const perms = isPlainObject(settings.permissions) ? { ...settings.permissions } : {};
      const rules = readRules(settings);
      rules.push({ action, pattern, effect });
      perms.rules = rules;
      settings.permissions = perms;
      await writeSettings(settings);
      ctx.print(`added rule: ${effect} ${action} ${pattern}`);
      return;
    }

    if (head === 'remove') {
      const idx = Number(parts[1]);
      const rules = readRules(settings);
      if (!Number.isInteger(idx) || idx < 0 || idx >= rules.length) {
        ctx.print(`error: no rule at index ${parts[1] ?? ''}`);
        return;
      }
      const [removed] = rules.splice(idx, 1);
      const perms = isPlainObject(settings.permissions) ? { ...settings.permissions } : {};
      perms.rules = rules;
      settings.permissions = perms;
      await writeSettings(settings);
      ctx.print(`removed rule: ${removed!.effect} ${removed!.action} ${removed!.pattern}`);
      return;
    }

    ctx.print(`error: unknown argument '${head}'`);
  },
};

/* ------------------------------------------------------------------ */
/* /theme                                                              */
/* ------------------------------------------------------------------ */

const themeCommand: SlashCommand = {
  name: 'theme',
  description: 'Show or set the active theme',
  args: '[name]',
  async run(args, ctx) {
    const name = args.trim();
    const tui = await readTuiSettings();
    if (name === '') {
      const current = typeof tui.theme === 'string' ? tui.theme : '(default)';
      ctx.print(`theme: ${current}`);
      return;
    }
    tui.theme = name;
    await writeTuiSettings(tui);
    ctx.print(`theme: ${name}`);
  },
};

/* ------------------------------------------------------------------ */
/* /keybinds                                                           */
/* ------------------------------------------------------------------ */

const keybindsCommand: SlashCommand = {
  name: 'keybinds',
  description: 'Show or override keybindings',
  args: '[action=keys]',
  async run(args, ctx) {
    const trimmed = args.trim();
    const tui = await readTuiSettings();
    const binds = isPlainObject(tui.keybinds) ? { ...tui.keybinds } : {};

    if (trimmed === '') {
      const entries = Object.entries(binds);
      if (entries.length === 0) {
        ctx.print('keybinds: (defaults)');
        return;
      }
      for (const [action, keys] of entries) ctx.print(`${action}=${formatValue(keys)}`);
      return;
    }

    const eq = trimmed.indexOf('=');
    if (eq === -1) {
      ctx.print(`error: usage: /keybinds action=keys`);
      return;
    }
    const action = trimmed.slice(0, eq).trim();
    const rawKeys = trimmed.slice(eq + 1).trim();
    if (action === '') {
      ctx.print('error: missing action');
      return;
    }
    if (rawKeys === '') {
      delete binds[action];
      tui.keybinds = binds;
      await writeTuiSettings(tui);
      ctx.print(`unbound ${action}`);
      return;
    }
    const keys = rawKeys
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    binds[action] = keys.length === 1 ? keys[0]! : keys;
    tui.keybinds = binds;
    await writeTuiSettings(tui);
    ctx.print(`${action}=${formatValue(binds[action])}`);
  },
};

/* ------------------------------------------------------------------ */
/* /init                                                               */
/* ------------------------------------------------------------------ */

const AGENTS_TEMPLATE = `# AGENTS.md

Guidance for coding agents working in this repository.

## Overview

Describe what this project does and the main entry points.

## Commands

- Install: \`bun install\`
- Test: \`bun test\`
- Typecheck: \`bun run typecheck\`

## Conventions

- Keep changes focused and covered by tests.
- Prefer existing patterns over new abstractions.
`;

const initCommand: SlashCommand = {
  name: 'init',
  description: 'Create a starter AGENTS.md',
  args: '[--force]',
  async run(args, ctx) {
    const force = args.trim().split(/\s+/).includes('--force');
    const path = join(cwdOf(ctx), 'AGENTS.md');
    let exists = false;
    try {
      await readFile(path, 'utf8');
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (exists && !force) {
      ctx.print(`AGENTS.md already exists at ${path} (use /init --force to overwrite)`);
      return;
    }
    await writeFile(path, AGENTS_TEMPLATE, 'utf8');
    ctx.print(`wrote ${path}`);
  },
};

/* ------------------------------------------------------------------ */
/* /memory                                                             */
/* ------------------------------------------------------------------ */

function readMemory(settings: Record<string, unknown>): string[] {
  const mem = settings.memory;
  return Array.isArray(mem) ? mem.filter((m): m is string => typeof m === 'string') : [];
}

const memoryCommand: SlashCommand = {
  name: 'memory',
  description: 'Show or edit stored memory notes',
  args: '[add <text> | clear]',
  async run(args, ctx) {
    const trimmed = args.trim();
    const settings = await readSettings();
    const memory = readMemory(settings);

    if (trimmed === '') {
      if (memory.length === 0) {
        ctx.print('memory: (empty)');
        return;
      }
      memory.forEach((m, i) => ctx.print(`memory[${i}]: ${m}`));
      return;
    }

    if (trimmed === 'clear') {
      settings.memory = [];
      await writeSettings(settings);
      ctx.print('memory cleared');
      return;
    }

    if (trimmed.startsWith('add')) {
      const text = trimmed.slice(3).trim();
      if (text === '') {
        ctx.print('error: usage: /memory add <text>');
        return;
      }
      memory.push(text);
      settings.memory = memory;
      await writeSettings(settings);
      ctx.print(`memory[${memory.length - 1}]: ${text}`);
      return;
    }

    ctx.print(`error: unknown argument '${trimmed}'`);
  },
};

/* ------------------------------------------------------------------ */
/* /add-dir                                                            */
/* ------------------------------------------------------------------ */

function readDirs(settings: Record<string, unknown>): string[] {
  const dirs = settings.add_dirs;
  return Array.isArray(dirs) ? dirs.filter((d): d is string => typeof d === 'string') : [];
}

const addDirCommand: SlashCommand = {
  name: 'add-dir',
  description: 'Register an additional working directory',
  args: '[path]',
  async run(args, ctx) {
    const raw = args.trim();
    const settings = await readSettings();
    const dirs = readDirs(settings);

    if (raw === '') {
      if (dirs.length === 0) {
        ctx.print('add-dir: (none)');
        return;
      }
      for (const d of dirs) ctx.print(d);
      return;
    }

    const base = cwdOf(ctx);
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
    if (dirs.includes(abs)) {
      ctx.print(`already added: ${abs}`);
      return;
    }
    dirs.push(abs);
    settings.add_dirs = dirs;
    await writeSettings(settings);
    ctx.print(`added: ${abs}`);
  },
};

/* ------------------------------------------------------------------ */
/* /statusline                                                         */
/* ------------------------------------------------------------------ */

const statuslineCommand: SlashCommand = {
  name: 'statusline',
  description: 'Show or set the status-line template',
  args: '[text|off]',
  async run(args, ctx) {
    const raw = args.trim();
    const settings = await readSettings();
    if (raw === '') {
      const current = typeof settings.statusline === 'string' ? settings.statusline : '(default)';
      ctx.print(`statusline: ${current}`);
      return;
    }
    if (raw === 'off' || raw === 'none') {
      delete settings.statusline;
      await writeSettings(settings);
      ctx.print('statusline: (default)');
      return;
    }
    settings.statusline = raw;
    await writeSettings(settings);
    ctx.print(`statusline: ${raw}`);
  },
};

/* ------------------------------------------------------------------ */
/* /output-style                                                       */
/* ------------------------------------------------------------------ */

const OUTPUT_STYLES = ['default', 'concise', 'explanatory', 'learning'] as const;

const outputStyleCommand: SlashCommand = {
  name: 'output-style',
  description: 'Show or set the output style',
  args: '[name]',
  async run(args, ctx) {
    const raw = args.trim();
    const settings = await readSettings();
    if (raw === '') {
      const current = typeof settings.output_style === 'string' ? settings.output_style : 'default';
      ctx.print(`output-style: ${current}`);
      return;
    }
    if (!(OUTPUT_STYLES as readonly string[]).includes(raw)) {
      ctx.print(`error: unknown style '${raw}' (expected ${OUTPUT_STYLES.join(', ')})`);
      return;
    }
    settings.output_style = raw;
    await writeSettings(settings);
    ctx.print(`output-style: ${raw}`);
  },
};

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

/** Every command owned by this module, in display order. */
export const configCommands: SlashCommand[] = [
  configCommand,
  permissionsCommand,
  themeCommand,
  keybindsCommand,
  initCommand,
  memoryCommand,
  addDirCommand,
  statuslineCommand,
  outputStyleCommand,
];

/** Register this module's commands on a slash registry. */
export function registerConfigCommands(registry: SlashRegistryLike): void {
  for (const cmd of configCommands) registry.register(cmd);
}
