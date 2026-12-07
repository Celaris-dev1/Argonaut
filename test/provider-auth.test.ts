import { describe, expect, test } from 'bun:test';
import {
  KEYCHAIN_SERVICE,
  deleteApiKey,
  deleteToken,
  envVarsFor,
  isTokenFresh,
  loadToken,
  oauthAccount,
  pollForToken,
  requireApiKey,
  resolveApiKey,
  runDeviceFlow,
  startDeviceFlow,
  storeApiKey,
  storeToken,
  type DeviceAuthorization,
  type DeviceFlowConfig,
  type DeviceFlowTransport,
  type KeychainLike,
  type TokenSet,
} from '../src/providers/auth';
import { ArgoError, Codes } from '../src/core/errors';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class MemoryKeychain implements KeychainLike {
  private map = new Map<string, string>();
  public gets = 0;
  public failGet = false;

  private k(service: string, account: string) {
    return `${service}\u0000${account}`;
  }
  async get(service: string, account: string): Promise<string | null> {
    this.gets += 1;
    if (this.failGet) throw new Error('keychain unavailable');
    return this.map.get(this.k(service, account)) ?? null;
  }
  async set(service: string, account: string, secret: string): Promise<void> {
    this.map.set(this.k(service, account), secret);
  }
  async delete(service: string, account: string): Promise<void> {
    this.map.delete(this.k(service, account));
  }
}

const CFG: DeviceFlowConfig = {
  deviceAuthorizationUrl: 'https://auth.test/device',
  tokenUrl: 'https://auth.test/token',
  clientId: 'client-123',
  scope: 'read write',
};

/** Scripted transport: each call pops the next response. */
class ScriptedTransport implements DeviceFlowTransport {
  public calls: Array<{ url: string; form: Record<string, string> }> = [];
  constructor(private responses: Array<{ status: number; body: unknown }>) {}
  async postForm(url: string, form: Record<string, string>, signal: AbortSignal) {
    if (signal.aborted) throw new ArgoError(Codes.Abort, 'aborted');
    this.calls.push({ url, form });
    const next = this.responses.shift();
    if (!next) throw new Error('ScriptedTransport ran out of responses');
    return next;
  }
}

function authResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: {
      device_code: 'dev-abc',
      user_code: 'ABCD-1234',
      verification_uri: 'https://auth.test/activate',
      verification_uri_complete: 'https://auth.test/activate?code=ABCD-1234',
      expires_in: 900,
      interval: 1,
      ...overrides,
    },
  };
}

function tokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: {
      access_token: 'tok-xyz',
      token_type: 'Bearer',
      refresh_token: 'ref-123',
      expires_in: 3600,
      scope: 'read write',
      ...overrides,
    },
  };
}

const noopSignal = () => new AbortController().signal;

// ---------------------------------------------------------------------------
// API key resolution
// ---------------------------------------------------------------------------

describe('envVarsFor', () => {
  test('returns known provider vars in priority order', () => {
    expect(envVarsFor('anthropic')[0]).toBe('ANTHROPIC_API_KEY');
    expect(envVarsFor('openai')).toContain('OPENAI_API_KEY');
    expect(envVarsFor('google')).toContain('GEMINI_API_KEY');
  });

  test('derives a generic var for unknown providers', () => {
    expect(envVarsFor('my-provider')).toEqual(['MY_PROVIDER_API_KEY', 'ARGO_MY_PROVIDER_API_KEY']);
  });

  test('local providers have no env vars', () => {
    expect(envVarsFor('ollama')).toEqual([]);
  });
});

