/**
 * Argo provider and sign-in, offline against the loopback stub. Covers the device
 * flow, the signed chat request (verified the way the server does), the failure
 * rules (401, 429, 403 blocked, 503), token refresh and the default model.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileMode } from './file-mode.ts';

import { factory as argoFactory, ARGO_BLOCKED, busyWait, ARGO_RATE_LIMITED, defaultModelSpec, deviceIdFor, loadSignIn, parseExpiry, requestSignature, saveSignIn, serverMessage } from '../src/providers/argo';
import { getKeychain } from '../src/core/keychain';
import { HttpClient } from '../src/lib/http';
import { loginMain } from '../src/cli/login';
import { VERSION } from '../src/lib/version';
import { ArgoError, Codes } from '../src/core/errors';
import type { PromptRequest, StreamDelta, ProviderCtx } from '../src/providers/interface';
import type { LoadedConfig } from '../src/config/loader';
import { startArgoStub, STUB_SIGNING_KEY } from '../src/testkit/argo-stub';
import type { ArgoStub } from '../src/testkit/argo-stub';
import type { Message, ModelInfo } from '../src/core/types';

let root: string;
let env: NodeJS.ProcessEnv;
let stub: ArgoStub | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-test-'));
  env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass', ARGONAUT_NO_BROWSER: '1' };
});

afterEach(async () => {
  stub?.close();
  stub = undefined;
  await rm(root, { recursive: true, force: true });
});

function ctxFor(config: Record<string, unknown> = {}): ProviderCtx {
  const loaded = { config, layers: [], invalidKeys: [] } as unknown as LoadedConfig;
  return {
    http: new HttpClient(),
    keychain: getKeychain(env),
    config: loaded,
    env,
  };
}

function prompt(overrides: Partial<PromptRequest> = {}): PromptRequest {
  const messages: Message[] = [
    { id: 'msg_1', sessionId: 'ses_argo', role: 'user', parts: [{ type: 'text', text: 'fix the bug' }], createdAt: 1 },
  ];
  return {
    model: 'nemotron-3-ultra-550b-a55b-uncensored:free',
    messages,
    system: ['be brief'],
    tools: [
      {
        name: 'edit',
        description: 'edit a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    signal: new AbortController().signal,
    sessionId: 'ses_argo',
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const d of stream) out.push(d);
  return out;
}

async function signIn(token = 'argo_token_1', expiresAt: number | null = Date.now() + 30 * 86_400_000): Promise<void> {
  await saveSignIn(getKeychain(env), { token, expiresAt, plan: 'pro' });
}

/* ------------------------------------------------------------------ */

