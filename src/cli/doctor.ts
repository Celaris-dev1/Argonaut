/**
 * doctor — environment & configuration health checks.
 *
 * Reports:
 *   1. rejected / invalid config keys (from the loader's `invalidKeys`)
 *   2. missing provider credentials (config apiKey, `{env:...}` placeholders, env vars);
 *      with nothing configured Argonaut uses Argo, which needs none
 *   3. malformed `mcp.servers` entries (wave 1 validates only, never connects)
 *   4. missing bundled ripgrep binary under `vendor/`
 *
 * The function is pure with respect to its argument: it only reads the
 * filesystem (vendor dir) and `process.env`. It never throws — every failure is
 * reported as a check with `ok: false` so the CLI can print the full picture and
 * exit 1.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

import type { LoadedConfig } from '../config/loader';
import type { McpServerConfig, ProviderConfig } from '../config/schema';

interface DoctorCheck {
  check: string;
  ok: boolean;
  detail?: string;
}

/**
 * Provider type -> environment variables that satisfy its credentials.
 *
 * These are *alternatives*: any one of them being set is enough (e.g. Google
 * accepts GEMINI_API_KEY, GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY).
 * Types listed in `REQUIRED_ALL` instead need every listed variable.
 */
const PROVIDER_ENV: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  bedrock: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
  vertex: ['GOOGLE_APPLICATION_CREDENTIALS'],
  azure: ['AZURE_OPENAI_API_KEY'],
  // Local runtimes are credential-free.
  ollama: [],
  lmstudio: [],
  vllm: [],
  local: [],
  fake: [],
};

/** Provider types whose env vars must *all* be present (not alternatives). */
const REQUIRED_ALL = new Set(['bedrock']);

/** Provider types that never require credentials. */
const CREDENTIAL_FREE = new Set(['argo', 'ollama', 'lmstudio', 'vllm', 'local', 'fake']);

/** Every env var we know how to look at, used for the "nothing configured" probe. */
const ALL_PROVIDER_ENV = Array.from(
  new Set(Object.values(PROVIDER_ENV).flat()),
);

const MAX_VENDOR_DEPTH = 4;

/**
 * Run every health check. Never rejects.
 */
export async function doctor(
  cfg: LoadedConfig,
): Promise<Array<{ check: string; ok: boolean; detail?: string }>> {
  const checks: DoctorCheck[] = [
    checkInvalidKeys(cfg),
    checkCredentials(cfg),
    checkMcpServers(cfg),
    checkRipgrep(),
  ];
  return checks;
}

/* ------------------------------------------------------------------ */
/* 1. invalid config keys                                              */
/* ------------------------------------------------------------------ */

function checkInvalidKeys(cfg: LoadedConfig): DoctorCheck {
  const invalid = Array.isArray(cfg?.invalidKeys) ? cfg.invalidKeys : [];
  if (invalid.length === 0) {
    return { check: 'config.keys', ok: true };
  }
  const detail = invalid
    .map((entry) => {
      const where = entry?.path ? entry.path : '<unknown>';
      const key = entry?.key ? entry.key : '<unknown>';
      const reason = entry?.reason ? entry.reason : 'invalid';
      return `${where}: ${key} (${reason})`;
    })
    .join('; ');
  return {
    check: 'config.keys',
    ok: false,
    detail: `${invalid.length} rejected config key${invalid.length === 1 ? '' : 's'}: ${detail}`,
  };
}

/* ------------------------------------------------------------------ */
/* 2. provider credentials                                             */
/* ------------------------------------------------------------------ */

