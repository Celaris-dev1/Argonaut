/**
 * Provider authentication helpers.
 *
 * Two concerns live here:
 *
 *  1. API-key resolution — look up a provider credential in the OS keychain
 *     first, then fall back to environment variables, then to an inline config
 *     value. Adapters call `resolveApiKey` before every request so that a
 *     `auth login` performed mid-session is picked up without a restart.
 *
 *  2. OAuth device flow — the RFC 8628 dance (start → poll → token) used by
 *     providers that support browser-less login (Anthropic, GitHub-style
 *     providers, etc.). The flow is transport-injected so tests can run fully
 *     offline and deterministically.
 *
 * Everything is dependency-free and uses the shared `ArgoError` / `Codes`
 * vocabulary. All async APIs accept an `AbortSignal` so cancellation is
 * uniform with the rest of the codebase.
 */

import { ArgoError, Codes } from '../core/errors';

// ---------------------------------------------------------------------------
// Keychain surface (structurally compatible with src/core/keychain.ts)
// ---------------------------------------------------------------------------

/**
 * Minimal keychain contract. Declared structurally so this module does not
 * need to import the concrete keychain implementation (which may not exist
 * yet in a parallel build) and so tests can pass a trivial in-memory fake.
 */
export interface KeychainLike {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

/** Service name used for every provider credential stored in the keychain. */
export const KEYCHAIN_SERVICE = 'argonaut';

/**
 * Keychain account names. These mirror the canonical scheme written by
 * `argonaut auth login` (src/cli/auth.ts) so a credential stored by the CLI is
 * immediately visible to adapters through this module:
 *
 *   - `provider:<id>` → raw API key
 *   - `oauth:<id>`    → JSON OAuth token bundle
 *
 * Older adapters used the bare provider id / `<id>:oauth`; reads fall back to
 * those names so nothing regresses.
 */
export function apiKeyAccount(provider: string): string {
  return `provider:${provider}`;
}

// ---------------------------------------------------------------------------
// API key resolution
// ---------------------------------------------------------------------------

export interface ResolveApiKeyOptions {
  /** Provider id, e.g. `anthropic`, `openai`, `openrouter`. */
  provider: string;
  /** Keychain to consult first. */
  keychain?: KeychainLike;
  /** Environment to consult second. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Inline value from config (`providers.<id>.apiKey`), used last. */
  configValue?: string;
  /** Override the env var names probed for this provider. */
  envVars?: string[];
}

/** Where a resolved credential came from. */
export type ApiKeySource = 'keychain' | 'env' | 'config';

export interface ResolvedApiKey {
  key: string;
  source: ApiKeySource;
  /** Env var name when `source === 'env'`. */
  envVar?: string;
}

/**
 * Canonical env var names per provider, most specific first. Providers not
 * listed here fall back to the generic `<PROVIDER>_API_KEY` convention.
 */
const PROVIDER_ENV_VARS: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ARGO_ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY', 'ARGO_OPENAI_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'ARGO_GOOGLE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ARGO_GEMINI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY', 'ARGO_OPENROUTER_API_KEY'],
  azure: ['AZURE_OPENAI_API_KEY', 'ARGO_AZURE_API_KEY'],
  bedrock: ['AWS_ACCESS_KEY_ID', 'ARGO_BEDROCK_API_KEY'],
  vertex: ['GOOGLE_APPLICATION_CREDENTIALS', 'ARGO_VERTEX_API_KEY'],
  groq: ['GROQ_API_KEY', 'ARGO_GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY', 'ARGO_MISTRAL_API_KEY'],
  xai: ['XAI_API_KEY', 'ARGO_XAI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY', 'ARGO_DEEPSEEK_API_KEY'],
  ollama: [],
  lmstudio: [],
  vllm: [],
};

/** Env var names probed for a provider, in priority order. */
export function envVarsFor(provider: string): string[] {
  const known = PROVIDER_ENV_VARS[provider.toLowerCase()];
  if (known) return [...known];
  const upper = provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return [`${upper}_API_KEY`, `ARGO_${upper}_API_KEY`];
}