describe('resolveApiKey', () => {
  test('prefers the keychain over env and config', async () => {
    const kc = new MemoryKeychain();
    await kc.set(KEYCHAIN_SERVICE, 'anthropic', 'from-keychain');
    const resolved = await resolveApiKey({
      provider: 'anthropic',
      keychain: kc,
      env: { ANTHROPIC_API_KEY: 'from-env' },
      configValue: 'from-config',
    });
    expect(resolved).toEqual({ key: 'from-keychain', source: 'keychain' });
  });

  test('falls back to env when keychain is empty', async () => {
    const kc = new MemoryKeychain();
    const resolved = await resolveApiKey({
      provider: 'openai',
      keychain: kc,
      env: { OPENAI_API_KEY: 'from-env' },
      configValue: 'from-config',
    });
    expect(resolved).toEqual({ key: 'from-env', source: 'env', envVar: 'OPENAI_API_KEY' });
  });

  test('falls back to config when keychain and env are empty', async () => {
    const resolved = await resolveApiKey({
      provider: 'openai',
      keychain: new MemoryKeychain(),
      env: {},
      configValue: 'from-config',
    });
    expect(resolved).toEqual({ key: 'from-config', source: 'config' });
  });

  test('returns null when nothing is available', async () => {
    const resolved = await resolveApiKey({ provider: 'openai', keychain: new MemoryKeychain(), env: {} });
    expect(resolved).toBeNull();
  });

  test('ignores blank and whitespace-only values', async () => {
    const kc = new MemoryKeychain();
    await kc.set(KEYCHAIN_SERVICE, 'openai', '   ');
    const resolved = await resolveApiKey({
      provider: 'openai',
      keychain: kc,
      env: { OPENAI_API_KEY: '  ' },
      configValue: '  ',
    });
    expect(resolved).toBeNull();
  });

  test('trims surrounding whitespace from the resolved key', async () => {
    const resolved = await resolveApiKey({
      provider: 'openai',
      env: { OPENAI_API_KEY: '  sk-test  ' },
    });
    expect(resolved?.key).toBe('sk-test');
  });

  test('treats a throwing keychain as a miss', async () => {
    const kc = new MemoryKeychain();
    kc.failGet = true;
    const resolved = await resolveApiKey({
      provider: 'openai',
      keychain: kc,
      env: { OPENAI_API_KEY: 'from-env' },
    });
    expect(resolved).toEqual({ key: 'from-env', source: 'env', envVar: 'OPENAI_API_KEY' });
  });

  test('honours explicit envVars override', async () => {
    const resolved = await resolveApiKey({
      provider: 'custom',
      env: { MY_KEY: 'v' },
      envVars: ['MY_KEY'],
    });
    expect(resolved).toEqual({ key: 'v', source: 'env', envVar: 'MY_KEY' });
  });
});

