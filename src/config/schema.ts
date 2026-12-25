/**
 * config-schema — the shape of Argonaut's settings files plus a hand-rolled
 * validator (zero dependencies, per the wave-1 conventions).
 *
 * Design notes
 * ------------
 * - `validateConfig` is *collecting*: it never stops at the first problem. Every
 *   invalid key is reported with a dotted path (`providers.openai.timeouts.chunkMs`)
 *   so `argonaut doctor` can print the whole picture at once (§15).
 * - Unknown keys are rejected rather than silently ignored: a typo in a settings
 *   file is almost always a bug, and the loader surfaces them via `invalidKeys`.
 * - Validation is *normalising*: the returned object is a fresh, plain-data copy
 *   containing only recognised keys. Callers may therefore trust the result
 *   without re-checking types, and the loader can merge layers safely.
 * - Errors are thrown as a single `ArgoError` with `code === Codes.ConfigInvalid`
 *   and `cause` holding the structured issue list, so both humans (message) and
 *   machines (cause) can consume it.
 */
import { parseFileCommands, parseHooks } from './extensions.ts';
import type { FileCommands, HooksConfig } from './extensions.ts';
import { ArgoError, Codes } from '../core/errors';
import type { EffortLevel, ModelInfo, PermissionMode } from '../core/types';

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** A single permission rule (§3). `pattern` uses gitignore-ish syntax for paths. */
export interface PermissionRule {
  action: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
}

export interface ProviderTimeouts {
  headersMs?: number;
  chunkMs?: number;
}

export interface ProviderConfig {
  type?: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  timeouts?: ProviderTimeouts;
  models?: Record<string, Partial<ModelInfo>>;
}

export interface AgentConfig {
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

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  timeoutMs?: number;
}

export interface PermissionsConfig {
  rules?: PermissionRule[];
  managed_denies?: PermissionRule[];
  mode?: PermissionMode;
  external_directory?: 'ask' | 'deny' | 'allow';
}

export interface CompactionConfig {
  bufferPct?: number;
  keepTokens?: number;
  /** Compact once the live transcript passes this many tokens, whatever the model's window. */
  maxTokens?: number;
}

export interface SnapshotsConfig {
  keepPerSession?: number;
  retentionDays?: number;
}

export interface ToolOutputConfig {
  max_lines?: number;
  max_bytes?: number;
}

export interface ShellConfig {
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
}

export interface McpConfig {
  servers?: Record<string, McpServerConfig>;
}

export interface UpdateConfig {
  auto?: boolean;
}

export interface ArgoConfig {
  model?: string;
  small_model?: string;
  default_agent?: string;
  providers?: Record<string, ProviderConfig>;
  agents?: Record<string, AgentConfig>;
  permissions?: PermissionsConfig;
  mode?: PermissionMode;
  instructions?: Array<string>;
  compaction?: CompactionConfig;
  snapshots?: SnapshotsConfig;
  tool_output?: ToolOutputConfig;
  shell?: ShellConfig;
  mcp?: McpConfig;
  hooks?: HooksConfig;
  format?: FileCommands;
  lsp?: FileCommands;
  theme?: string;
  keybinds?: Record<string, string>;
  telemetry?: boolean;
  update?: UpdateConfig;
  debug?: string;
  experimental?: Record<string, unknown>;
}

/**
 * A fully merged configuration plus provenance.
 *
 * Declared here (as well as in `config/loader.ts`) so that modules which only
 * need the *shape* of a loaded config — the context builder, the permission
 * engine, tools — can import it without pulling in the loader's filesystem
 * machinery. The two declarations are structurally identical.
 */
export interface LoadedConfig {
  config: ArgoConfig;
  layers: Array<{ path: string; managed: boolean }>;
  invalidKeys: Array<{ path: string; key: string; reason: string }>;
}

/** One rejected key, as surfaced by the loader / doctor. */
export interface ConfigIssue {
  /** Dotted path to the offending value, e.g. `providers.openai.timeouts`. */
  path: string;
  /** The key itself (last segment of `path`). */
  key: string;
  /** Human-readable reason. */
  reason: string;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'accept-edits',
  'plan',
  'dont-ask',
  'yolo',
];