function nonEmpty(v: string | null | undefined): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Resolve an API key for `provider`.
 *
 * Order: keychain → environment → inline config value. Returns `null` when no
 * credential is available (callers decide whether that is fatal). A keychain
 * failure is swallowed and treated as a miss so a broken keychain never blocks
 * env-based auth.
 */
export async function resolveApiKey(opts: ResolveApiKeyOptions): Promise<ResolvedApiKey | null> {
  const { provider, keychain, configValue } = opts;
  const env = opts.env ?? (typeof process !== 'undefined' ? process.env : {});

  if (keychain) {
    for (const account of [apiKeyAccount(provider), provider]) {
      try {
        const stored = await keychain.get(KEYCHAIN_SERVICE, account);
        if (nonEmpty(stored)) return { key: stored.trim(), source: 'keychain' };
      } catch {
        // Keychain unavailable — fall through to env/config.
      }
    }
  }

  const vars = opts.envVars ?? envVarsFor(provider);
  for (const name of vars) {
    const value = env[name];
    if (nonEmpty(value)) return { key: value.trim(), source: 'env', envVar: name };
  }

  if (nonEmpty(configValue)) return { key: configValue.trim(), source: 'config' };

  return null;
}

/**
 * Like `resolveApiKey` but throws `Codes.ProviderAuth` when nothing is found.
 * Adapters use this on the request path where a missing key is fatal.
 */
export async function requireApiKey(opts: ResolveApiKeyOptions): Promise<ResolvedApiKey> {
  const resolved = await resolveApiKey(opts);
  if (!resolved) {
    const vars = (opts.envVars ?? envVarsFor(opts.provider)).join(' or ');
    throw new ArgoError(
      Codes.ProviderAuth,
      `No API key for provider "${opts.provider}". Set ${vars || 'a credential'} or run \`argonaut auth login ${opts.provider}\`.`,
    );
  }
  return resolved;
}

/** Persist a credential for `provider` into the keychain. */
export async function storeApiKey(keychain: KeychainLike, provider: string, key: string): Promise<void> {
  if (!nonEmpty(key)) {
    throw new ArgoError(Codes.ProviderAuth, `Refusing to store an empty API key for "${provider}".`);
  }
  await keychain.set(KEYCHAIN_SERVICE, apiKeyAccount(provider), key.trim());
}

/** Remove a stored credential for `provider`. Missing entries are a no-op. */
export async function deleteApiKey(keychain: KeychainLike, provider: string): Promise<void> {
  await keychain.delete(KEYCHAIN_SERVICE, apiKeyAccount(provider));
  await keychain.delete(KEYCHAIN_SERVICE, provider);
}

// ---------------------------------------------------------------------------
// OAuth device flow
// ---------------------------------------------------------------------------

/** RFC 8628 §3.2 device authorization response. */
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  /** Seconds until the device code expires. */
  expiresIn: number;
  /** Minimum seconds between poll attempts. */
  interval: number;
}

/** RFC 6749 §5.1 token response (subset we care about). */
export interface TokenSet {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  /** Seconds until the access token expires, when provided. */
  expiresIn?: number;
  scope?: string;
  /** Epoch ms at which the access token expires, derived from `expiresIn`. */
  expiresAt?: number;
}

/** Provider-specific device-flow endpoints and client identity. */
export interface DeviceFlowConfig {
  /** Endpoint that issues the device + user codes. */
  deviceAuthorizationUrl: string;
  /** Endpoint polled for the token. */
  tokenUrl: string;
  clientId: string;
  /** Space-delimited scopes. */
  scope?: string;
  /** Extra form fields sent to both endpoints (e.g. `audience`). */
  extraParams?: Record<string, string>;
}

/**
 * Transport used by the device flow. Injected so tests never touch the network.
 * Implementations must throw `ArgoError` with `Codes.ProviderHttp` on non-2xx
 * responses that are not part of the device-flow protocol (the protocol's own
 * `authorization_pending` / `slow_down` are surfaced as normal JSON bodies).
 */
export interface DeviceFlowTransport {
  postForm(url: string, form: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: unknown }>;
}

/** Sleep helper that is abort-aware. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ArgoError(Codes.Abort, 'Device flow aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ArgoError(Codes.Abort, 'Device flow aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Build the form body for the device-authorization request. */
function authorizationForm(cfg: DeviceFlowConfig): Record<string, string> {
  const form: Record<string, string> = { client_id: cfg.clientId, ...(cfg.extraParams ?? {}) };
  if (cfg.scope) form.scope = cfg.scope;
  return form;
}