describe('requireApiKey', () => {
  test('returns the resolved key', async () => {
    const resolved = await requireApiKey({ provider: 'openai', env: { OPENAI_API_KEY: 'k' } });
    expect(resolved.key).toBe('k');
  });

  test('throws ProviderAuth with a helpful message when missing', async () => {
    let err: unknown;
    try {
      await requireApiKey({ provider: 'openai', env: {} });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe(Codes.ProviderAuth);
    expect((err as ArgoError).message).toContain('OPENAI_API_KEY');
    expect((err as ArgoError).message).toContain('argonaut auth login openai');
  });
});

describe('storeApiKey / deleteApiKey', () => {
  test('round-trips through the keychain', async () => {
    const kc = new MemoryKeychain();
    await storeApiKey(kc, 'anthropic', '  sk-ant  ');
    expect(await kc.get(KEYCHAIN_SERVICE, 'provider:anthropic')).toBe('sk-ant');
    await deleteApiKey(kc, 'anthropic');
    expect(await kc.get(KEYCHAIN_SERVICE, 'provider:anthropic')).toBeNull();
  });

  test('rejects empty keys', async () => {
    const kc = new MemoryKeychain();
    await expect(storeApiKey(kc, 'anthropic', '   ')).rejects.toBeInstanceOf(ArgoError);
  });

  test('deleting a missing key is a no-op', async () => {
    await expect(deleteApiKey(new MemoryKeychain(), 'nope')).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Device flow: start
// ---------------------------------------------------------------------------

describe('startDeviceFlow', () => {
  test('parses a well-formed authorization response', async () => {
    const t = new ScriptedTransport([authResponse()]);
    const auth = await startDeviceFlow(CFG, t, noopSignal());
    expect(auth).toEqual({
      deviceCode: 'dev-abc',
      userCode: 'ABCD-1234',
      verificationUri: 'https://auth.test/activate',
      verificationUriComplete: 'https://auth.test/activate?code=ABCD-1234',
      expiresIn: 900,
      interval: 1,
    });
  });

  test('sends client_id, scope and extra params', async () => {
    const t = new ScriptedTransport([authResponse()]);
    await startDeviceFlow({ ...CFG, extraParams: { audience: 'api' } }, t, noopSignal());
    expect(t.calls[0]!.url).toBe(CFG.deviceAuthorizationUrl);
    expect(t.calls[0]!.form).toEqual({ client_id: 'client-123', audience: 'api', scope: 'read write' });
  });

  test('accepts the legacy verification_url field', async () => {
    const t = new ScriptedTransport([
      { status: 200, body: { device_code: 'd', user_code: 'u', verification_url: 'https://x/act', expires_in: 60, interval: 2 } },
    ]);
    const auth = await startDeviceFlow(CFG, t, noopSignal());
    expect(auth.verificationUri).toBe('https://x/act');
  });

  test('defaults interval and expiry when omitted', async () => {
    const t = new ScriptedTransport([
      { status: 200, body: { device_code: 'd', user_code: 'u', verification_uri: 'https://x' } },
    ]);
    const auth = await startDeviceFlow(CFG, t, noopSignal());
    expect(auth.expiresIn).toBe(900);
    expect(auth.interval).toBe(5);
  });

  test('throws ProviderAuth on a non-2xx response', async () => {
    const t = new ScriptedTransport([{ status: 400, body: { error: 'invalid_client', error_description: 'bad client' } }]);
    await expect(startDeviceFlow(CFG, t, noopSignal())).rejects.toMatchObject({
      code: Codes.ProviderAuth,
      message: expect.stringContaining('bad client'),
    });
  });

  test('throws ProviderAuth when required fields are missing', async () => {
    const t = new ScriptedTransport([{ status: 200, body: { device_code: 'd' } }]);
    await expect(startDeviceFlow(CFG, t, noopSignal())).rejects.toMatchObject({ code: Codes.ProviderAuth });
  });
});

// ---------------------------------------------------------------------------
// Device flow: poll
// ---------------------------------------------------------------------------

describe('pollForToken', () => {
  const auth: DeviceAuthorization = {
    deviceCode: 'dev-abc',
    userCode: 'ABCD-1234',
    verificationUri: 'https://auth.test/activate',
    expiresIn: 900,
    interval: 1,
  };

  test('returns a token on the first successful poll', async () => {
    const t = new ScriptedTransport([tokenResponse()]);
    const token = await pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 });
    expect(token.accessToken).toBe('tok-xyz');
    expect(token.tokenType).toBe('Bearer');
    expect(token.refreshToken).toBe('ref-123');
    expect(token.expiresIn).toBe(3600);
    expect(token.scope).toBe('read write');
    expect(token.expiresAt).toBeGreaterThan(Date.now());
  });

  test('sends the correct grant_type and device_code', async () => {
    const t = new ScriptedTransport([tokenResponse()]);
    await pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 });
    expect(t.calls[0]!.url).toBe(CFG.tokenUrl);
    expect(t.calls[0]!.form).toEqual({
      client_id: 'client-123',
      device_code: 'dev-abc',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
  });

  test('retries through authorization_pending until approved', async () => {
    const t = new ScriptedTransport([
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 400, body: { error: 'authorization_pending' } },
      tokenResponse(),
    ]);
    const pending: number[] = [];
    const token = await pollForToken(CFG, t, auth, noopSignal(), {
      interval: 0.001,
      onPending: (n) => pending.push(n),
    });
    expect(token.accessToken).toBe('tok-xyz');
    expect(pending).toEqual([1, 2]);
    expect(t.calls).toHaveLength(3);
  });

  test('increases the interval on slow_down', async () => {
    const t = new ScriptedTransport([
      { status: 400, body: { error: 'slow_down' } },
      tokenResponse(),
    ]);
    const start = Date.now();
    const token = await pollForToken(CFG, t, auth, noopSignal(), {
      interval: 0.001,
      slowDownIncrementMs: 40,
    });
    expect(token.accessToken).toBe('tok-xyz');
    // slow_down adds the increment to the interval; the second poll must wait.
    expect(Date.now() - start).toBeGreaterThanOrEqual(35);
  });

  test('throws ProviderAuth on access_denied', async () => {
    const t = new ScriptedTransport([{ status: 400, body: { error: 'access_denied' } }]);
    await expect(pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 })).rejects.toMatchObject({
      code: Codes.ProviderAuth,
      message: expect.stringContaining('denied'),
    });
  });

  test('throws ProviderAuth on expired_token', async () => {
    const t = new ScriptedTransport([{ status: 400, body: { error: 'expired_token' } }]);
    await expect(pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 })).rejects.toMatchObject({
      code: Codes.ProviderAuth,
    });
  });

  test('throws ProviderAuth on an unknown error', async () => {
    const t = new ScriptedTransport([{ status: 500, body: { error: 'server_error', error_description: 'boom' } }]);
    await expect(pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 })).rejects.toMatchObject({
      code: Codes.ProviderAuth,
      message: expect.stringContaining('boom'),
    });
  });

  test('throws ProviderAuth when the token response lacks access_token', async () => {
    const t = new ScriptedTransport([{ status: 200, body: { token_type: 'Bearer' } }]);
    await expect(pollForToken(CFG, t, auth, noopSignal(), { interval: 0.001 })).rejects.toMatchObject({
      code: Codes.ProviderAuth,
    });
  });

  test('expires using the injected clock', async () => {
    let clock = 1_000_000;
    const t = new ScriptedTransport([
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 400, body: { error: 'authorization_pending' } },
    ]);
    // Each poll advances the clock past the deadline.
    const now = () => {
      clock += 10_000;
      return clock;
    };
    await expect(
      pollForToken(CFG, t, { ...auth, expiresIn: 5 }, noopSignal(), { interval: 0.001, now }),
    ).rejects.toMatchObject({ code: Codes.ProviderAuth, message: expect.stringContaining('expired') });
  });

  test('honours an already-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    const t = new ScriptedTransport([tokenResponse()]);
    await expect(pollForToken(CFG, t, auth, ac.signal, { interval: 0.001 })).rejects.toMatchObject({
      code: Codes.Abort,
    });
    expect(t.calls).toHaveLength(0);
  });

  test('aborts while sleeping between polls', async () => {
    const ac = new AbortController();
    const t = new ScriptedTransport([{ status: 400, body: { error: 'authorization_pending' } }]);
    const promise = pollForToken(CFG, t, auth, ac.signal, { interval: 5 });
    setTimeout(() => ac.abort(), 20);
    await expect(promise).rejects.toMatchObject({ code: Codes.Abort });
  });
});