function checkCredentials(cfg: LoadedConfig): DoctorCheck {
  const env = process.env;
  const rawProviders = cfg?.config?.providers;
  if (rawProviders !== undefined && rawProviders !== null && !isPlainObject(rawProviders)) {
    return {
      check: 'providers.credentials',
      ok: false,
      detail: 'providers must be an object keyed by provider name',
    };
  }
  const providers: Record<string, ProviderConfig> = isPlainObject(rawProviders)
    ? (rawProviders as Record<string, ProviderConfig>)
    : {};
  const names = Object.keys(providers);

  const problems: string[] = [];
  const okList: string[] = [];

  for (const name of names) {
    const raw = providers[name];
    const providerCfg: ProviderConfig = isPlainObject(raw) ? (raw as ProviderConfig) : {};
    const type = inferType(name, providerCfg);
    const verdict = credentialVerdict(type, providerCfg, env);
    if (verdict.ok) {
      okList.push(`${name}${verdict.via ? ` (${verdict.via})` : ''}`);
    } else {
      problems.push(`${name}${type ? ` [${type}]` : ''}: ${verdict.reason}`);
    }
  }

  // The default model's provider must also be usable — even when no providers
  // are declared explicitly (the model spec alone names the provider).
  const defaultModel = cfg?.config?.model;
  let defaultModelChecked = false;
  if (typeof defaultModel === 'string' && defaultModel.length > 0) {
    const specProvider = defaultModel.split('/')[0];
    if (specProvider && specProvider !== defaultModel && !names.includes(specProvider)) {
      defaultModelChecked = true;
      const verdict = credentialVerdict(inferType(specProvider, {}), {}, env);
      if (verdict.ok) {
        okList.push(`default model ${defaultModel}${verdict.via ? ` (${verdict.via})` : ''}`);
      } else {
        problems.push(`default model "${defaultModel}": ${verdict.reason}`);
      }
    }
  }

  if (problems.length > 0) {
    return {
      check: 'providers.credentials',
      ok: false,
      detail: problems.join('; '),
    };
  }

  if (names.length === 0 && !defaultModelChecked) {
    // Nothing declared and no default model: fall back to probing the
    // environment for any known key.
    const found = ALL_PROVIDER_ENV.filter((name) => isSet(env[name]));
    if (found.length > 0) {
      return {
        check: 'providers.credentials',
        ok: true,
        detail: `no providers configured; found credentials in environment (${found.join(', ')})`,
      };
    }
    return {
      check: 'providers.credentials',
      ok: true,
      detail: 'using Argo, no key needed',
    };
  }

  return {
    check: 'providers.credentials',
    ok: true,
    detail: okList.length > 0 ? `credentials found for ${okList.join(', ')}` : undefined,
  };
}

interface CredentialVerdict {
  ok: boolean;
  via?: string;
  reason?: string;
}

function credentialVerdict(
  type: string | undefined,
  providerCfg: ProviderConfig,
  env: NodeJS.ProcessEnv,
): CredentialVerdict {
  const resolvedType = (type ?? '').toLowerCase();

  if (CREDENTIAL_FREE.has(resolvedType)) {
    return { ok: true, via: resolvedType === 'argo' ? 'no key needed' : 'local runtime' };
  }

  // Explicit apiKey in config (may be a {env:X} / {file:...} placeholder).
  const apiKey = resolveSecret(providerCfg?.apiKey, env);
  if (apiKey) {
    return { ok: true, via: 'config apiKey' };
  }
  if (typeof providerCfg?.apiKey === 'string' && providerCfg.apiKey.length > 0) {
    // Placeholder present but unresolved.
    return {
      ok: false,
      reason: `apiKey placeholder "${providerCfg.apiKey}" did not resolve to a value`,
    };
  }

  const envNames = ownEnvNames(resolvedType);
  if (envNames.length > 0) {
    const present = envNames.filter((name) => isSet(env[name]));
    const satisfied = REQUIRED_ALL.has(resolvedType)
      ? present.length === envNames.length
      : present.length > 0;
    if (satisfied) {
      return { ok: true, via: present.join(' + ') };
    }
    // A custom baseURL pointing at localhost is treated as a local proxy.
    if (isLocalBaseUrl(providerCfg?.baseURL)) {
      return { ok: true, via: 'local baseURL' };
    }
    const missing = envNames.filter((name) => !isSet(env[name]));
    return {
      ok: false,
      reason: `missing ${missing.join(', ')} (or set providers.${resolvedType}.apiKey)`,
    };
  }

  // Unknown provider type: accept an explicit baseURL (self-hosted / proxy).
  if (isLocalBaseUrl(providerCfg?.baseURL)) {
    return { ok: true, via: 'local baseURL' };
  }
  if (typeof providerCfg?.baseURL === 'string' && providerCfg.baseURL.length > 0) {
    return { ok: true, via: 'custom baseURL' };
  }

  return {
    ok: false,
    reason: 'unknown provider type and no apiKey/baseURL configured',
  };
}