const EXTERNAL_DIR_EFFECTS = ['ask', 'deny', 'allow'] as const;
const RULE_EFFECTS = ['allow', 'ask', 'deny'] as const;
const AGENT_MODES = ['primary', 'subagent', 'all'] as const;
const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];

/** Top-level keys accepted in a settings file. */
const TOP_LEVEL_KEYS = new Set([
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

const PROVIDER_KEYS = new Set([
  'type',
  'baseURL',
  'apiKey',
  'headers',
  'body',
  'timeouts',
  'models',
]);

const PROVIDER_TIMEOUT_KEYS = new Set(['headersMs', 'chunkMs']);

const AGENT_KEYS = new Set([
  'description',
  'mode',
  'model',
  'tools',
  'disallowed_tools',
  'permissions',
  'steps',
  'color',
  'hidden',
  'background',
]);

const PERMISSIONS_KEYS = new Set(['rules', 'managed_denies', 'mode', 'external_directory']);
const COMPACTION_KEYS = new Set(['bufferPct', 'keepTokens', 'maxTokens']);
const SNAPSHOTS_KEYS = new Set(['keepPerSession', 'retentionDays']);
const TOOL_OUTPUT_KEYS = new Set(['max_lines', 'max_bytes']);
const SHELL_KEYS = new Set(['defaultTimeoutMs', 'maxTimeoutMs']);
const MCP_KEYS = new Set(['servers']);
const MCP_SERVER_KEYS = new Set(['command', 'args', 'env', 'url', 'headers', 'enabled', 'timeoutMs']);
const UPDATE_KEYS = new Set(['auto']);
const RULE_KEYS = new Set(['action', 'pattern', 'effect']);

/** Keys of `Partial<ModelInfo>` accepted inside `providers.*.models.*`. */
const MODEL_INFO_KEYS = new Set([
  'id',
  'provider',
  'context',
  'maxOutput',
  'inputCost',
  'outputCost',
  'capabilities',
  'variants',
]);

const MODEL_CAPABILITY_KEYS = new Set(['tools', 'vision', 'reasoning', 'attachments']);

/* ------------------------------------------------------------------ */
/* Validator core                                                      */
/* ------------------------------------------------------------------ */

/**
 * Accumulates issues while walking a raw config tree. Each helper returns the
 * normalised value (or `undefined` when the value was absent/invalid) so the
 * caller can build a clean output object in a single pass.
 */
class Validator {
  readonly issues: ConfigIssue[] = [];

  /** Record an issue at `path`. */
  fail(path: string, reason: string): void {
    const key = path.split('.').pop() ?? path;
    this.issues.push({ path, key, reason });
  }

  /** True when `value` is a plain object (not null, not an array). */
  static isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  /**
   * Reject keys that are not in `allowed`. Returns the object narrowed to a
   * record so callers can keep walking it.
   */
  object(
    value: unknown,
    path: string,
    allowed: Set<string>,
  ): Record<string, unknown> | undefined {
    if (!Validator.isPlainObject(value)) {
      this.fail(path, 'must be an object');
      return undefined;
    }
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        this.fail(`${path}.${key}`, 'unknown key');
      }
    }
    return value;
  }

  /** Optional string. Empty strings are treated as absent. */
  str(value: unknown, path: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      this.fail(path, 'must be a string');
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : value;
  }

  /** Optional boolean. */
  bool(value: unknown, path: string): boolean | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') {
      this.fail(path, 'must be a boolean');
      return undefined;
    }
    return value;
  }

  /** Optional finite number, optionally constrained to `[min, max]`. */
  num(
    value: unknown,
    path: string,
    opts: { min?: number; max?: number; integer?: boolean } = {},
  ): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.fail(path, 'must be a finite number');
      return undefined;
    }
    if (opts.integer && !Number.isInteger(value)) {
      this.fail(path, 'must be an integer');
      return undefined;
    }
    if (opts.min !== undefined && value < opts.min) {
      this.fail(path, `must be >= ${opts.min}`);
      return undefined;
    }
    if (opts.max !== undefined && value > opts.max) {
      this.fail(path, `must be <= ${opts.max}`);
      return undefined;
    }
    return value;
  }

  /** Optional enum member. */
  oneOf<T extends string>(
    value: unknown,
    path: string,
    allowed: readonly T[],
  ): T | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      this.fail(path, `must be one of ${allowed.join(' | ')}`);
      return undefined;
    }
    if (!(allowed as readonly string[]).includes(value)) {
      this.fail(path, `must be one of ${allowed.join(' | ')}`);
      return undefined;
    }
    return value as T;
  }

  /** Optional array of strings. */
  strArray(value: unknown, path: string): string[] | undefined {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) {
      this.fail(path, 'must be an array of strings');
      return undefined;
    }
    const out: string[] = [];
    let ok = true;
    value.forEach((entry, i) => {
      if (typeof entry !== 'string') {
        this.fail(`${path}[${i}]`, 'must be a string');
        ok = false;
        return;
      }
      out.push(entry);
    });
    return ok ? out : undefined;
  }

  /** Optional `Record<string, string>`. */
  strRecord(value: unknown, path: string): Record<string, string> | undefined {
    if (value === undefined || value === null) return undefined;
    if (!Validator.isPlainObject(value)) {
      this.fail(path, 'must be an object of strings');
      return undefined;
    }
    const out: Record<string, string> = {};
    let ok = true;
    for (const [k, v] of Object.entries(value)) {
      if (typeof v !== 'string') {
        this.fail(`${path}.${k}`, 'must be a string');
        ok = false;
        continue;
      }
      out[k] = v;
    }
    return ok ? out : undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Section validators                                                  */
/* ------------------------------------------------------------------ */

function validatePermissionRule(
  v: Validator,
  raw: unknown,
  path: string,
): PermissionRule | undefined {
  const obj = v.object(raw, path, RULE_KEYS);
  if (!obj) return undefined;

  let ok = true;
  const action = v.str(obj.action, `${path}.action`);
  if (action === undefined) {
    if (obj.action === undefined) v.fail(`${path}.action`, 'is required');
    ok = false;
  }
  const pattern = v.str(obj.pattern, `${path}.pattern`);
  if (pattern === undefined) {
    if (obj.pattern === undefined) v.fail(`${path}.pattern`, 'is required');
    ok = false;
  }
  const effect = v.oneOf(obj.effect, `${path}.effect`, RULE_EFFECTS);
  if (effect === undefined) {
    if (obj.effect === undefined) v.fail(`${path}.effect`, 'is required');
    ok = false;
  }

  if (!ok || action === undefined || pattern === undefined || effect === undefined) {
    return undefined;
  }
  return { action, pattern, effect };
}

function validateRuleList(
  v: Validator,
  raw: unknown,
  path: string,
): PermissionRule[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    v.fail(path, 'must be an array of permission rules');
    return undefined;
  }
  const out: PermissionRule[] = [];
  let ok = true;
  raw.forEach((entry, i) => {
    const rule = validatePermissionRule(v, entry, `${path}[${i}]`);
    if (rule) out.push(rule);
    else ok = false;
  });
  return ok ? out : undefined;
}

