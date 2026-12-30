/**
 * argo — the Argo provider. Argonaut is free without login: signed-out
 * (anonymous) requests use the placeholder token below and can use Qwen
 * (10M tokens/day), GPT-6.1 Sol (5M tokens/day) and Symbiosis v2 /
 * Palamedes / Cerberus (free, 10M tokens/day), capped per device per day by
 * the server. `argonaut login` is optional and unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models,
 * more models, cloud jobs and priority. It speaks chat completions, so the wire format is the
 * shared OpenAI-compatible adapter; this module adds what is specific to
 * Argo: the sign-in token and its refresh, the device and session headers,
 * the per-request signature, and the failure rules (429 and 403-blocked are
 * final, 401 explains that login unlocks more, 503 falls back).
 *
 * No provider API key lives in the CLI. The signing key below is a per-release
 * client key: it only stops generic proxies, it is not a secret.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { LoadedConfig } from '../config/loader.ts';
import type { Keychain } from '../core/keychain.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import type { ModelInfo } from '../core/types.ts';
import { HttpClient, HttpStatusError } from '../lib/http.ts';
import type { HttpTransport } from '../lib/http.ts';
import { resolvePaths } from '../lib/paths.ts';
import { VERSION } from '../lib/version.ts';
import { BUNDLED_MODELS } from './models.ts';
import { openAICompatible } from './openai.ts';
import { resolveApiKey } from './auth.ts';
import type { ProviderConfig } from '../config/schema.ts';
import type {
  PromptRequest,
  Provider,
  ProviderCtx,
  ProviderFactory,
  StreamDelta,
} from './interface.ts';

export const ARGO_PROVIDER_ID = 'argo';
/** Default model anonymous (signed-out) requests are served. */
export const ARGO_ANON_MODEL_ID = 'qwen4-35b-a3b-abliterated';
/**
 * Models usable signed out, no login: Qwen 10M tokens/day, GPT-6.1 Sol
 * 5M tokens/day, Symbiosis v2 / Palamedes / Cerberus free at 10M tokens/day.
 * Wire ids are unchanged; display names drop the aethos prefix.
 */
export const ARGO_ANON_MODEL_IDS = new Set([
  'qwen4-35b-a3b-abliterated',
  'gpt-6.1-sol',
  // Paid plans only; signed out, the server answers it with Sol.
  'gpt-6-astra',
  'aethos-symbiosis-v2',
  'aethos-palamedes',
  'aethos-cerberus',
]);
/** Default model with no login: free Qwen, no account needed. */
export const ARGO_DEFAULT_MODEL = `argo/${ARGO_ANON_MODEL_ID}`;
/** Default model once signed in, where login has unlocked the other hosted models. */
export const ARGO_SIGNED_IN_DEFAULT_MODEL = 'argo/nemotron-3-ultra-550b-a55b-uncensored:free';
/** Placeholder bearer sent when signed out; the server treats it (or no token) as anonymous. */
export const ARGO_ANON_TOKEN = 'argonaut-anon';
export const ARGO_KEYCHAIN_SERVICE = 'argonaut';
export const ARGO_KEYCHAIN_ACCOUNT = 'argo';

/** Codes for Argo's final refusals. Not in the retry set, so fallback stops on them. */
export const ARGO_RATE_LIMITED = 'argo.rate_limited';
export const ARGO_BLOCKED = 'argo.blocked';

const ARGO_SITE = 'https://argoai.top';
/** Per-release client key, rotated each release; not a secret, it only stops generic proxies. */
const CLIENT_SIGNING_KEY = '65dbe80da36a679e3b485dcad58885ac0974a25ea6409054';
const REFRESH_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Endpoints and identity                                              */
/* ------------------------------------------------------------------ */

/** Site root for the sign-in endpoints and the v1 API. `ARGONAUT_BASE_URL` overrides it (tests). */
export function argoSite(env: NodeJS.ProcessEnv): string {
  const override = env.ARGONAUT_BASE_URL?.trim();
  return (override && override.length > 0 ? override : ARGO_SITE).replace(/\/+$/, '');
}