/**
 * Start a device flow: request a device code + user code from the provider.
 * The caller shows `userCode` / `verificationUri` to the user, then calls
 * `pollForToken`.
 */
export async function startDeviceFlow(
  cfg: DeviceFlowConfig,
  transport: DeviceFlowTransport,
  signal: AbortSignal,
): Promise<DeviceAuthorization> {
  const res = await transport.postForm(cfg.deviceAuthorizationUrl, authorizationForm(cfg), signal);
  const body = asRecord(res.body);

  if (res.status < 200 || res.status >= 300) {
    const detail = str(body.error_description) ?? str(body.error) ?? `HTTP ${res.status}`;
    throw new ArgoError(Codes.ProviderAuth, `Device authorization failed: ${detail}`);
  }

  const deviceCode = str(body.device_code);
  const userCode = str(body.user_code);
  const verificationUri = str(body.verification_uri) ?? str(body.verification_url);
  if (!deviceCode || !userCode || !verificationUri) {
    throw new ArgoError(Codes.ProviderAuth, 'Device authorization response is missing device_code, user_code or verification_uri.');
  }

  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: str(body.verification_uri_complete) ?? str(body.verification_url_complete),
    expiresIn: num(body.expires_in) ?? 900,
    interval: Math.max(1, num(body.interval) ?? 5),
  };
}

export interface PollOptions {
  /** Override the poll interval (seconds). */
  interval?: number;
  /** Override the device-code lifetime (seconds). */
  expiresIn?: number;
  /** Called after each unsuccessful poll, useful for progress UI. */
  onPending?: (attempt: number) => void;
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Extra delay added on `slow_down` (ms). Defaults to 5000 per RFC 8628. */
  slowDownIncrementMs?: number;
}

/**
 * Poll the token endpoint until the user approves, the code expires, or the
 * signal aborts. Handles `authorization_pending` and `slow_down` per RFC 8628.
 */
export async function pollForToken(
  cfg: DeviceFlowConfig,
  transport: DeviceFlowTransport,
  auth: DeviceAuthorization,
  signal: AbortSignal,
  opts: PollOptions = {},
): Promise<TokenSet> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.expiresIn ?? auth.expiresIn) * 1000;
  // Fractional intervals are honoured so tests can poll quickly; the wire
  // protocol uses whole seconds.
  let intervalMs = Math.max(1, (opts.interval ?? auth.interval) * 1000);
  const slowDownIncrementMs = opts.slowDownIncrementMs ?? 5000;
  let attempt = 0;

  const form = (): Record<string, string> => ({
    client_id: cfg.clientId,
    device_code: auth.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    ...(cfg.extraParams ?? {}),
  });

  for (;;) {
    if (signal.aborted) throw new ArgoError(Codes.Abort, 'Device flow aborted.');
    if (now() >= deadline) {
      throw new ArgoError(Codes.ProviderAuth, 'Device code expired before authorization completed.');
    }

    attempt += 1;
    const res = await transport.postForm(cfg.tokenUrl, form(), signal);
    const body = asRecord(res.body);

    if (res.status >= 200 && res.status < 300) {
      const accessToken = str(body.access_token);
      if (!accessToken) {
        throw new ArgoError(Codes.ProviderAuth, 'Token response is missing access_token.');
      }
      const expiresIn = num(body.expires_in);
      const token: TokenSet = {
        accessToken,
        tokenType: str(body.token_type) ?? 'Bearer',
        refreshToken: str(body.refresh_token),
        expiresIn,
        scope: str(body.scope),
      };
      if (expiresIn !== undefined) token.expiresAt = now() + expiresIn * 1000;
      return token;
    }

    const error = str(body.error);
    if (error === 'authorization_pending') {
      opts.onPending?.(attempt);
      await sleep(intervalMs, signal);
      continue;
    }
    if (error === 'slow_down') {
      // RFC 8628: increase the interval by 5 seconds on slow_down.
      intervalMs += slowDownIncrementMs;
      opts.onPending?.(attempt);
      await sleep(intervalMs, signal);
      continue;
    }
    if (error === 'access_denied') {
      throw new ArgoError(Codes.ProviderAuth, 'Authorization was denied by the user.');
    }
    if (error === 'expired_token') {
      throw new ArgoError(Codes.ProviderAuth, 'Device code expired before authorization completed.');
    }

    const detail = str(body.error_description) ?? error ?? `HTTP ${res.status}`;
    throw new ArgoError(Codes.ProviderAuth, `Token request failed: ${detail}`);
  }
}