function validatePermissions(
  v: Validator,
  raw: unknown,
  path: string,
): PermissionsConfig | undefined {
  const obj = v.object(raw, path, PERMISSIONS_KEYS);
  if (!obj) return undefined;

  const out: PermissionsConfig = {};
  const rules = validateRuleList(v, obj.rules, `${path}.rules`);
  if (rules !== undefined) out.rules = rules;

  const managed = validateRuleList(v, obj.managed_denies, `${path}.managed_denies`);
  if (managed !== undefined) out.managed_denies = managed;

  const mode = v.oneOf(obj.mode, `${path}.mode`, PERMISSION_MODES);
  if (mode !== undefined) out.mode = mode;

  const external = v.oneOf(
    obj.external_directory,
    `${path}.external_directory`,
    EXTERNAL_DIR_EFFECTS,
  );
  if (external !== undefined) out.external_directory = external;

  return out;
}

function validateProviderTimeouts(
  v: Validator,
  raw: unknown,
  path: string,
): ProviderTimeouts | undefined {
  const obj = v.object(raw, path, PROVIDER_TIMEOUT_KEYS);
  if (!obj) return undefined;
  const out: ProviderTimeouts = {};
  const headersMs = v.num(obj.headersMs, `${path}.headersMs`, { min: 1 });
  if (headersMs !== undefined) out.headersMs = headersMs;
  const chunkMs = v.num(obj.chunkMs, `${path}.chunkMs`, { min: 1 });
  if (chunkMs !== undefined) out.chunkMs = chunkMs;
  return out;
}

