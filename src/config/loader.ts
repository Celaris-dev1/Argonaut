/**
 * config-loader — layered settings resolution.
 *
 * Argonaut reads configuration from five ordered layers. Later layers win for
 * scalar values; `permissions.rules` arrays are concatenated so that a project
 * can add rules without discarding the user's. The managed layer
 * (`/etc/argonaut/settings.json`) is applied last and therefore always wins.
 *
 * Layer order (lowest → highest precedence):
 *   1. user      `<config>/settings.json` (+ `settings.jsonc`)
 *   2. project   `<root>/settings.json` for every ancestor of cwd, root first
 *   3. local     `<root>/.argonaut/settings.local.jsonc` (project-local overrides)
 *   4. cli       `--settings <path|json>`
 *   5. managed   `/etc/argonaut/settings.json` (or `ARGO_MANAGED_CONFIG`)
 *
 * All files are parsed as JSONC: `//` and block comments plus trailing commas
 * are tolerated. Unknown keys are collected into `invalidKeys` rather than
 * aborting, so a typo in one key never bricks the CLI.
 */
import { readFileSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import { mergeHooks, parseFileCommands, parseHooks } from './extensions';
import type { FileCommands, HooksConfig } from './extensions';
import { DECLINED, loadTrust, splitSensitive } from './trust';
import type { TrustMap, Untrusted } from './trust';
// ---- Structural types mirroring src/config/schema.ts. Kept local so this
// ---- module compiles before/without its sibling (shared contract §schema).
type PermissionMode = 'ask' | 'accept-edits' | 'plan' | 'dont-ask' | 'yolo';
interface PermissionRule {
  action: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
}
interface ProviderConfig {
  type?: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  timeouts?: { headersMs?: number; chunkMs?: number };
  models?: Record<string, Record<string, unknown>>;
}
interface AgentConfig {
  description?: string;
  mode?: 'primary' | 'subagent' | 'all';
  model?: string;
  tools?: string[];
  disallowed_tools?: string[];
  permissions?: PermissionRule[];
  steps?: number;
  color?: string;
  hidden?: boolean;
  background?: boolean;
}
interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  timeoutMs?: number;
}
interface ArgoConfig {
  model?: string;
  small_model?: string;
  default_agent?: string;
  providers?: Record<string, ProviderConfig>;
  agents?: Record<string, AgentConfig>;
  permissions?: {
    rules?: PermissionRule[];
    managed_denies?: PermissionRule[];
    mode?: PermissionMode;
    external_directory?: 'ask' | 'deny' | 'allow';
  };
  mode?: PermissionMode;
  instructions?: string[];
  compaction?: { bufferPct?: number; keepTokens?: number; maxTokens?: number };
  snapshots?: { keepPerSession?: number; retentionDays?: number };
  tool_output?: { max_lines?: number; max_bytes?: number };
  shell?: { defaultTimeoutMs?: number; maxTimeoutMs?: number };
  mcp?: { servers?: Record<string, McpServerConfig> };
  hooks?: HooksConfig;
  /** Format files after the agent edits them. Off by default. */
  format?: FileCommands;
  /** Report language server errors after the agent edits files. Off by default. */
  lsp?: FileCommands;
  theme?: string;
  keybinds?: Record<string, string>;
  telemetry?: boolean;
  update?: { auto?: boolean };
  debug?: string;
  experimental?: Record<string, unknown>;
}

export interface LoadedConfig {
  config: ArgoConfig;
  layers: Array<{ path: string; managed: boolean }>;
  invalidKeys: Array<{ path: string; key: string; reason: string }>;
  /** Project settings that were ignored because the user has not approved them. */
  untrusted?: Untrusted[];
}

interface LoadConfigOptions {
  cwd: string;
  cliSettings?: string | object;
  env?: NodeJS.ProcessEnv;
  /**
   * Ignore the parts of project settings that run programs or loosen permissions until
   * the user has approved them. Every entry point that acts on the config sets this.
   */
  enforceTrust?: boolean;
}

/* ------------------------------------------------------------------ */
/* JSONC parsing                                                       */
/* ------------------------------------------------------------------ */