/**
 * Convenience wrapper: start the flow, hand the authorization to `onAuthorize`
 * (for display), then poll to completion.
 */
export async function runDeviceFlow(
  cfg: DeviceFlowConfig,
  transport: DeviceFlowTransport,
  signal: AbortSignal,
  onAuthorize?: (auth: DeviceAuthorization) => void | Promise<void>,
  opts: PollOptions = {},
): Promise<TokenSet> {
  const auth = await startDeviceFlow(cfg, transport, signal);
  await onAuthorize?.(auth);
  return pollForToken(cfg, transport, auth, signal, opts);
}

// ---------------------------------------------------------------------------
// Token persistence helpers
// ---------------------------------------------------------------------------

/** Keychain account name used for OAuth tokens (distinct from API keys). */
export function oauthAccount(provider: string): string {
  return `oauth:${provider}`;
}

/** Legacy OAuth account name used by some adapters (`<id>:oauth`). */
function legacyOauthAccount(provider: string): string {
  return `${provider}:oauth`;
}

/**
 * Persist a token set as JSON in the keychain under the provider's OAuth
 * account. The bundle uses the same snake_case shape as `argonaut auth login`
 * so the two writers are interchangeable.
 */
export async function storeToken(keychain: KeychainLike, provider: string, token: TokenSet): Promise<void> {
  const bundle: Record<string, unknown> = {
    access_token: token.accessToken,
    token_type: token.tokenType,
  };
  if (token.refreshToken !== undefined) bundle.refresh_token = token.refreshToken;
  if (token.expiresIn !== undefined) bundle.expires_in = token.expiresIn;
  if (token.expiresAt !== undefined) bundle.expires_at = token.expiresAt;
  if (token.scope !== undefined) bundle.scope = token.scope;
  await keychain.set(KEYCHAIN_SERVICE, oauthAccount(provider), JSON.stringify(bundle));
}

/** Load a previously stored token set, or `null` if absent/corrupt. */
export async function loadToken(keychain: KeychainLike, provider: string): Promise<TokenSet | null> {
  let raw: string | null = null;
  for (const account of [oauthAccount(provider), legacyOauthAccount(provider)]) {
    try {
      raw = await keychain.get(KEYCHAIN_SERVICE, account);
    } catch {
      return null;
    }
    if (raw) break;
  }
  if (!raw) return null;
  try {
    const parsed = asRecord(JSON.parse(raw));
    // Accept both the canonical snake_case bundle (auth login) and the
    // camelCase shape written by older adapters.
    const accessToken = str(parsed.access_token) ?? str(parsed.accessToken);
    if (!accessToken) return null;
    return {
      accessToken,
      tokenType: str(parsed.token_type) ?? str(parsed.tokenType) ?? 'Bearer',
      refreshToken: str(parsed.refresh_token) ?? str(parsed.refreshToken),
      expiresIn: num(parsed.expires_in) ?? num(parsed.expiresIn),
      expiresAt: num(parsed.expires_at) ?? num(parsed.expiresAt),
      scope: str(parsed.scope),
    };
  } catch {
    return null;
  }
}

/** Remove a stored OAuth token for `provider`. */
export async function deleteToken(keychain: KeychainLike, provider: string): Promise<void> {
  await keychain.delete(KEYCHAIN_SERVICE, oauthAccount(provider));
  await keychain.delete(KEYCHAIN_SERVICE, legacyOauthAccount(provider));
}

/**
 * True when a token set is present and (if it carries an expiry) still valid
 * with at least `skewMs` of headroom.
 */
export function isTokenFresh(token: TokenSet | null, now: number = Date.now(), skewMs = 60_000): boolean {
  if (!token) return false;
  if (token.expiresAt === undefined) return true;
  return token.expiresAt - skewMs > now;
}