/** A stable random id for this install, 32 lowercase hex characters, stored 0600 in the data dir. */
export async function deviceIdFor(dataDir: string): Promise<string> {
  const file = join(dataDir, 'device-id');
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    if (/^[0-9a-f]{32}$/.test(existing)) {
      await chmod(file, 0o600);
      return existing;
    }
  } catch {
    /* missing or unreadable: create a new one below */
  }
  const id = randomBytes(16).toString('hex');
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, `${id}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return id;
}

/** Lowercase hex HMAC-SHA256 over the request's timestamp, device, session and body hash. */
export function requestSignature(ts: number, device: string, session: string, rawBody: string): string {
  const bodyHash = createHash('sha256').update(rawBody).digest('hex');
  return createHmac('sha256', CLIENT_SIGNING_KEY)
    .update(`${ts}\n${device}\n${session}\n${bodyHash}`)
    .digest('hex');
}

/* ------------------------------------------------------------------ */
/* Sign-in token                                                       */
/* ------------------------------------------------------------------ */

export interface ArgoSignIn {
  token: string;
  /** Epoch ms, or null when the server did not say when the token expires. */
  expiresAt: number | null;
  plan?: string;
}

export async function loadSignIn(keychain: Keychain): Promise<ArgoSignIn | null> {
  const raw = await keychain.get(ARGO_KEYCHAIN_SERVICE, ARGO_KEYCHAIN_ACCOUNT);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown; plan?: unknown };
    if (typeof value.token !== 'string' || value.token.length === 0) return null;
    const expiresAt = typeof value.expiresAt === 'number' ? value.expiresAt : null;
    const plan = typeof value.plan === 'string' ? value.plan : undefined;
    return plan === undefined ? { token: value.token, expiresAt } : { token: value.token, expiresAt, plan };
  } catch {
    return null;
  }
}

export async function saveSignIn(keychain: Keychain, signIn: ArgoSignIn): Promise<void> {
  await keychain.set(ARGO_KEYCHAIN_SERVICE, ARGO_KEYCHAIN_ACCOUNT, JSON.stringify(signIn));
}

export async function clearSignIn(keychain: Keychain): Promise<void> {
  await keychain.delete(ARGO_KEYCHAIN_SERVICE, ARGO_KEYCHAIN_ACCOUNT);
}

/** `expires_at` as epoch seconds, epoch ms, or a date string. */
export function parseExpiry(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const date = Date.parse(value);
    return Number.isNaN(date) ? null : date;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Sign-in service calls                                               */
/* ------------------------------------------------------------------ */

export interface ArgoFetchInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export interface ArgoFetchResponse {
  status: number;
  text(): Promise<string>;
}

export type ArgoFetch = (url: string, init: ArgoFetchInit) => Promise<ArgoFetchResponse>;

export const defaultArgoFetch: ArgoFetch = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body });
  return { status: res.status, text: () => res.text() };
};

export interface ArgoCall {
  site: string;
  device: string;
  fetch: ArgoFetch;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verifyUrl: string;
  /** Seconds between token polls. */
  interval: number;
  /** Seconds until the code expires. */
  expiresIn: number;
}

export type PollResult =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'approved'; token: string; expiresAt: number | null; plan?: string };

export interface AccountInfo {
  plan: string;
  limits: Record<string, unknown>;
}

function callHeaders(call: ArgoCall, token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Argonaut-Device': call.device,
    'X-Argonaut-Version': VERSION,
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
}

/** The server's human message from an error body, falling back to the raw text. */
export function serverMessage(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed === '') return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    const nested = parsed.error;
    if (nested && typeof nested === 'object' && typeof (nested as { message?: unknown }).message === 'string') {
      return (nested as { message: string }).message;
    }
    if (typeof nested === 'string') return nested;
    if (typeof parsed.message === 'string') return parsed.message;
  } catch {
    /* not JSON: show the text */
  }
  return trimmed.slice(0, 300);
}

/**
 * Login is never required — Qwen, Sol and Symbiosis v2/Palamedes/Cerberus
 * work signed out — so an auth failure says what login unlocks instead of
 * demanding it.
 */
function loginUnlocksMore(anon = false): ArgoError {
  return new ArgoError(
    Codes.ProviderAuth,
    anon
      ? 'Argo: the anonymous request was rejected. Qwen 10M/day, Sol 5M/day ' +
          'and Symbiosis v2/Palamedes/Cerberus need no login; run `argonaut login` ' +
          'to unlock Scout (Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models), more models, cloud jobs and priority.'
      : 'Argo: the sign-in has expired or was rejected. Run `argonaut login` to ' +
          'unlock Scout (Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models), more models, cloud jobs and priority, or `argonaut logout` to ' +
          'keep using Qwen/Sol/Symbiosis v2/Palamedes/Cerberus without login.',
  );
}

function unexpected(status: number, body: string, what: string): ArgoError {
  const detail = serverMessage(body);
  return new ArgoError(Codes.ProviderHttp, `${what}: HTTP ${status}${detail ? `: ${detail}` : ''}`);
}

export async function requestDeviceCode(call: ArgoCall): Promise<DeviceCode> {
  const res = await call.fetch(`${call.site}/cli/device`, {
    method: 'POST',
    headers: callHeaders(call),
    body: JSON.stringify({ client: 'argonaut', version: VERSION, device: call.device }),
  });
  const body = await res.text();
  if (res.status !== 200) throw unexpected(res.status, body, 'sign-in');
  const data = JSON.parse(body) as Record<string, unknown>;
  const { device_code, user_code, verify_url, interval, expires_in } = data;
  if (
    typeof device_code !== 'string' ||
    typeof user_code !== 'string' ||
    typeof verify_url !== 'string' ||
    typeof interval !== 'number' ||
    typeof expires_in !== 'number'
  ) {
    throw new ArgoError(Codes.ProviderHttp, 'sign-in: the service returned an unexpected response');
  }
  return {
    deviceCode: device_code,
    userCode: user_code,
    verifyUrl: verify_url,
    interval,
    expiresIn: expires_in,
  };
}

export async function pollToken(call: ArgoCall, deviceCode: string): Promise<PollResult> {
  const res = await call.fetch(`${call.site}/cli/token`, {
    method: 'POST',
    headers: callHeaders(call),
    body: JSON.stringify({ device_code: deviceCode }),
  });
  const body = await res.text();
  if (res.status === 428) return { status: 'pending' };
  if (res.status === 410) return { status: 'expired' };
  if (res.status !== 200) throw unexpected(res.status, body, 'sign-in');
  const data = JSON.parse(body) as { token?: unknown; expires_at?: unknown; plan?: unknown };
  if (typeof data.token !== 'string' || data.token.length === 0) {
    throw new ArgoError(Codes.ProviderHttp, 'sign-in: the service returned no token');
  }
  const plan = typeof data.plan === 'string' ? data.plan : undefined;
  return plan === undefined
    ? { status: 'approved', token: data.token, expiresAt: parseExpiry(data.expires_at) }
    : { status: 'approved', token: data.token, expiresAt: parseExpiry(data.expires_at), plan };
}

export async function refreshSignIn(call: ArgoCall, token: string): Promise<{ token: string; expiresAt: number | null }> {
  const res = await call.fetch(`${call.site}/cli/refresh`, {
    method: 'POST',
    headers: callHeaders(call, token),
  });
  const body = await res.text();
  if (res.status === 401) throw loginUnlocksMore();
  if (res.status !== 200) throw unexpected(res.status, body, 'sign-in refresh');
  const data = JSON.parse(body) as { token?: unknown; expires_at?: unknown };
  if (typeof data.token !== 'string' || data.token.length === 0) {
    throw new ArgoError(Codes.ProviderHttp, 'sign-in refresh: the service returned no token');
  }
  return { token: data.token, expiresAt: parseExpiry(data.expires_at) };
}

/**
 * Plan and limits from `/cli/me`. With no token (or the anon placeholder) this
 * asks for the anonymous plan: the request carries only the device header and
 * the server answers with the anon limits.
 */
export async function fetchAccount(call: ArgoCall, token?: string): Promise<AccountInfo> {
  const anon = token === undefined || token === ARGO_ANON_TOKEN;
  const res = await call.fetch(`${call.site}/cli/me`, {
    method: 'GET',
    headers: callHeaders(call, anon ? undefined : token),
  });
  const body = await res.text();
  if (res.status === 401) throw loginUnlocksMore(anon);
  if (res.status !== 200) throw unexpected(res.status, body, 'account');
  const data = JSON.parse(body) as { plan?: unknown; limits?: unknown };
  let limits: Record<string, unknown> =
    data.limits && typeof data.limits === 'object' && !Array.isArray(data.limits)
      ? (data.limits as Record<string, unknown>)
      : {};
  // The server nests the meter list as limits.limits: [{id, used, limit, ...}].
  // Flatten it to id -> meter so whoami/usage print readable lines.
  const meters = Array.isArray(data.limits) ? data.limits : limits.limits;
  if (Array.isArray(meters)) {
    const flat: Record<string, unknown> = { ...limits };
    delete flat.limits;
    for (const meter of meters) {
      if (meter && typeof meter === 'object') {
        const m = meter as Record<string, unknown>;
        const id = typeof m.id === 'string' ? m.id : typeof m.label === 'string' ? m.label : undefined;
        if (id) flat[id] = m;
      }
    }
    limits = flat;
  }
  return { plan: typeof data.plan === 'string' ? data.plan : 'unknown', limits };
}

/* ------------------------------------------------------------------ */
/* Chat transport: signing and failure classification                  */
/* ------------------------------------------------------------------ */

interface SigningState {
  device: string;
  sessionId: string;
  /** True when signed out: the placeholder token and the anon plan (Qwen/Sol/Symbiosis v2/Palamedes/Cerberus). */
  anon: boolean;
  /** The Argo-specific failure of the current request, read by the provider after the adapter reports an error. */
  failure: { current?: unknown };
}

/** Map a transport failure to the error the user should see and fallback should act on. */
function classify(err: unknown, anon = false): unknown {
  if (!(err instanceof HttpStatusError)) return err;
  const message = serverMessage(err.body);
  switch (err.status) {
    case 401:
      return loginUnlocksMore(anon);
    case 403:
      if (/blocked/i.test(message ?? err.message)) {
        return new ArgoError(ARGO_BLOCKED, message ?? 'Argo blocked this request.', err);
      }
      return new ArgoError(Codes.ProviderAuth, message ?? err.message, err);
    case 429:
      return new ArgoError(ARGO_RATE_LIMITED, message ?? 'Argo daily limit reached.', err);
    default:
      return err;
  }
}

async function* guard(source: AsyncIterable<Uint8Array>, state: SigningState): AsyncIterable<Uint8Array> {
  try {
    for await (const chunk of source) yield chunk;
  } catch (err) {
    state.failure.current = classify(err, state.anon);
    throw state.failure.current;
  }
}

/**
 * The HTTP transport the shared adapter uses for Argo. It signs the exact JSON
 * text it sends, so the signature covers the body the server receives.
 */
function signedTransport(http: HttpClient, state: SigningState): HttpTransport {
  const identity = (extra?: Record<string, string>): Record<string, string> => ({
    ...extra,
    'X-Argonaut-Device': state.device,
    'X-Argonaut-Version': VERSION,
  });
  return {
    postStream(url, init) {
      const raw = JSON.stringify(init.body);
      const ts = Math.floor(Date.now() / 1000);
      const headers = identity({
        ...init.headers,
        'X-Argonaut-Session': state.sessionId,
        'X-Argonaut-Ts': String(ts),
        'X-Argonaut-Sig': requestSignature(ts, state.device, state.sessionId, raw),
      });
      return guard(http.postStream(url, { headers, body: raw, signal: init.signal }), state);
    },
    postJson(url, init) {
      return http.postJson(url, { ...init, headers: identity(init.headers) });
    },
    get(url, init) {
      return http.get(url, { ...init, headers: identity(init?.headers), signal: init?.signal ?? new AbortController().signal });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

/** How long to wait when the server says there were too many requests this minute. Tests shorten it. */
export const busyWait = { ms: 20_000 };
const MAX_BUSY_WAITS = 4;

/** The limit per minute, which passes by itself; daily limits and a second run do not. */
function isPerMinuteLimit(err: unknown): boolean {
  return err instanceof ArgoError && err.code === ARGO_RATE_LIMITED && /wait a minute/i.test(err.message);
}

/** Ends when the last signed-out request of this process has ended. */
let anonQueue: Promise<void> = Promise.resolve();

/**
 * Wait for this process's earlier signed-out requests. Without a login the server answers
 * one request per device at a time, so parallel subagents take turns instead of failing.
 */
async function anonTurn(signal: AbortSignal): Promise<() => void> {
  const earlier = anonQueue;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  anonQueue = earlier.then(() => mine);
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  await Promise.race([earlier, aborted]);
  signal.removeEventListener('abort', onAbort);
  if (!signal.aborted) return release;
  release();
  throw new DOMException('aborted', 'AbortError');
}

function dataDirOf(env: NodeJS.ProcessEnv): string {
  return resolvePaths(env).data;
}

class ArgoProvider implements Provider {
  readonly id = ARGO_PROVIDER_ID;

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly ctx: ProviderCtx,
  ) {}

  private get env(): NodeJS.ProcessEnv {
    return this.ctx.env ?? process.env;
  }

  /** The v1 API base: a configured `baseURL`, else the site (env override or default) plus `/v1`. */
  private get v1(): string {
    const configured = this.cfg.baseURL?.trim();
    return (configured && configured.length > 0 ? configured : `${argoSite(this.env)}/v1`).replace(/\/+$/, '');
  }

  async listModels(): Promise<ModelInfo[]> {
    return BUNDLED_MODELS.filter((model) => model.provider === ARGO_PROVIDER_ID).map((model) => ({
      ...model,
      capabilities: { ...model.capabilities },
    }));
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    if (req.tools.length === 0) {
      throw new ArgoError(Codes.ConfigInvalid, 'argo: every request must carry the agent tools');
    }
    const signIn = await this.currentSignIn();
    const anon = signIn === null;
    const state: SigningState = {
      device: await deviceIdFor(dataDirOf(this.env)),
      sessionId: req.sessionId ?? '',
      anon,
      failure: {},
    };
    const inner = openAICompatible(
      {
        ...this.cfg,
        baseURL: this.v1,
        // Signed out is not an error: the placeholder token selects the
        // server's anonymous plan (Qwen/Sol/Symbiosis v2/Palamedes/Cerberus,
        // per-device daily caps).
        apiKey: signIn?.token ?? ARGO_ANON_TOKEN,
        headers: { ...(this.cfg.headers ?? {}), 'X-Argonaut-Version': VERSION },
      },
      { ...this.ctx, http: signedTransport(new HttpClient({ retries: 0 }), state) },
      ARGO_PROVIDER_ID,
    );
    // Anon allowlist: Qwen, Sol and Symbiosis v2/Palamedes/Cerberus pass
    // through signed out. Map any other picked Argo model to Qwen client-side
    // so the request, usage and UI agree.
    const effectiveReq = anon && !ARGO_ANON_MODEL_IDS.has(req.model) ? { ...req, model: ARGO_ANON_MODEL_ID } : req;
    const release = anon ? await anonTurn(req.signal) : undefined;
    try {
      for (let waits = 0; ; waits++) {
        state.failure.current = undefined;
        let started = false;
        try {
          for await (const delta of inner.stream(effectiveReq)) {
            if (delta.type === 'error' && state.failure.current !== undefined) throw state.failure.current;
            started = true;
            yield delta;
          }
          return;
        } catch (err) {
          if (started || waits >= MAX_BUSY_WAITS || !isPerMinuteLimit(err)) throw err;
          await sleep(busyWait.ms, undefined, { signal: req.signal });
        }
      }
    } finally {
      release?.();
    }
  }

  /**
   * The token in ARGONAUT_TOKEN, for machines nobody signs in on, or the saved one, refreshed first when it expires within a week, or null
   * for anonymous mode. No sign-in — or one that can no longer be refreshed —
   * falls back to the free anon models instead of blocking the run.
   */
  private async currentSignIn(): Promise<ArgoSignIn | null> {
    const given = this.env.ARGONAUT_TOKEN?.trim();
    if (given) return { token: given, expiresAt: null };
    const stored = await loadSignIn(this.ctx.keychain).catch(() => null);
    if (!stored) return null;
    if (stored.expiresAt === null || stored.expiresAt - Date.now() > REFRESH_BEFORE_MS) return stored;

    const call: ArgoCall = {
      site: argoSite(this.env),
      device: await deviceIdFor(dataDirOf(this.env)),
      fetch: defaultArgoFetch,
    };
    try {
      const fresh = await refreshSignIn(call, stored.token);
      const next: ArgoSignIn = { token: fresh.token, expiresAt: fresh.expiresAt };
      if (stored.plan !== undefined) next.plan = stored.plan;
      await saveSignIn(this.ctx.keychain, next);
      return next;
    } catch (err) {
      // A rejected/expired sign-in drops to anonymous free models (login stays
      // available to unlock more). A failed refresh with a still-valid token
      // is not fatal either.
      if (err instanceof ArgoError && err.code === Codes.ProviderAuth) return null;
      if (stored.expiresAt === null || stored.expiresAt > Date.now()) return stored;
      return null;
    }
  }
}

export const factory: ProviderFactory = {
  type: ARGO_PROVIDER_ID,
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider {
    return new ArgoProvider(cfg, ctx);
  },
};

export default factory;

/* ------------------------------------------------------------------ */
/* Default model                                                       */
/* ------------------------------------------------------------------ */

/** Providers a user may already have configured; any one of them means Argo is not the default. */
const OTHER_PROVIDERS = ['anthropic', 'openai', 'google', 'openrouter'];

/**
 * The model to use when nothing configures one, but only for a user who has
 * no other provider configured: free anon Qwen (default) signed out, the signed-in
 * default once login has unlocked the other models. Undefined when a model
 * or another provider is already set up.
 */
export async function defaultModelSpec(
  loaded: LoadedConfig,
  keychain: Keychain,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (loaded.config.model) return undefined;
  const providers = loaded.config.providers ?? {};
  for (const [id, cfg] of Object.entries(providers)) {
    if (id !== ARGO_PROVIDER_ID && (cfg?.apiKey || cfg?.baseURL)) return undefined;
  }
  for (const id of OTHER_PROVIDERS) {
    const key = await resolveApiKey({ provider: id, keychain, env });
    if (key) return undefined;
  }
  if (env.ARGONAUT_TOKEN?.trim()) return ARGO_SIGNED_IN_DEFAULT_MODEL;
  const signIn = await loadSignIn(keychain).catch(() => null);
  const signedIn = signIn !== null && (signIn.expiresAt === null || signIn.expiresAt > Date.now());
  return signedIn ? ARGO_SIGNED_IN_DEFAULT_MODEL : ARGO_DEFAULT_MODEL;
}
