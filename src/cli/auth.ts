/**
 * auth-cmd — `argonaut auth login|logout|list`.
 *
 * Credentials live in the keychain, never in config files:
 *   - `argonaut` / `provider:<id>`  → raw API key
 *   - `argonaut` / `oauth:<id>`     → JSON OAuth token bundle
 *
 * Providers that speak the OAuth 2.0 device-authorization grant (RFC 8628) are
 * logged in interactively: we print the verification URI + user code, then poll
 * the token endpoint until the user approves. Everything else falls back to an
 * API-key prompt. `list` only ever reports the *method* (oauth / api-key /
 * local), never the secret itself.
 *
 * The module is deliberately injectable (keychain, io, fetch, clock, sleep) so
 * tests can run fully offline and deterministically.
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { ArgoError, Codes } from '../core/errors';
import { resolvePaths } from '../lib/paths';

/** Structural subset of `core/keychain.Keychain` — keeps this module decoupled. */
export interface AuthKeychain {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

export interface AuthIO {
  out(line: string): void;
  err(line: string): void;
  prompt(question: string): Promise<string>;
}

interface FetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<FetchResponse>;

export interface AuthOptions {
  keychain?: AuthKeychain;
  io?: AuthIO;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Safety valve for the device-flow poll loop (default 120). */
  maxPolls?: number;
}

const SERVICE = 'argonaut';

interface DeviceFlowSpec {
  clientId: string;
  deviceEndpoint: string;
  tokenEndpoint: string;
  scope?: string;
  /** Env var that can override the baked-in client id. */
  clientIdEnv?: string;
}

/** Providers with a device-authorization endpoint. */
const DEVICE_FLOWS: Record<string, DeviceFlowSpec> = {
  anthropic: {
    clientId: 'argonaut-cli',
    clientIdEnv: 'ANTHROPIC_OAUTH_CLIENT_ID',
    deviceEndpoint: 'https://console.anthropic.com/v1/oauth/device/code',
    tokenEndpoint: 'https://console.anthropic.com/v1/oauth/token',
    scope: 'org:create_api_key user:profile',
  },
  google: {
    clientId: 'argonaut-cli.apps.googleusercontent.com',
    clientIdEnv: 'GOOGLE_OAUTH_CLIENT_ID',
    deviceEndpoint: 'https://oauth2.googleapis.com/device/code',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/generative-language',
  },
  github: {
    clientId: 'argonaut-cli',
    clientIdEnv: 'GITHUB_OAUTH_CLIENT_ID',
    deviceEndpoint: 'https://github.com/login/device/code',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    scope: 'read:user',
  },
};

/** Providers authenticated with a plain API key. */
const API_KEY_PROVIDERS = [
  'openai',
  'openrouter',
  'azure',
  'bedrock',
  'vertex',
  'groq',
  'mistral',
  'xai',
  'deepseek',
] as const;

/** Providers that need no credentials at all. */
const LOCAL_PROVIDERS = ['ollama', 'lmstudio', 'vllm'] as const;

/** Display names used in prompts / messages. */
const DISPLAY_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  google: 'Google',
  azure: 'Azure OpenAI',
  bedrock: 'Amazon Bedrock',
  vertex: 'Google Vertex',
  github: 'GitHub',
  groq: 'Groq',
  mistral: 'Mistral',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  vllm: 'vLLM',
};

const KNOWN_PROVIDERS: string[] = [
  ...Object.keys(DEVICE_FLOWS),
  ...API_KEY_PROVIDERS,
  ...LOCAL_PROVIDERS,
];

function displayName(provider: string): string {
  return DISPLAY_NAMES[provider] ?? provider;
}

function apiKeyAccount(provider: string): string {
  return `provider:${provider}`;
}

function oauthAccount(provider: string): string {
  return `oauth:${provider}`;
}