function inferType(name: string, providerCfg: ProviderConfig): string | undefined {
  if (typeof providerCfg?.type === 'string' && providerCfg.type.length > 0) {
    return providerCfg.type;
  }
  const lowered = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PROVIDER_ENV, lowered)) return lowered;
  if (lowered === 'argo') return 'argo';
  // Common aliases: "openai-compat", "anthropic-main", "google-vertex", ...
  for (const known of Object.keys(PROVIDER_ENV)) {
    if (lowered.startsWith(known)) return known;
  }
  return undefined;
}

function isLocalBaseUrl(baseURL: unknown): boolean {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return false;
  try {
    const url = new URL(baseURL);
    return (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '::1' ||
      url.hostname === '0.0.0.0' ||
      url.hostname.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

/** Resolve `{env:NAME}` / `{file:path}` placeholders; plain values pass through. */
function resolveSecret(value: unknown, env: NodeJS.ProcessEnv): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const envMatch = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (envMatch) {
    const name = envMatch[1];
    if (name === undefined) return null;
    const resolved = env[name];
    return isSet(resolved) ? (resolved as string) : null;
  }

  const fileMatch = /^\{file:(.+)\}$/.exec(trimmed);
  if (fileMatch) {
    const target = fileMatch[1];
    if (target === undefined) return null;
    try {
      const contents = readFileSync(target, 'utf8').trim();
      return contents.length > 0 ? contents : null;
    } catch {
      return null;
    }
  }

  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSet(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Env vars for a provider type, guarded against prototype keys ("constructor",
 * "toString", ...) so a provider literally named after one never crashes the
 * doctor with a non-array lookup.
 */
function ownEnvNames(type: string): string[] {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_ENV, type)) return [];
  const names = PROVIDER_ENV[type];
  return Array.isArray(names) ? names : [];
}

/* ------------------------------------------------------------------ */
/* 3. MCP servers                                                      */
/* ------------------------------------------------------------------ */

function checkMcpServers(cfg: LoadedConfig): DoctorCheck {
  const mcp = cfg?.config?.mcp;
  if (mcp !== undefined && mcp !== null && !isPlainObject(mcp)) {
    return {
      check: 'mcp.servers',
      ok: false,
      detail: 'mcp must be an object with a servers map',
    };
  }
  const servers = isPlainObject(mcp) ? (mcp as { servers?: unknown }).servers : undefined;
  if (servers === undefined || servers === null) {
    return { check: 'mcp.servers', ok: true };
  }
  if (typeof servers !== 'object' || Array.isArray(servers)) {
    return {
      check: 'mcp.servers',
      ok: false,
      detail: 'mcp.servers must be an object keyed by server name',
    };
  }

  const names = Object.keys(servers);
  if (names.length === 0) {
    return { check: 'mcp.servers', ok: true };
  }

  const problems: string[] = [];
  for (const name of names) {
    const entry = (servers as Record<string, unknown>)[name];
    const issues = validateMcpServer(entry);
    if (issues.length > 0) {
      problems.push(`"${name}": ${issues.join(', ')}`);
    }
  }

  if (problems.length > 0) {
    return {
      check: 'mcp.servers',
      ok: false,
      detail: problems.join('; '),
    };
  }
  return {
    check: 'mcp.servers',
    ok: true,
    detail: `${names.length} server${names.length === 1 ? '' : 's'} validated (not connected in wave 1)`,
  };
}

function validateMcpServer(entry: unknown): string[] {
  const issues: string[] = [];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return ['entry must be an object'];
  }
  const server = entry as McpServerConfig & Record<string, unknown>;

  const hasCommand = typeof server.command === 'string' && server.command.trim().length > 0;
  const hasUrl = typeof server.url === 'string' && server.url.trim().length > 0;

  if (server.command !== undefined && typeof server.command !== 'string') {
    issues.push('command must be a string');
  }
  if (server.url !== undefined && typeof server.url !== 'string') {
    issues.push('url must be a string');
  }
  if (!hasCommand && !hasUrl) {
    issues.push('missing command or url');
  }
  if (hasUrl) {
    try {
      const parsed = new URL(server.url as string);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push(`url protocol "${parsed.protocol}" is not http(s)`);
      }
    } catch {
      issues.push(`url "${server.url}" is not a valid URL`);
    }
  }

  if (server.args !== undefined) {
    if (!Array.isArray(server.args)) {
      issues.push('args must be an array of strings');
    } else if (server.args.some((arg) => typeof arg !== 'string')) {
      issues.push('args must contain only strings');
    }
  }

  if (server.env !== undefined) {
    if (server.env === null || typeof server.env !== 'object' || Array.isArray(server.env)) {
      issues.push('env must be an object of string values');
    } else if (
      Object.values(server.env as Record<string, unknown>).some(
        (value) => typeof value !== 'string',
      )
    ) {
      issues.push('env must contain only string values');
    }
  }

  if (server.timeoutMs !== undefined) {
    if (
      typeof server.timeoutMs !== 'number' ||
      !Number.isFinite(server.timeoutMs) ||
      server.timeoutMs <= 0
    ) {
      issues.push('timeoutMs must be a positive number');
    }
  }

  if (server.enabled !== undefined && typeof server.enabled !== 'boolean') {
    issues.push('enabled must be a boolean');
  }

  return issues;
}