function validateModelInfo(
  v: Validator,
  raw: unknown,
  path: string,
): Partial<ModelInfo> | undefined {
  const obj = v.object(raw, path, MODEL_INFO_KEYS);
  if (!obj) return undefined;

  const out: Partial<ModelInfo> = {};
  const id = v.str(obj.id, `${path}.id`);
  if (id !== undefined) out.id = id;
  const provider = v.str(obj.provider, `${path}.provider`);
  if (provider !== undefined) out.provider = provider;

  const context = v.num(obj.context, `${path}.context`, { min: 1, integer: true });
  if (context !== undefined) out.context = context;
  const maxOutput = v.num(obj.maxOutput, `${path}.maxOutput`, { min: 1, integer: true });
  if (maxOutput !== undefined) out.maxOutput = maxOutput;
  const inputCost = v.num(obj.inputCost, `${path}.inputCost`, { min: 0 });
  if (inputCost !== undefined) out.inputCost = inputCost;
  const outputCost = v.num(obj.outputCost, `${path}.outputCost`, { min: 0 });
  if (outputCost !== undefined) out.outputCost = outputCost;

  if (obj.capabilities !== undefined) {
    const capsPath = `${path}.capabilities`;
    const caps = v.object(obj.capabilities, capsPath, MODEL_CAPABILITY_KEYS);
    if (caps) {
      const capabilities: ModelInfo['capabilities'] = {
        tools: false,
        vision: false,
        reasoning: false,
        attachments: false,
      };
      let ok = true;
      for (const key of MODEL_CAPABILITY_KEYS) {
        if (caps[key] === undefined) continue;
        const flag = v.bool(caps[key], `${capsPath}.${key}`);
        if (flag === undefined) {
          ok = false;
          continue;
        }
        capabilities[key as keyof ModelInfo['capabilities']] = flag;
      }
      if (ok) out.capabilities = capabilities;
    }
  }

  if (obj.variants !== undefined) {
    const variantsPath = `${path}.variants`;
    if (!Validator.isPlainObject(obj.variants)) {
      v.fail(variantsPath, 'must be an object of variant bodies');
    } else {
      const variants: Record<string, Record<string, unknown>> = {};
      let ok = true;
      for (const [name, body] of Object.entries(obj.variants)) {
        if (!Validator.isPlainObject(body)) {
          v.fail(`${variantsPath}.${name}`, 'must be an object');
          ok = false;
          continue;
        }
        variants[name] = { ...body };
      }
      if (ok) out.variants = variants;
    }
  }

  return out;
}

function validateProvider(
  v: Validator,
  raw: unknown,
  path: string,
): ProviderConfig | undefined {
  const obj = v.object(raw, path, PROVIDER_KEYS);
  if (!obj) return undefined;

  const out: ProviderConfig = {};
  const type = v.str(obj.type, `${path}.type`);
  if (type !== undefined) out.type = type;
  const baseURL = v.str(obj.baseURL, `${path}.baseURL`);
  if (baseURL !== undefined) out.baseURL = baseURL;
  const apiKey = v.str(obj.apiKey, `${path}.apiKey`);
  if (apiKey !== undefined) out.apiKey = apiKey;

  const headers = v.strRecord(obj.headers, `${path}.headers`);
  if (headers !== undefined) out.headers = headers;

  if (obj.body !== undefined) {
    if (!Validator.isPlainObject(obj.body)) {
      v.fail(`${path}.body`, 'must be an object');
    } else {
      out.body = { ...obj.body };
    }
  }

  const timeouts = validateProviderTimeouts(v, obj.timeouts, `${path}.timeouts`);
  if (timeouts !== undefined) out.timeouts = timeouts;

  if (obj.models !== undefined) {
    const modelsPath = `${path}.models`;
    if (!Validator.isPlainObject(obj.models)) {
      v.fail(modelsPath, 'must be an object of model overrides');
    } else {
      const models: Record<string, Partial<ModelInfo>> = {};
      let ok = true;
      for (const [name, entry] of Object.entries(obj.models)) {
        const parsed = validateModelInfo(v, entry, `${modelsPath}.${name}`);
        if (parsed) models[name] = parsed;
        else ok = false;
      }
      if (ok) out.models = models;
    }
  }

  return out;
}