function normalizeProvider(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isKnownProvider(provider: string): boolean {
  return KNOWN_PROVIDERS.includes(provider);
}

/* ------------------------------------------------------------------ */
/* Default IO                                                          */
/* ------------------------------------------------------------------ */

function defaultIO(): AuthIO {
  return {
    out(line: string) {
      process.stdout.write(`${line}\n`);
    },
    err(line: string) {
      process.stderr.write(`${line}\n`);
    },
    async prompt(question: string): Promise<string> {
      process.stdout.write(question);
      const reader = Bun.stdin.stream().getReader();
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += new TextDecoder().decode(value, { stream: true });
          const nl = buffer.indexOf('\n');
          if (nl >= 0) return buffer.slice(0, nl).replace(/\r$/, '');
        }
      } finally {
        reader.releaseLock();
      }
      return buffer.replace(/\r$/, '');
    },
  };
}

/* ------------------------------------------------------------------ */
/* Keychain resolution (core/keychain may not be built yet)            */
/* ------------------------------------------------------------------ */

interface StoredSecrets {
  [account: string]: string;
}

/**
 * Minimal file-backed keychain used only when `core/keychain` is unavailable.
 * The file is created with 0600 permissions and lives in the data dir.
 */
function fileKeychain(env: NodeJS.ProcessEnv): AuthKeychain {
  const file = path.join(resolvePaths(env).data, 'auth-fallback.json');

  async function load(): Promise<StoredSecrets> {
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: StoredSecrets = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') out[k] = v;
        }
        return out;
      }
    } catch {
      /* missing or corrupt → start empty */
    }
    return {};
  }

  async function save(data: StoredSecrets): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await chmod(file, 0o600).catch(() => undefined);
  }

  return {
    async get(_service, account) {
      const data = await load();
      return data[account] ?? null;
    },
    async set(_service, account, secret) {
      const data = await load();
      data[account] = secret;
      await save(data);
    },
    async delete(_service, account) {
      const data = await load();
      if (account in data) {
        delete data[account];
        await save(data);
      }
    },
  };
}