/* ------------------------------------------------------------------ */
/* 4. bundled ripgrep                                                  */
/* ------------------------------------------------------------------ */

function checkRipgrep(): DoctorCheck {
  const vendorDir = resolveVendorDir();
  const found = findRipgrep(vendorDir);

  if (!found) {
    return {
      check: 'vendor.ripgrep',
      ok: false,
      detail: `no ripgrep binary found under ${vendorDir} (grep tool will be unavailable)`,
    };
  }
  if (!found.executable) {
    return {
      check: 'vendor.ripgrep',
      ok: false,
      detail: `${found.path} is not executable (chmod +x it)`,
    };
  }
  return { check: 'vendor.ripgrep', ok: true, detail: found.path };
}

function resolveVendorDir(): string {
  const override = process.env.ARGO_VENDOR_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override);
  }
  // src/cli/doctor.ts -> <repo>/vendor
  return path.resolve(import.meta.dir, '..', '..', 'vendor');
}

interface RipgrepHit {
  path: string;
  executable: boolean;
}

function findRipgrep(vendorDir: string): RipgrepHit | null {
  const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const execDir = path.dirname(process.execPath);
  const candidates = [
    // Installed layout: installer drops rg next to the argonaut binary.
    path.join(execDir, binaryName),
    path.join(execDir, 'vendor', 'ripgrep', `${process.platform}-${process.arch}`, binaryName),
    path.join(process.env.HOME ?? '', '.argonaut', 'bin', binaryName),
    path.join(vendorDir, 'ripgrep', `${process.platform}-${process.arch}`, binaryName),
    path.join(vendorDir, 'ripgrep', process.platform, binaryName),
    path.join(vendorDir, 'ripgrep', binaryName),
    path.join(vendorDir, binaryName),
  ];

  for (const candidate of candidates) {
    const hit = statBinary(candidate);
    if (hit) return hit;
  }

  // Fall back to a shallow recursive scan so the scaffold can lay out vendor/
  // however it likes (e.g. vendor/rg-<triple>/rg).
  const matches: string[] = [];
  walkForBinary(vendorDir, 0, binaryName, matches);
  for (const match of matches) {
    const hit = statBinary(match);
    if (hit) return hit;
  }

  // System ripgrep on PATH also satisfies the grep tool.
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const hit = statBinary(path.join(dir, binaryName));
    if (hit) return hit;
  }
  return null;
}

function statBinary(filePath: string): RipgrepHit | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    const executable =
      process.platform === 'win32' ? true : (stat.mode & 0o111) !== 0;
    return { path: filePath, executable };
  } catch {
    return null;
  }
}

function walkForBinary(
  dir: string,
  depth: number,
  binaryName: string,
  out: string[],
): void {
  if (depth > MAX_VENDOR_DEPTH) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walkForBinary(full, depth + 1, binaryName, out);
    } else if (entry === binaryName) {
      out.push(full);
    }
  }
}