function validateAgent(v: Validator, raw: unknown, path: string): AgentConfig | undefined {
  const obj = v.object(raw, path, AGENT_KEYS);
  if (!obj) return undefined;

  const out: AgentConfig = {};
  const description = v.str(obj.description, `${path}.description`);
  if (description !== undefined) out.description = description;

  const mode = v.oneOf(obj.mode, `${path}.mode`, AGENT_MODES);
  if (mode !== undefined) out.mode = mode;

  const model = v.str(obj.model, `${path}.model`);
  if (model !== undefined) out.model = model;

  const tools = v.strArray(obj.tools, `${path}.tools`);
  if (tools !== undefined) out.tools = tools;

  const disallowed = v.strArray(obj.disallowed_tools, `${path}.disallowed_tools`);
  if (disallowed !== undefined) out.disallowed_tools = disallowed;

  const permissions = validateRuleList(v, obj.permissions, `${path}.permissions`);
  if (permissions !== undefined) out.permissions = permissions;

  const steps = v.num(obj.steps, `${path}.steps`, { min: 1, integer: true });
  if (steps !== undefined) out.steps = steps;

  const color = v.str(obj.color, `${path}.color`);
  if (color !== undefined) out.color = color;

  const hidden = v.bool(obj.hidden, `${path}.hidden`);
  if (hidden !== undefined) out.hidden = hidden;

  const background = v.bool(obj.background, `${path}.background`);
  if (background !== undefined) out.background = background;

  return out;
}

function validateMcpServer(
  v: Validator,
  raw: unknown,
  path: string,
): McpServerConfig | undefined {
  const obj = v.object(raw, path, MCP_SERVER_KEYS);
  if (!obj) return undefined;

  const out: McpServerConfig = {};
  const command = v.str(obj.command, `${path}.command`);
  if (command !== undefined) out.command = command;

  const args = v.strArray(obj.args, `${path}.args`);
  if (args !== undefined) out.args = args;

  const env = v.strRecord(obj.env, `${path}.env`);
  if (env !== undefined) out.env = env;

  const url = v.str(obj.url, `${path}.url`);
  if (url !== undefined) {
    // Wave 1 only validates; nothing connects. Still, a malformed URL is a
    // config bug worth reporting early.
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        v.fail(`${path}.url`, `protocol "${parsed.protocol}" is not http(s)`);
      } else {
        out.url = url;
      }
    } catch {
      v.fail(`${path}.url`, 'must be a valid URL');
    }
  }

  const headers = v.strRecord(obj.headers, `${path}.headers`);
  if (headers !== undefined) out.headers = headers;

  const enabled = v.bool(obj.enabled, `${path}.enabled`);
  if (enabled !== undefined) out.enabled = enabled;

  const timeoutMs = v.num(obj.timeoutMs, `${path}.timeoutMs`, { min: 1 });
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;

  // A server must be reachable one way or another.
  if (out.command === undefined && out.url === undefined) {
    v.fail(path, 'must define "command" (stdio) or "url" (http)');
  }

  return out;
}