async function resolveKeychain(opts: AuthOptions): Promise<AuthKeychain> {
  if (opts.keychain) return opts.keychain;
  try {
    // Indirection keeps this module compilable before core/keychain lands.
    const spec = '../core/keychain';
    const mod = (await import(spec)) as { getKeychain?: () => AuthKeychain };
    if (typeof mod.getKeychain === 'function') return mod.getKeychain();
  } catch {
    /* module not present yet — fall through to the file-backed store */
  }
  return fileKeychain(opts.env ?? process.env);
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function defaultFetch(): FetchLike {
  return (url, init) => fetch(url, init) as unknown as Promise<FetchResponse>;
}

async function readJson(res: FetchResponse): Promise<Record<string, unknown>> {
  try {
    const body = await res.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  return {};
}

function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

const FORM_HEADERS = {
  'content-type': 'application/x-www-form-urlencoded',
  accept: 'application/json',
};

/* ------------------------------------------------------------------ */
/* Device flow                                                         */
/* ------------------------------------------------------------------ */

interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSec: number;
  expiresInSec?: number;
}

interface OAuthToken {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

async function requestDeviceCode(
  spec: DeviceFlowSpec,
  clientId: string,
  doFetch: FetchLike,
): Promise<DeviceCode> {
  const res = await doFetch(spec.deviceEndpoint, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: formBody({ client_id: clientId, ...(spec.scope ? { scope: spec.scope } : {}) }),
  });
  const body = await readJson(res);
  if (!res.ok) {
    const detail = str(body.error_description) ?? str(body.error) ?? `HTTP ${res.status}`;
    throw new ArgoError(Codes.ProviderAuth, `device authorization request failed: ${detail}`);
  }
  const deviceCode = str(body.device_code);
  const userCode = str(body.user_code);
  const verificationUri = str(body.verification_uri) ?? str(body.verification_url);
  if (!deviceCode || !userCode || !verificationUri) {
    throw new ArgoError(
      Codes.ProviderAuth,
      'device authorization response missing device_code/user_code/verification_uri',
    );
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalSec: Math.max(1, num(body.interval) ?? 5),
    expiresInSec: num(body.expires_in),
  };
}

async function pollForToken(
  spec: DeviceFlowSpec,
  clientId: string,
  device: DeviceCode,
  doFetch: FetchLike,
  sleep: (ms: number) => Promise<void>,
  maxPolls: number,
): Promise<OAuthToken> {
  let intervalSec = device.intervalSec;
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    await sleep(intervalSec * 1000);
    const res = await doFetch(spec.tokenEndpoint, {
      method: 'POST',
      headers: FORM_HEADERS,
      body: formBody({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.deviceCode,
        client_id: clientId,
      }),
    });
    const body = await readJson(res);

    const accessToken = str(body.access_token);
    if (accessToken) {
      return {
        access_token: accessToken,
        refresh_token: str(body.refresh_token),
        token_type: str(body.token_type),
        scope: str(body.scope),
        expires_in: num(body.expires_in),
      };
    }

    const error = str(body.error);
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      intervalSec += 5;
      continue;
    }
    if (error === 'expired_token') {
      throw new ArgoError(Codes.ProviderAuth, 'device code expired before authorization completed');
    }
    if (error === 'access_denied') {
      throw new ArgoError(Codes.ProviderAuth, 'authorization was denied');
    }
    if (error) {
      const detail = str(body.error_description) ?? error;
      throw new ArgoError(Codes.ProviderAuth, `token request failed: ${detail}`);
    }
    if (!res.ok) {
      throw new ArgoError(Codes.ProviderAuth, `token endpoint returned HTTP ${res.status}`);
    }
    throw new ArgoError(Codes.ProviderAuth, 'token endpoint returned an unexpected response');
  }
  throw new ArgoError(Codes.ProviderAuth, 'timed out waiting for authorization');
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

async function login(
  providerArg: string | undefined,
  keychain: AuthKeychain,
  io: AuthIO,
  opts: AuthOptions,
): Promise<number> {
  let provider = normalizeProvider(providerArg);
  if (!provider) {
    io.out(`Available providers: ${KNOWN_PROVIDERS.join(', ')}`);
    provider = normalizeProvider(await io.prompt('Provider: '));
  }
  if (!provider) {
    io.err('error: no provider given');
    return 1;
  }
  if (!isKnownProvider(provider)) {
    io.err(`error: unknown provider "${provider}" (known: ${KNOWN_PROVIDERS.join(', ')})`);
    return 1;
  }

  if ((LOCAL_PROVIDERS as readonly string[]).includes(provider)) {
    io.out(`${displayName(provider)} runs locally and needs no credentials.`);
    return 0;
  }

  const spec = DEVICE_FLOWS[provider];
  if (spec) {
    const env = opts.env ?? process.env;
    const clientId = (spec.clientIdEnv ? env[spec.clientIdEnv] : undefined) ?? spec.clientId;
    const doFetch = opts.fetch ?? defaultFetch();
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = opts.now ?? Date.now;

    const device = await requestDeviceCode(spec, clientId, doFetch);
    io.out(`To authorize ${displayName(provider)}, open ${device.verificationUri}`);
    io.out(`and enter the code: ${device.userCode}`);
    io.out('Waiting for authorization...');

    const token = await pollForToken(
      spec,
      clientId,
      device,
      doFetch,
      sleep,
      opts.maxPolls ?? 120,
    );

    const bundle: Record<string, unknown> = {
      access_token: token.access_token,
      token_type: token.token_type ?? 'Bearer',
      obtained_at: now(),
    };
    if (token.refresh_token) bundle.refresh_token = token.refresh_token;
    if (token.scope) bundle.scope = token.scope;
    if (token.expires_in !== undefined) bundle.expires_at = now() + token.expires_in * 1000;

    await keychain.set(SERVICE, oauthAccount(provider), JSON.stringify(bundle));
    // An OAuth login supersedes any stale API key for the same provider.
    await keychain.delete(SERVICE, apiKeyAccount(provider));

    const expiry =
      typeof bundle.expires_at === 'number'
        ? ` (expires ${new Date(bundle.expires_at).toISOString()})`
        : '';
    io.out(`Logged in to ${displayName(provider)} via OAuth${expiry}.`);
    return 0;
  }

  const key = (await io.prompt(`Paste your ${displayName(provider)} API key: `)).trim();
  if (key.length === 0) {
    io.err('error: empty API key, nothing stored');
    return 1;
  }
  await keychain.set(SERVICE, apiKeyAccount(provider), key);
  await keychain.delete(SERVICE, oauthAccount(provider));
  io.out(`Logged in to ${displayName(provider)} via API key.`);
  return 0;
}