describe('signature and identity', () => {
  test('the signature is HMAC-SHA256 over ts, device, session and the body hash', () => {
    const body = '{"model":"m","tools":[{"name":"edit"}]}';
    const ts = 1_780_000_000;
    const expected = createHmac('sha256', STUB_SIGNING_KEY)
      .update(`${ts}\n${'a'.repeat(32)}\nses_1\n${createHash('sha256').update(body).digest('hex')}`)
      .digest('hex');
    expect(requestSignature(ts, 'a'.repeat(32), 'ses_1', body)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  test('changing the body, session or timestamp changes the signature', () => {
    const base = requestSignature(1, 'a'.repeat(32), 'ses_1', '{}');
    expect(requestSignature(1, 'a'.repeat(32), 'ses_1', '{ }')).not.toBe(base);
    expect(requestSignature(1, 'a'.repeat(32), 'ses_2', '{}')).not.toBe(base);
    expect(requestSignature(2, 'a'.repeat(32), 'ses_1', '{}')).not.toBe(base);
  });

  test('the device id is 32 hex characters, stable across calls, and stored 0600', async () => {
    const dir = join(root, 'data');
    const first = await deviceIdFor(dir);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(await deviceIdFor(dir)).toBe(first);
    const mode = (await stat(join(dir, 'device-id'))).mode & 0o777;
    expect(mode).toBe(fileMode(0o600));
    expect((await readFile(join(dir, 'device-id'), 'utf8')).trim()).toBe(first);
  });

  test('expiry parses epoch seconds, epoch milliseconds and date strings', () => {
    expect(parseExpiry(1_800_000_000)).toBe(1_800_000_000_000);
    expect(parseExpiry(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(parseExpiry('2030-01-01T00:00:00Z')).toBe(Date.parse('2030-01-01T00:00:00Z'));
    expect(parseExpiry(undefined)).toBeNull();
  });

  test('server messages come from the error body', () => {
    expect(serverMessage('{"error":{"message":"Daily limit reached"}}')).toBe('Daily limit reached');
    expect(serverMessage('plain text')).toBe('plain text');
    expect(serverMessage('')).toBeUndefined();
  });
});

describe('argonaut login, whoami, logout', () => {
  test('login polls through a 428, saves the token and prints Signed in', async () => {
    stub = startArgoStub({ pendingPolls: 1 });
    env.ARGONAUT_BASE_URL = stub.url;
    const out: string[] = [];
    const err: string[] = [];
    const code = await loginMain('login', {
      env,
      keychain: getKeychain(env),
      io: { out: (s) => out.push(s), err: (s) => err.push(s) },
      sleep: async () => {},
      openBrowser: () => {},
    });
    expect(code).toBe(0);
    expect(err.join('')).toBe('');
    expect(out.join('')).toContain('ABCD-1234');
    expect(out.join('')).toContain('/device');
    expect(out.join('')).toContain('Signed in');
    const saved = await loadSignIn(getKeychain(env));
    expect(saved?.token).toBe('argo_token_1');
    expect(saved?.plan).toBe('pro');
    const polls = stub.records.filter((r) => r.path === '/cli/token');
    expect(polls.length).toBe(2);
  });

  test('the device endpoint gets the client, version and device fields', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    await loginMain('login', { env, keychain: getKeychain(env), io: { out() {}, err() {} }, sleep: async () => {}, openBrowser: () => {} });
    const device = stub.records.find((r) => r.path === '/cli/device');
    expect(device).toBeDefined();
    const body = JSON.parse(device!.body) as { client: string; version: string; device: string };
    expect(body.client).toBe('argonaut');
    expect(body.version).toBe(VERSION);
    expect(body.device).toMatch(/^[0-9a-f]{32}$/);
    expect(device!.headers['x-argonaut-device']).toBe(body.device);
  });

  test('an expired code tells the user and exits non-zero without saving', async () => {
    stub = startArgoStub({ expireCode: true });
    env.ARGONAUT_BASE_URL = stub.url;
    const err: string[] = [];
    const code = await loginMain('login', {
      env,
      keychain: getKeychain(env),
      io: { out() {}, err: (s) => err.push(s) },
      sleep: async () => {},
      openBrowser: () => {},
    });
    expect(code).toBe(1);
    expect(err.join('')).toContain('expired');
    expect(await loadSignIn(getKeychain(env))).toBeNull();
  });

  test('whoami prints the plan and limits; logout removes the token', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn('argo_token_1');
    const out: string[] = [];
    expect(await loginMain('whoami', { env, keychain: getKeychain(env), io: { out: (s) => out.push(s), err() {} } })).toBe(0);
    expect(out.join('')).toContain('plan: pro');
    expect(out.join('')).toContain('daily_messages');

    const quiet = { out() {}, err() {} };
    expect(await loginMain('logout', { env, keychain: getKeychain(env), io: quiet })).toBe(0);
    // Signed out is not an error: whoami shows the anon free plan.
    const anonOut: string[] = [];
    const anonErr: string[] = [];
    expect(await loginMain('whoami', { env, keychain: getKeychain(env), io: { out: (s) => anonOut.push(s), err: (s) => anonErr.push(s) } })).toBe(0);
    expect(anonErr.join('')).toBe('');
    expect(anonOut.join('')).toContain('plan: anon');
    expect(anonOut.join('')).toContain('qwen4-35b-a3b-abliterated');
    expect(anonOut.join('')).toContain('Qwen 10M/day, Sol 5M/day');
    expect(anonOut.join('')).toContain('10000000');
    expect(anonOut.join('')).toContain('5000000');
    const me = stub.records.filter((r) => r.path === '/cli/me');
    expect(me.at(-1)!.headers['authorization']).toBeUndefined();
    expect(me.at(-1)!.headers['x-argonaut-device']).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('argo provider requests', () => {
  test('a tool call then an answer streams through the signed chat endpoint', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const first = await collect(provider.stream(prompt()));
    expect(first.some((d) => d.type === 'tool_call_start' && d.name === 'read')).toBe(true);
    expect(first.at(-1)?.type).toBe('done');

    const toolResult = (callId: string): Message => ({
      id: `msg_${callId}`,
      sessionId: 'ses_argo',
      role: 'tool',
      parts: [{ type: 'tool_result', callId, output: { text: 'ok' }, isError: false }],
      createdAt: 2,
    });
    const second = await collect(provider.stream(prompt({ messages: [...prompt().messages, toolResult('call_read_1')] })));
    expect(second.some((d) => d.type === 'tool_call_start' && d.name === 'edit')).toBe(true);

    const third = await collect(provider.stream(prompt({ messages: [...prompt().messages, toolResult('call_read_1'), toolResult('call_edit_1')] })));
    expect(third.filter((d) => d.type === 'text').map((d) => d.text).join('')).toContain('Fixed add()');

    const chat = stub.records.filter((r) => r.path === '/v1/chat/completions');
    expect(chat.length).toBe(3);
    expect(chat.every((r) => r.verified)).toBe(true);
    expect(chat[0]!.headers['x-argonaut-session']).toBe('ses_argo');
    expect(chat[0]!.headers['x-argonaut-version']).toBe(VERSION);
    expect(chat[0]!.headers['authorization']).toBe('Bearer argo_token_1');
    expect(JSON.parse(chat[0]!.body).tools.length).toBe(1);
  });

  test('a request with no tools is refused before it is sent', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const err = await collect(provider.stream(prompt({ tools: [] }))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(stub.records.filter((r) => r.path === '/v1/chat/completions').length).toBe(0);
  });

  test('without a sign-in a non-anon model maps to free Qwen', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    const provider = argoFactory.create({}, ctxFor());
    // prompt() picks a non-anon model; anon maps it to Qwen client-side
    // instead of demanding a login.
    const deltas = await collect(provider.stream(prompt()));
    expect(deltas.at(-1)?.type).toBe('done');
    const chat = stub.records.filter((r) => r.path === '/v1/chat/completions');
    expect(chat.length).toBe(1);
    expect(chat[0]!.verified).toBe(true);
    expect(chat[0]!.headers['authorization']).toBe('Bearer argonaut-anon');
    expect(JSON.parse(chat[0]!.body).model).toBe('qwen4-35b-a3b-abliterated');
    expect(JSON.parse(chat[0]!.body).tools.length).toBe(1);
  });

  test('without a sign-in Sol, Astra and Symbiosis v2/Palamedes/Cerberus pass through unchanged', async () => {
    stub = startArgoStub();
    env.ARGONAUT_BASE_URL = stub.url;
    const provider = argoFactory.create({}, ctxFor());
    for (const model of ['gpt-6.1-sol', 'gpt-6-astra', 'aethos-symbiosis-v2', 'aethos-palamedes', 'aethos-cerberus', 'qwen4-35b-a3b-abliterated']) {
      const deltas = await collect(provider.stream(prompt({ model })));
      expect(deltas.at(-1)?.type).toBe('done');
    }
    const chat = stub.records.filter((r) => r.path === '/v1/chat/completions');
    expect(chat.map((r) => JSON.parse(r.body).model)).toEqual([
      'gpt-6.1-sol',
      'gpt-6-astra',
      'aethos-symbiosis-v2',
      'aethos-palamedes',
      'aethos-cerberus',
      'qwen4-35b-a3b-abliterated',
    ]);
    expect(chat.every((r) => r.headers['authorization'] === 'Bearer argonaut-anon')).toBe(true);
  });

  test('whoami anon fallback shows Qwen 10M/day and Sol 5M/day when the server is unreachable', async () => {
    env.ARGONAUT_BASE_URL = 'http://127.0.0.1:9';
    const out: string[] = [];
    expect(await loginMain('whoami', { env, keychain: getKeychain(env), io: { out: (s) => out.push(s), err() {} } })).toBe(0);
    expect(out.join('')).toContain('anon (free, no login)');
    expect(out.join('')).toContain('qwen_daily_tokens: 10000000');
    expect(out.join('')).toContain('sol_daily_tokens: 5000000');
    expect(out.join('')).toContain('symbiosis_palamedes_cerberus_daily_tokens: 10000000');
    expect(out.join('')).toContain('20M/day shared by Sol and the other free models');
  });

  test('a 401 says login unlocks more (not that it is required) and is not retried', async () => {
    stub = startArgoStub({ chat: 'unauthorized' });
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const err = (await collect(provider.stream(prompt())).catch((e: unknown) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ProviderAuth);
    expect(err.message).toContain('argonaut login');
    expect(err.message).toContain('unlock Scout (Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models), more models, cloud handoff and priority');
    expect(err.message).toContain('Qwen/Sol/Symbiosis v2/Palamedes/Cerberus without login');
    expect(stub.records.filter((r) => r.path === '/v1/chat/completions').length).toBe(1);
  });

  test('a 429 shows the server message and is final: one request, no retry', async () => {
    stub = startArgoStub({ chat: 'rate-limited' });
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const err = (await collect(provider.stream(prompt())).catch((e: unknown) => e)) as ArgoError;
    expect(err.code).toBe(ARGO_RATE_LIMITED);
    expect(err.message).toBe('Daily limit reached. Try again tomorrow.');
    expect(stub.records.filter((r) => r.path === '/v1/chat/completions').length).toBe(1);
  });

  test('a 403 that says blocked is shown and stops', async () => {
    stub = startArgoStub({ chat: 'blocked' });
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const err = (await collect(provider.stream(prompt())).catch((e: unknown) => e)) as ArgoError;
    expect(err.code).toBe(ARGO_BLOCKED);
    expect(err.message).toContain('blocked');
  });

  test('a 503 keeps its status so fallback can retry it', async () => {
    stub = startArgoStub({ chat: 'unavailable' });
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn();
    const provider = argoFactory.create({}, ctxFor());
    const deltas = await collect(provider.stream(prompt())).catch((e: unknown) => e);
    const status = (deltas as { status?: number }).status;
    expect(status).toBe(503);
  });

  test('a token expiring within a week is refreshed first and the new one is used and saved', async () => {
    stub = startArgoStub({ refreshedToken: 'argo_token_2' });
    env.ARGONAUT_BASE_URL = stub.url;
    await signIn('argo_token_1', Date.now() + 2 * 86_400_000);
    const provider = argoFactory.create({}, ctxFor());
    await collect(provider.stream(prompt()));
    const refresh = stub.records.find((r) => r.path === '/cli/refresh');
    expect(refresh?.headers['authorization']).toBe('Bearer argo_token_1');
    expect((await loadSignIn(getKeychain(env)))?.token).toBe('argo_token_2');
    const chat = stub.records.filter((r) => r.path === '/v1/chat/completions');
    expect(chat[0]!.headers['authorization']).toBe('Bearer argo_token_2');
    expect(chat[0]!.verified).toBe(true);
  });

  test('listModels returns the Argo catalog', async () => {
    const provider = argoFactory.create({}, ctxFor());
    const models: ModelInfo[] = await provider.listModels();
    expect(models.map((m) => m.id)[0]).toBe('nemotron-3-ultra-550b-a55b-uncensored:free');
    expect(models.every((m) => m.provider === 'argo')).toBe(true);
  });
});

describe('default model', () => {
  test('free anon Qwen is the default when no other provider is configured', async () => {
    const keychain = getKeychain(env);
    const spec = await defaultModelSpec({ config: {}, layers: [], invalidKeys: [] } as unknown as LoadedConfig, keychain, {});
    expect(spec).toBe('argo/qwen4-35b-a3b-abliterated');
  });

  test('signed in, the default is the unlocked signed-in model', async () => {
    await signIn();
    const keychain = getKeychain(env);
    const spec = await defaultModelSpec({ config: {}, layers: [], invalidKeys: [] } as unknown as LoadedConfig, keychain, {});
    expect(spec).toBe('argo/nemotron-3-ultra-550b-a55b-uncensored:free');
  });

  test('no default when a model or another provider is configured', async () => {
    const keychain = getKeychain(env);
    const withModel = { config: { model: 'x/y' }, layers: [], invalidKeys: [] } as unknown as LoadedConfig;
    expect(await defaultModelSpec(withModel, keychain, {})).toBeUndefined();
    const withProvider = { config: { providers: { openai: { apiKey: 'k' } } }, layers: [], invalidKeys: [] } as unknown as LoadedConfig;
    expect(await defaultModelSpec(withProvider, keychain, {})).toBeUndefined();
    expect(await defaultModelSpec({ config: {}, layers: [], invalidKeys: [] } as unknown as LoadedConfig, keychain, { ANTHROPIC_API_KEY: 'k' })).toBeUndefined();
  });
});

// keep the imports referenced for readers of the test
void readFile;
void saveSignIn;
void ArgoError;

describe('several requests at once', () => {
  /** Answers after a moment, counting how many requests overlap. */
  function slowServer() {
    const seen = { running: 0, most: 0 };
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        seen.running += 1;
        seen.most = Math.max(seen.most, seen.running);
        await Bun.sleep(30);
        seen.running -= 1;
        const chunk = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    env.ARGONAUT_BASE_URL = `http://127.0.0.1:${server.port}`;
    return { seen, stop: () => server.stop(true) };
  }
  const ask = (signal?: AbortSignal) => collect(argoFactory.create({}, ctxFor()).stream(prompt(signal ? { signal } : {})));

  test('signed out they take turns, and an interrupted one does not hold up the rest', async () => {
    const { seen, stop } = slowServer();
    try {
      const stopping = new AbortController();
      const first = ask();
      const interrupted = ask(stopping.signal).catch((err: Error) => err.name);
      const last = ask();
      stopping.abort();
      expect(await interrupted).toBe('AbortError');
      for (const answer of [await first, await last]) expect(answer.some((d) => d.type === 'text' && d.text === 'ok')).toBe(true);
      expect(seen.most).toBe(1);
    } finally {
      stop();
    }
  });

  test('signed in they run side by side', async () => {
    const { seen, stop } = slowServer();
    try {
      await signIn();
      await Promise.all([ask(), ask()]);
      expect(seen.most).toBe(2);
    } finally {
      stop();
    }
  });
});

test('the limit per minute is waited out; other limits end the request', async () => {
  const usual = busyWait.ms;
  busyWait.ms = 5;
  let message = 'Too many requests. Wait a minute and try again.';
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      requests += 1;
      if (requests < 3) return Response.json({ error: { message } }, { status: 429 });
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  env.ARGONAUT_BASE_URL = `http://127.0.0.1:${server.port}`;
  const ask = () => collect(argoFactory.create({}, ctxFor()).stream(prompt()));
  try {
    expect((await ask()).some((d) => d.type === 'text' && d.text === 'ok')).toBe(true);
    expect(requests).toBe(3);
    requests = 0;
    message = 'Another Argonaut run is already going on this device. Wait for it to finish.';
    await expect(ask()).rejects.toMatchObject({ code: ARGO_RATE_LIMITED });
    await Bun.sleep(30);
    expect(requests).toBe(1);
  } finally {
    busyWait.ms = usual;
    server.stop(true);
  }
});