function validateNamedMap<T>(
  v: Validator,
  raw: unknown,
  path: string,
  each: (v: Validator, entry: unknown, path: string) => T | undefined,
): Record<string, T> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Validator.isPlainObject(raw)) {
    v.fail(path, 'must be an object');
    return undefined;
  }
  const out: Record<string, T> = {};
  let ok = true;
  for (const [name, entry] of Object.entries(raw)) {
    if (name.trim().length === 0) {
      v.fail(`${path}.${name}`, 'name must not be empty');
      ok = false;
      continue;
    }
    const parsed = each(v, entry, `${path}.${name}`);
    if (parsed === undefined) ok = false;
    else out[name] = parsed;
  }
  return ok ? out : undefined;
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

/**
 * Validate a raw settings object.
 *
 * @throws ArgoError `Codes.ConfigInvalid` when any key is invalid. The message
 *   lists every problem; `cause` is the structured `ConfigIssue[]`.
 */
export function validateConfig(raw: unknown): ArgoConfig {
  const v = new Validator();

  if (raw === undefined || raw === null) {
    // An empty settings file is perfectly valid.
    return {};
  }

  const root = v.object(raw, '', TOP_LEVEL_KEYS);
  if (!root) {
    throw invalid(v.issues);
  }

  const out: ArgoConfig = {};

  const model = v.str(root.model, 'model');
  if (model !== undefined) out.model = model;
  const smallModel = v.str(root.small_model, 'small_model');
  if (smallModel !== undefined) out.small_model = smallModel;
  const defaultAgent = v.str(root.default_agent, 'default_agent');
  if (defaultAgent !== undefined) out.default_agent = defaultAgent;

  const providers = validateNamedMap(v, root.providers, 'providers', validateProvider);
  if (providers !== undefined) out.providers = providers;

  const agents = validateNamedMap(v, root.agents, 'agents', validateAgent);
  if (agents !== undefined) out.agents = agents;

  const permissions =
    root.permissions === undefined || root.permissions === null
      ? undefined
      : validatePermissions(v, root.permissions, 'permissions');
  if (permissions !== undefined) out.permissions = permissions;

  const mode = v.oneOf(root.mode, 'mode', PERMISSION_MODES);
  if (mode !== undefined) out.mode = mode;

  const instructions = v.strArray(root.instructions, 'instructions');
  if (instructions !== undefined) out.instructions = instructions;

  if (root.compaction !== undefined) {
    const obj = v.object(root.compaction, 'compaction', COMPACTION_KEYS);
    if (obj) {
      const compaction: CompactionConfig = {};
      const bufferPct = v.num(obj.bufferPct, 'compaction.bufferPct', { min: 0, max: 100 });
      if (bufferPct !== undefined) compaction.bufferPct = bufferPct;
      const keepTokens = v.num(obj.keepTokens, 'compaction.keepTokens', {
        min: 0,
        integer: true,
      });
      if (keepTokens !== undefined) compaction.keepTokens = keepTokens;
      const maxTokens = v.num(obj.maxTokens, 'compaction.maxTokens', { min: 1, integer: true });
      if (maxTokens !== undefined) compaction.maxTokens = maxTokens;
      out.compaction = compaction;
    }
  }

  if (root.snapshots !== undefined) {
    const obj = v.object(root.snapshots, 'snapshots', SNAPSHOTS_KEYS);
    if (obj) {
      const snapshots: SnapshotsConfig = {};
      const keepPerSession = v.num(obj.keepPerSession, 'snapshots.keepPerSession', {
        min: 0,
        integer: true,
      });
      if (keepPerSession !== undefined) snapshots.keepPerSession = keepPerSession;
      const retentionDays = v.num(obj.retentionDays, 'snapshots.retentionDays', { min: 0 });
      if (retentionDays !== undefined) snapshots.retentionDays = retentionDays;
      out.snapshots = snapshots;
    }
  }

  if (root.tool_output !== undefined) {
    const obj = v.object(root.tool_output, 'tool_output', TOOL_OUTPUT_KEYS);
    if (obj) {
      const toolOutput: ToolOutputConfig = {};
      const maxLines = v.num(obj.max_lines, 'tool_output.max_lines', { min: 1, integer: true });
      if (maxLines !== undefined) toolOutput.max_lines = maxLines;
      const maxBytes = v.num(obj.max_bytes, 'tool_output.max_bytes', { min: 1, integer: true });
      if (maxBytes !== undefined) toolOutput.max_bytes = maxBytes;
      out.tool_output = toolOutput;
    }
  }

  if (root.shell !== undefined) {
    const obj = v.object(root.shell, 'shell', SHELL_KEYS);
    if (obj) {
      const shell: ShellConfig = {};
      const defaultTimeoutMs = v.num(obj.defaultTimeoutMs, 'shell.defaultTimeoutMs', { min: 1 });
      if (defaultTimeoutMs !== undefined) shell.defaultTimeoutMs = defaultTimeoutMs;
      const maxTimeoutMs = v.num(obj.maxTimeoutMs, 'shell.maxTimeoutMs', { min: 1 });
      if (maxTimeoutMs !== undefined) shell.maxTimeoutMs = maxTimeoutMs;
      if (
        shell.defaultTimeoutMs !== undefined &&
        shell.maxTimeoutMs !== undefined &&
        shell.defaultTimeoutMs > shell.maxTimeoutMs
      ) {
        v.fail('shell.defaultTimeoutMs', 'must be <= shell.maxTimeoutMs');
      }
      out.shell = shell;
    }
  }

  if (root.mcp !== undefined) {
    const obj = v.object(root.mcp, 'mcp', MCP_KEYS);
    if (obj) {
      const mcp: McpConfig = {};
      const servers = validateNamedMap(v, obj.servers, 'mcp.servers', validateMcpServer);
      if (servers !== undefined) mcp.servers = servers;
      out.mcp = mcp;
    }
  }

  const report = (key: string, reason: string): void => v.fail(key, reason);
  if (root.hooks !== undefined) out.hooks = parseHooks(root.hooks, report);
  for (const key of ['format', 'lsp'] as const) {
    if (root[key] === undefined) continue;
    const parsed = parseFileCommands(root[key], key, report);
    if (parsed !== undefined) out[key] = parsed;
  }

  const theme = v.str(root.theme, 'theme');
  if (theme !== undefined) out.theme = theme;

  const keybinds = v.strRecord(root.keybinds, 'keybinds');
  if (keybinds !== undefined) out.keybinds = keybinds;

  const telemetry = v.bool(root.telemetry, 'telemetry');
  if (telemetry !== undefined) out.telemetry = telemetry;

  if (root.update !== undefined) {
    const obj = v.object(root.update, 'update', UPDATE_KEYS);
    if (obj) {
      const update: UpdateConfig = {};
      const auto = v.bool(obj.auto, 'update.auto');
      if (auto !== undefined) update.auto = auto;
      out.update = update;
    }
  }

  const debug = v.str(root.debug, 'debug');
  if (debug !== undefined) out.debug = debug;

  if (root.experimental !== undefined) {
    if (!Validator.isPlainObject(root.experimental)) {
      v.fail('experimental', 'must be an object');
    } else {
      out.experimental = { ...root.experimental };
    }
  }

  if (v.issues.length > 0) {
    throw invalid(v.issues);
  }

  return out;
}

/** Build the aggregate `ConfigInvalid` error. */
function invalid(issues: ConfigIssue[]): ArgoError {
  const lines = issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path : '<root>';
    return `  ${where}: ${issue.reason}`;
  });
  const message =
    issues.length === 1
      ? `invalid config: ${(lines[0] ?? '').trim()}`
      : `invalid config (${issues.length} problems):\n${lines.join('\n')}`;
  return new ArgoError(Codes.ConfigInvalid, message, issues);
}

/* ------------------------------------------------------------------ */
/* Small helpers used by the loader & tests                            */
/* ------------------------------------------------------------------ */

/** True when `value` is a recognised permission mode. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

/** True when `value` is a recognised effort level. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * Extract the structured issue list from a `ConfigInvalid` error, or `[]` for
 * any other error. Lets the loader populate `invalidKeys` without re-parsing
 * the message.
 */
export function configIssues(err: unknown): ConfigIssue[] {
  if (err instanceof ArgoError && err.code === Codes.ConfigInvalid && Array.isArray(err.cause)) {
    return err.cause as ConfigIssue[];
  }
  return [];
}