// ---------------------------------------------------------------------------
// runDeviceFlow convenience wrapper
// ---------------------------------------------------------------------------

describe('runDeviceFlow', () => {
  test('starts, surfaces the authorization, then polls to a token', async () => {
    const t = new ScriptedTransport([authResponse(), tokenResponse()]);
    let shown: DeviceAuthorization | undefined;
    const token = await runDeviceFlow(CFG, t, noopSignal(), (a) => {
      shown = a;
    }, { interval: 0.001 });
    expect(shown?.userCode).toBe('ABCD-1234');
    expect(token.accessToken).toBe('tok-xyz');
    expect(t.calls).toHaveLength(2);
  });

  test('awaits an async onAuthorize callback before polling', async () => {
    const t = new ScriptedTransport([authResponse(), tokenResponse()]);
    const order: string[] = [];
    await runDeviceFlow(CFG, t, noopSignal(), async () => {
      await Promise.resolve();
      order.push('authorize');
    }, { interval: 0.001 });
    order.push('done');
    expect(order).toEqual(['authorize', 'done']);
  });
});

// ---------------------------------------------------------------------------
// Token persistence
// ---------------------------------------------------------------------------

describe('token persistence', () => {
  const token: TokenSet = {
    accessToken: 'tok-xyz',
    tokenType: 'Bearer',
    refreshToken: 'ref-123',
    expiresIn: 3600,
    expiresAt: Date.now() + 3_600_000,
    scope: 'read',
  };

  test('oauthAccount is distinct from the plain provider account', () => {
    expect(oauthAccount('anthropic')).toBe('oauth:anthropic');
    expect(oauthAccount('anthropic')).not.toBe('anthropic');
  });

  test('round-trips a token set', async () => {
    const kc = new MemoryKeychain();
    await storeToken(kc, 'anthropic', token);
    expect(await loadToken(kc, 'anthropic')).toEqual(token);
  });

  test('returns null when no token is stored', async () => {
    expect(await loadToken(new MemoryKeychain(), 'anthropic')).toBeNull();
  });

  test('returns null for corrupt JSON', async () => {
    const kc = new MemoryKeychain();
    await kc.set(KEYCHAIN_SERVICE, oauthAccount('anthropic'), '{not json');
    expect(await loadToken(kc, 'anthropic')).toBeNull();
  });

  test('returns null when accessToken is missing', async () => {
    const kc = new MemoryKeychain();
    await kc.set(KEYCHAIN_SERVICE, oauthAccount('anthropic'), JSON.stringify({ tokenType: 'Bearer' }));
    expect(await loadToken(kc, 'anthropic')).toBeNull();
  });

  test('returns null when the keychain throws', async () => {
    const kc = new MemoryKeychain();
    kc.failGet = true;
    expect(await loadToken(kc, 'anthropic')).toBeNull();
  });

  test('deleteToken removes the stored token', async () => {
    const kc = new MemoryKeychain();
    await storeToken(kc, 'anthropic', token);
    await deleteToken(kc, 'anthropic');
    expect(await loadToken(kc, 'anthropic')).toBeNull();
  });
});

describe('isTokenFresh', () => {
  const now = 1_000_000;

  test('false for null', () => {
    expect(isTokenFresh(null, now)).toBe(false);
  });

  test('true when there is no expiry', () => {
    expect(isTokenFresh({ accessToken: 'a', tokenType: 'Bearer' }, now)).toBe(true);
  });

  test('true when expiry is comfortably in the future', () => {
    expect(isTokenFresh({ accessToken: 'a', tokenType: 'Bearer', expiresAt: now + 120_000 }, now)).toBe(true);
  });

  test('false when inside the skew window', () => {
    expect(isTokenFresh({ accessToken: 'a', tokenType: 'Bearer', expiresAt: now + 30_000 }, now)).toBe(false);
  });

  test('false when already expired', () => {
    expect(isTokenFresh({ accessToken: 'a', tokenType: 'Bearer', expiresAt: now - 1 }, now)).toBe(false);
  });

  test('respects a custom skew', () => {
    const t: TokenSet = { accessToken: 'a', tokenType: 'Bearer', expiresAt: now + 30_000 };
    expect(isTokenFresh(t, now, 0)).toBe(true);
    expect(isTokenFresh(t, now, 60_000)).toBe(false);
  });
});