async function logout(
  providerArg: string | undefined,
  keychain: AuthKeychain,
  io: AuthIO,
): Promise<number> {
  const provider = normalizeProvider(providerArg);
  if (!provider) {
    io.err('error: logout requires a provider (e.g. `argonaut auth logout anthropic`)');
    return 1;
  }
  if (!isKnownProvider(provider)) {
    io.err(`error: unknown provider "${provider}" (known: ${KNOWN_PROVIDERS.join(', ')})`);
    return 1;
  }

  const hadKey = (await keychain.get(SERVICE, apiKeyAccount(provider))) !== null;
  const hadOauth = (await keychain.get(SERVICE, oauthAccount(provider))) !== null;
  await keychain.delete(SERVICE, apiKeyAccount(provider));
  await keychain.delete(SERVICE, oauthAccount(provider));

  if (hadKey || hadOauth) {
    io.out(`Logged out of ${displayName(provider)}.`);
  } else {
    io.out(`No stored credentials for ${displayName(provider)}.`);
  }
  return 0;
}

async function list(keychain: AuthKeychain, io: AuthIO): Promise<number> {
  const rows: Array<{ provider: string; method: string }> = [];
  for (const provider of KNOWN_PROVIDERS) {
    if ((LOCAL_PROVIDERS as readonly string[]).includes(provider)) {
      rows.push({ provider, method: 'local' });
      continue;
    }
    if ((await keychain.get(SERVICE, oauthAccount(provider))) !== null) {
      rows.push({ provider, method: 'oauth' });
      continue;
    }
    if ((await keychain.get(SERVICE, apiKeyAccount(provider))) !== null) {
      rows.push({ provider, method: 'api-key' });
      continue;
    }
    rows.push({ provider, method: 'none' });
  }

  const width = rows.reduce((max, r) => Math.max(max, r.provider.length), 0);
  for (const row of rows) {
    io.out(`${row.provider.padEnd(width)}  ${row.method}`);
  }
  return 0;
}

/**
 * Entry point for `argonaut auth <sub> [provider]`.
 *
 * @returns process exit code: 0 on success, 1 on failure.
 */
export async function authMain(
  sub: 'login' | 'logout' | 'list',
  provider?: string,
  opts: AuthOptions = {},
): Promise<number> {
  const io = opts.io ?? defaultIO();
  try {
    const keychain = await resolveKeychain(opts);
    switch (sub) {
      case 'login':
        return await login(provider, keychain, io, opts);
      case 'logout':
        return await logout(provider, keychain, io);
      case 'list':
        return await list(keychain, io);
      default:
        io.err(`error: unknown auth subcommand "${String(sub)}" (expected login|logout|list)`);
        return 1;
    }
  } catch (err) {
    if (err instanceof ArgoError) {
      io.err(`error: ${err.message}`);
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.err(`error: ${message}`);
    return 1;
  }
}