/**
 * Remove `//` line comments and `/* *\/` block comments from JSONC text while
 * respecting double-quoted string literals (so `"http://x"` survives).
 */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  let inString = false;

  while (i < n) {
    const ch = text[i]!;
    const next = i + 1 < n ? text[i + 1]! : '';

    if (inString) {
      out += ch;
      if (ch === '\\') {
        // Copy the escaped character verbatim.
        if (i + 1 < n) {
          out += text[i + 1]!;
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Drop trailing commas (a `,` followed only by whitespace and then `}` or `]`).
 * Runs on comment-free text and skips string literals so that a value such as
 * `"a,}b"` is never mangled.
 */
function stripTrailingCommas(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  let inString = false;

  while (i < n) {
    const ch = text[i]!;

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) {
        j += 1;
      }
      if (j < n && (text[j] === '}' || text[j] === ']')) {
        // Trailing comma: drop it.
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/** Strip comments and trailing commas from JSONC text. */
function stripJsonc(text: string): string {
  return stripTrailingCommas(stripComments(text));
}

/** Parse JSONC text, throwing `ArgoError(ConfigInvalid)` on syntax errors. */
function parseJsonc(text: string, source: string): unknown {
  // Tolerate a UTF-8 BOM (common on Windows-authored files).
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const cleaned = stripJsonc(body);
  if (cleaned.trim().length === 0) return {};
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new ArgoError(
      Codes.ConfigInvalid,
      `invalid JSONC in ${source}: ${(err as Error).message}`,
      err,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Secret expansion                                                    */
/* ------------------------------------------------------------------ */

/**
 * Expand `{env:NAME}` and `{file:path}` placeholders inside a string.
 *
 * - `{env:NAME}` resolves to `process.env.NAME` (empty string when unset).
 * - `{file:path}` reads the file, trimmed; relative paths resolve against cwd.
 *   Missing files expand to the empty string rather than throwing so that an
 *   optional secret file never breaks startup.
 *
 * Unknown placeholders are left untouched.
 */
export function expandSecrets(s: string): string {
  if (typeof s !== 'string' || s.indexOf('{') === -1) return s;
  return s.replace(/\{(env|file):([^}]+)\}/g, (match, kind: string, arg: string) => {
    if (kind === 'env') {
      const name = arg.trim();
      const value = process.env[name];
      return value === undefined ? '' : value;
    }
    // kind === 'file'
    const raw = arg.trim();
    const target = isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
    try {
      // Synchronous read keeps `expandSecrets` a pure string→string function.
      return readFileSync(target, 'utf8').trim();
    } catch {
      return '';
    }
  });
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const PERMISSION_MODES: ReadonlySet<string> = new Set([
  'ask',
  'accept-edits',
  'plan',
  'dont-ask',
  'yolo',
]);

const EXTERNAL_DIR_MODES: ReadonlySet<string> = new Set(['ask', 'deny', 'allow']);

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'model',
  'small_model',
  'default_agent',
  'providers',
  'agents',
  'permissions',
  'mode',
  'instructions',
  'compaction',
  'snapshots',
  'tool_output',
  'shell',
  'mcp',
  'hooks',
  'format',
  'lsp',
  'theme',
  'keybinds',
  'telemetry',
  'update',
  'debug',
  'experimental',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** Validate a single permission rule, returning a reason string when invalid. */
function ruleProblem(rule: unknown): string | null {
  if (!isPlainObject(rule)) return 'expected an object';
  if (typeof rule.action !== 'string' || rule.action.length === 0) return 'missing "action"';
  if (typeof rule.pattern !== 'string') return 'missing "pattern"';
  if (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny') {
    return 'effect must be allow|ask|deny';
  }
  return null;
}

function validateRules(
  value: unknown,
  key: string,
  source: string,
  invalid: LoadedConfig['invalidKeys'],
): PermissionRule[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    invalid.push({ path: source, key, reason: 'expected an array of rules' });
    return undefined;
  }
  const out: PermissionRule[] = [];
  value.forEach((rule, idx) => {
    const problem = ruleProblem(rule);
    if (problem) {
      invalid.push({ path: source, key: `${key}[${idx}]`, reason: problem });
      return;
    }
    const r = rule as Record<string, unknown>;
    out.push({
      action: r.action as string,
      pattern: r.pattern as string,
      effect: r.effect as PermissionRule['effect'],
    });
  });
  return out;
}

/**
 * Validate one raw layer object, returning a normalized partial config plus any
 * invalid keys. Unknown top-level keys are reported but ignored.
 */
function validateLayer(
  raw: unknown,
  source: string,
  invalid: LoadedConfig['invalidKeys'],
): ArgoConfig {
  if (!isPlainObject(raw)) {
    invalid.push({ path: source, key: '<root>', reason: 'expected a JSON object' });
    return {};
  }

  const cfg: ArgoConfig = {};

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      invalid.push({ path: source, key, reason: 'unknown key' });
    }
  }

  if (raw.model !== undefined) {
    if (typeof raw.model === 'string') cfg.model = raw.model;
    else invalid.push({ path: source, key: 'model', reason: 'expected a string' });
  }
  if (raw.small_model !== undefined) {
    if (typeof raw.small_model === 'string') cfg.small_model = raw.small_model;
    else invalid.push({ path: source, key: 'small_model', reason: 'expected a string' });
  }
  if (raw.default_agent !== undefined) {
    if (typeof raw.default_agent === 'string') cfg.default_agent = raw.default_agent;
    else invalid.push({ path: source, key: 'default_agent', reason: 'expected a string' });
  }

  if (raw.mode !== undefined) {
    if (typeof raw.mode === 'string' && PERMISSION_MODES.has(raw.mode)) {
      cfg.mode = raw.mode as PermissionMode;
    } else {
      invalid.push({ path: source, key: 'mode', reason: 'expected a permission mode' });
    }
  }

  if (raw.providers !== undefined) {
    if (isPlainObject(raw.providers)) {
      const providers: Record<string, ProviderConfig> = {};
      for (const [name, p] of Object.entries(raw.providers)) {
        if (!isPlainObject(p)) {
          invalid.push({ path: source, key: `providers.${name}`, reason: 'expected an object' });
          continue;
        }
        providers[name] = p as ProviderConfig;
      }
      cfg.providers = providers;
    } else {
      invalid.push({ path: source, key: 'providers', reason: 'expected an object' });
    }
  }

  if (raw.agents !== undefined) {
    if (isPlainObject(raw.agents)) {
      const agents: Record<string, AgentConfig> = {};
      for (const [name, a] of Object.entries(raw.agents)) {
        if (!isPlainObject(a)) {
          invalid.push({ path: source, key: `agents.${name}`, reason: 'expected an object' });
          continue;
        }
        agents[name] = a as AgentConfig;
      }
      cfg.agents = agents;
    } else {
      invalid.push({ path: source, key: 'agents', reason: 'expected an object' });
    }
  }

  if (raw.permissions !== undefined) {
    if (!isPlainObject(raw.permissions)) {
      invalid.push({ path: source, key: 'permissions', reason: 'expected an object' });
    } else {
      const p = raw.permissions;
      const permissions: NonNullable<ArgoConfig['permissions']> = {};
      const rules = validateRules(p.rules, 'permissions.rules', source, invalid);
      if (rules) permissions.rules = rules;
      const denies = validateRules(
        p.managed_denies,
        'permissions.managed_denies',
        source,
        invalid,
      );
      if (denies) permissions.managed_denies = denies;
      if (p.mode !== undefined) {
        if (typeof p.mode === 'string' && PERMISSION_MODES.has(p.mode)) {
          permissions.mode = p.mode as PermissionMode;
        } else {
          invalid.push({
            path: source,
            key: 'permissions.mode',
            reason: 'expected a permission mode',
          });
        }
      }
      if (p.external_directory !== undefined) {
        if (typeof p.external_directory === 'string' && EXTERNAL_DIR_MODES.has(p.external_directory)) {
          permissions.external_directory = p.external_directory as 'ask' | 'deny' | 'allow';
        } else {
          invalid.push({
            path: source,
            key: 'permissions.external_directory',
            reason: 'expected ask|deny|allow',
          });
        }
      }
      cfg.permissions = permissions;
    }
  }

  if (raw.instructions !== undefined) {
    if (isStringArray(raw.instructions)) cfg.instructions = raw.instructions;
    else invalid.push({ path: source, key: 'instructions', reason: 'expected a string array' });
  }

  if (raw.compaction !== undefined) {
    if (isPlainObject(raw.compaction)) {
      const c: NonNullable<ArgoConfig['compaction']> = {};
      if (typeof raw.compaction.bufferPct === 'number') c.bufferPct = raw.compaction.bufferPct;
      if (typeof raw.compaction.keepTokens === 'number') c.keepTokens = raw.compaction.keepTokens;
      if (typeof raw.compaction.maxTokens === 'number') c.maxTokens = raw.compaction.maxTokens;
      cfg.compaction = c;
    } else {
      invalid.push({ path: source, key: 'compaction', reason: 'expected an object' });
    }
  }

  if (raw.snapshots !== undefined) {
    if (isPlainObject(raw.snapshots)) {
      const s: NonNullable<ArgoConfig['snapshots']> = {};
      if (typeof raw.snapshots.keepPerSession === 'number') {
        s.keepPerSession = raw.snapshots.keepPerSession;
      }
      if (typeof raw.snapshots.retentionDays === 'number') {
        s.retentionDays = raw.snapshots.retentionDays;
      }
      cfg.snapshots = s;
    } else {
      invalid.push({ path: source, key: 'snapshots', reason: 'expected an object' });
    }
  }

  if (raw.tool_output !== undefined) {
    if (isPlainObject(raw.tool_output)) {
      const t: NonNullable<ArgoConfig['tool_output']> = {};
      if (typeof raw.tool_output.max_lines === 'number') t.max_lines = raw.tool_output.max_lines;
      if (typeof raw.tool_output.max_bytes === 'number') t.max_bytes = raw.tool_output.max_bytes;
      cfg.tool_output = t;
    } else {
      invalid.push({ path: source, key: 'tool_output', reason: 'expected an object' });
    }
  }

  if (raw.shell !== undefined) {
    if (isPlainObject(raw.shell)) {
      const s: NonNullable<ArgoConfig['shell']> = {};
      if (typeof raw.shell.defaultTimeoutMs === 'number') {
        s.defaultTimeoutMs = raw.shell.defaultTimeoutMs;
      }
      if (typeof raw.shell.maxTimeoutMs === 'number') s.maxTimeoutMs = raw.shell.maxTimeoutMs;
      cfg.shell = s;
    } else {
      invalid.push({ path: source, key: 'shell', reason: 'expected an object' });
    }
  }

  if (raw.mcp !== undefined) {
    if (isPlainObject(raw.mcp)) {
      const servers: Record<string, McpServerConfig> = {};
      const rawServers = raw.mcp.servers;
      if (rawServers !== undefined) {
        if (isPlainObject(rawServers)) {
          for (const [name, s] of Object.entries(rawServers)) {
            if (!isPlainObject(s)) {
              invalid.push({ path: source, key: `mcp.servers.${name}`, reason: 'expected an object' });
              continue;
            }
            servers[name] = s as McpServerConfig;
          }
        } else {
          invalid.push({ path: source, key: 'mcp.servers', reason: 'expected an object' });
        }
      }
      cfg.mcp = { servers };
    } else {
      invalid.push({ path: source, key: 'mcp', reason: 'expected an object' });
    }
  }

  const report = (key: string, reason: string): void => {
    invalid.push({ path: source, key, reason });
  };
  if (raw.hooks !== undefined) cfg.hooks = parseHooks(raw.hooks, report);
  for (const key of ['format', 'lsp'] as const) {
    if (raw[key] === undefined) continue;
    const parsed = parseFileCommands(raw[key], key, report);
    if (parsed !== undefined) cfg[key] = parsed;
  }

  if (raw.theme !== undefined) {
    if (typeof raw.theme === 'string') cfg.theme = raw.theme;
    else invalid.push({ path: source, key: 'theme', reason: 'expected a string' });
  }

  if (raw.keybinds !== undefined) {
    if (isPlainObject(raw.keybinds)) {
      const kb: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.keybinds)) {
        if (typeof v === 'string') kb[k] = v;
        else invalid.push({ path: source, key: `keybinds.${k}`, reason: 'expected a string' });
      }
      cfg.keybinds = kb;
    } else {
      invalid.push({ path: source, key: 'keybinds', reason: 'expected an object' });
    }
  }

  if (raw.telemetry !== undefined) {
    if (typeof raw.telemetry === 'boolean') cfg.telemetry = raw.telemetry;
    else invalid.push({ path: source, key: 'telemetry', reason: 'expected a boolean' });
  }

  if (raw.update !== undefined) {
    if (isPlainObject(raw.update)) {
      const u: NonNullable<ArgoConfig['update']> = {};
      if (typeof raw.update.auto === 'boolean') u.auto = raw.update.auto;
      cfg.update = u;
    } else {
      invalid.push({ path: source, key: 'update', reason: 'expected an object' });
    }
  }

  if (raw.debug !== undefined) {
    if (typeof raw.debug === 'string') cfg.debug = raw.debug;
    else invalid.push({ path: source, key: 'debug', reason: 'expected a string' });
  }

  if (raw.experimental !== undefined) {
    if (isPlainObject(raw.experimental)) cfg.experimental = raw.experimental;
    else invalid.push({ path: source, key: 'experimental', reason: 'expected an object' });
  }

  return cfg;
}

/* ------------------------------------------------------------------ */
/* Merging                                                             */
/* ------------------------------------------------------------------ */

/** Deep-merge two plain objects; arrays are replaced (except where handled). */
function mergeObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = mergeObjects(existing, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Merge a validated layer into the accumulator.
 *
 * - `permissions.rules` and `permissions.managed_denies` concatenate.
 * - `instructions` concatenates (order matters for prompt assembly).
 * - everything else deep-merges with the overlay winning.
 */
function mergeLayer(acc: ArgoConfig, layer: ArgoConfig): ArgoConfig {
  const merged = mergeObjects(
    acc as Record<string, unknown>,
    layer as Record<string, unknown>,
  ) as ArgoConfig;

  const accRules = acc.permissions?.rules;
  const layerRules = layer.permissions?.rules;
  if (accRules || layerRules) {
    merged.permissions = {
      ...(merged.permissions ?? {}),
      rules: [...(accRules ?? []), ...(layerRules ?? [])],
    };
  }

  const accDenies = acc.permissions?.managed_denies;
  const layerDenies = layer.permissions?.managed_denies;
  if (accDenies || layerDenies) {
    merged.permissions = {
      ...(merged.permissions ?? {}),
      managed_denies: [...(accDenies ?? []), ...(layerDenies ?? [])],
    };
  }

  const hooks = mergeHooks(acc.hooks, layer.hooks);
  if (hooks) merged.hooks = hooks;

  if (acc.instructions || layer.instructions) {
    merged.instructions = [...(acc.instructions ?? []), ...(layer.instructions ?? [])];
  }

  return merged;
}

/* ------------------------------------------------------------------ */
/* Layer discovery                                                     */
/* ------------------------------------------------------------------ */

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

/** Read and parse a settings file; returns `undefined` when absent. */
async function readSettingsFile(path: string): Promise<unknown | undefined> {
  if (!(await fileExists(path))) return undefined;
  const text = await readFile(path, 'utf8');
  return parseJsonc(text, path);
}

/** Walk from the filesystem root down to `cwd`, returning ancestor dirs. */
function ancestors(cwd: string): string[] {
  const chain: string[] = [];
  let current = resolve(cwd);
  const root = parse(current).root;
  // Guard against pathological loops.
  for (let i = 0; i < 256; i += 1) {
    chain.push(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain.reverse(); // root → cwd
}

export function configHome(env: NodeJS.ProcessEnv): string {
  const explicit = env.ARGO_CONFIG_HOME?.trim();
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, 'argonaut');
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.config', 'argonaut');
}

function managedConfigPath(env: NodeJS.ProcessEnv): string {
  const explicit = env.ARGO_MANAGED_CONFIG?.trim();
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit);
  return '/etc/argonaut/settings.json';
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Resolve the effective configuration for `cwd`.
 *
 * Never throws for a missing file; only malformed JSONC or a non-object
 * `--settings` payload raise `ArgoError(ConfigInvalid)`.
 */
export async function loadConfig(opts: LoadConfigOptions): Promise<LoadedConfig> {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd);
  const layers: LoadedConfig['layers'] = [];
  const invalidKeys: LoadedConfig['invalidKeys'] = [];
  let config: ArgoConfig = {};

  const apply = (raw: unknown, path: string, managed: boolean): void => {
    const validated = validateLayer(raw, path, invalidKeys);
    config = mergeLayer(config, validated);
    layers.push({ path, managed });
  };

  /* 1. user layer ------------------------------------------------- */
  const userDir = configHome(env);
  for (const name of ['settings.json', 'settings.jsonc']) {
    const p = join(userDir, name);
    const raw = await readSettingsFile(p);
    if (raw !== undefined) apply(raw, p, false);
  }

  const trust: TrustMap = opts.enforceTrust === true ? await loadTrust(userDir) : {};
  const untrusted: Untrusted[] = [];
  const home = resolve(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
  // The current folder is reported without symlinks, so the home directory can go by two names.
  const homes = [home, await realpath(home).catch(() => home)];
  /** Apply a file that came with the project, without its unapproved sensitive parts. */
  const applyProject = (raw: unknown, path: string): void => {
    // Files directly in the home directory are the user's own.
    const own = homes.some((home) => [home, join(home, '.argonaut')].includes(dirname(path)));
    if (opts.enforceTrust !== true || own) return apply(raw, path, false);
    const { safe, items, hash } = splitSensitive(raw);
    if (hash === '' || trust[path] === hash) return apply(raw, path, false);
    untrusted.push(trust[path] === DECLINED + hash ? { path, items, hash, declined: true } : { path, items, hash });
    apply(safe, path, false);
  };

  /* 2. project layer (root → cwd) --------------------------------- */
  for (const dir of ancestors(cwd)) {
    const p = join(dir, 'settings.json');
    const raw = await readSettingsFile(p);
    if (raw !== undefined) applyProject(raw, p);
    // The file other agents share for MCP servers.
    const mcpFile = join(dir, '.mcp.json');
    const mcp = await readSettingsFile(mcpFile);
    if (isPlainObject(mcp) && isPlainObject(mcp.mcpServers)) applyProject({ mcp: { servers: mcp.mcpServers } }, mcpFile);
  }

  /* 3. project-local overrides ------------------------------------ */
  for (const dir of ancestors(cwd)) {
    const p = join(dir, '.argonaut', 'settings.json');
    const raw2 = await readSettingsFile(p);
    if (raw2 !== undefined) applyProject(raw2, p);
    const pLocal = join(dir, '.argonaut', 'settings.local.jsonc');
    const raw = await readSettingsFile(pLocal);
    if (raw !== undefined) applyProject(raw, pLocal);
  }

  /* 4. --settings -------------------------------------------------- */
  if (opts.cliSettings !== undefined) {
    if (typeof opts.cliSettings === 'string') {
      const trimmed = opts.cliSettings.trim();
      // Inline JSONC may begin with a comment, so look past leading trivia
      // before deciding whether this is a payload or a filesystem path.
      const head = stripComments(trimmed).trimStart();
      if (head.startsWith('{') || head.startsWith('[')) {
        apply(parseJsonc(trimmed, '--settings'), '--settings', false);
      } else {
        const p = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
        const raw = await readSettingsFile(p);
        if (raw === undefined) {
          throw new ArgoError(Codes.ConfigInvalid, `--settings file not found: ${p}`);
        }
        apply(raw, p, false);
      }
    } else if (isPlainObject(opts.cliSettings)) {
      apply(opts.cliSettings, '--settings', false);
    } else {
      throw new ArgoError(Codes.ConfigInvalid, '--settings must be a path or an object');
    }
  }

  /* 5. managed layer (always wins) --------------------------------- */
  const managedPath = managedConfigPath(env);
  const managedRaw = await readSettingsFile(managedPath);
  if (managedRaw !== undefined) apply(managedRaw, managedPath, true);

  return untrusted.length > 0 ? { config, layers, invalidKeys, untrusted } : { config, layers, invalidKeys };
}
