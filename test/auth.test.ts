import { describe, expect, test } from 'bun:test';

import { authMain, type AuthIO, type AuthKeychain } from '../src/cli/auth';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

class MemoryKeychain implements AuthKeychain {
  readonly store = new Map<string, string>();
  private key(service: string, account: string): string {
    return `${service}/${account}`;
  }
  async get(service: string, account: string): Promise<string | null> {
    return this.store.get(this.key(service, account)) ?? null;
  }
  async set(service: string, account: string, secret: string): Promise<void> {
    this.store.set(this.key(service, account), secret);
  }
  async delete(service: string, account: string): Promise<void> {
    this.store.delete(this.key(service, account));
  }
}

interface CapturedIO extends AuthIO {
  outLines: string[];
  errLines: string[];
  prompts: string[];
}

function makeIO(answers: string[] = []): CapturedIO {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const prompts: string[] = [];
  const queue = [...answers];
  return {
    outLines,
    errLines,
    prompts,
    out(line) {
      outLines.push(line);
    },
    err(line) {
      errLines.push(line);
    },
    async prompt(question) {
      prompts.push(question);
      const next = queue.shift();
      if (next === undefined) throw new Error(`unexpected prompt: ${question}`);
      return next;
    },
  };
}

interface Call {
  url: string;
  body: string;
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

/* ------------------------------------------------------------------ */
/* login — API key path                                                */
/* ------------------------------------------------------------------ */

describe('auth login (api key)', () => {
  test('stores the pasted key under provider:<id>', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO(['  sk-test-123  ']);

    const code = await authMain('login', 'openai', { keychain, io });

    expect(code).toBe(0);
    expect(await keychain.get('argonaut', 'provider:openai')).toBe('sk-test-123');
    expect(io.outLines.join('\n')).toContain('Logged in to OpenAI via API key.');
    expect(io.errLines).toEqual([]);
  });

  test('rejects an empty key without storing anything', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO(['   ']);

    const code = await authMain('login', 'openrouter', { keychain, io });

    expect(code).toBe(1);
    expect(keychain.store.size).toBe(0);
    expect(io.errLines.join('\n')).toContain('empty API key');
  });

  test('rejects unknown providers', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('login', 'not-a-provider', { keychain, io });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('unknown provider');
    expect(keychain.store.size).toBe(0);
  });

  test('prompts for a provider when none is supplied', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO(['openai', 'sk-from-prompt']);

    const code = await authMain('login', undefined, { keychain, io });

    expect(code).toBe(0);
    expect(io.prompts[0]).toContain('Provider:');
    expect(await keychain.get('argonaut', 'provider:openai')).toBe('sk-from-prompt');
  });

  test('local providers need no credentials', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('login', 'ollama', { keychain, io });

    expect(code).toBe(0);
    expect(keychain.store.size).toBe(0);
    expect(io.outLines.join('\n')).toContain('needs no credentials');
  });

  test('an api-key login clears a stale oauth bundle', async () => {
    const keychain = new MemoryKeychain();
    await keychain.set('argonaut', 'oauth:openai', '{"access_token":"old"}');
    const io = makeIO(['sk-new']);

    await authMain('login', 'openai', { keychain, io });

    expect(await keychain.get('argonaut', 'oauth:openai')).toBeNull();
    expect(await keychain.get('argonaut', 'provider:openai')).toBe('sk-new');
  });
});

/* ------------------------------------------------------------------ */
/* login — device flow                                                 */
/* ------------------------------------------------------------------ */

describe('auth login (device flow)', () => {
  test('prints the code, polls until approved, stores the token bundle', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);
    const calls: Call[] = [];
    const sleeps: number[] = [];

    const doFetch = async (url: string, init: { body: string }) => {
      calls.push({ url, body: init.body });
      if (url.endsWith('/device/code')) {
        return jsonResponse({
          device_code: 'dev-abc',
          user_code: 'WXYZ-1234',
          verification_uri: 'https://example.test/device',
          interval: 2,
          expires_in: 900,
        });
      }
      // First poll pending, second poll succeeds.
      const polls = calls.filter((c) => c.url.endsWith('/token')).length;
      if (polls === 1) return jsonResponse({ error: 'authorization_pending' });
      return jsonResponse({
        access_token: 'tok-xyz',
        refresh_token: 'ref-1',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    };

    const code = await authMain('login', 'anthropic', {
      keychain,
      io,
      fetch: doFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => 1_000_000,
    });

    expect(code).toBe(0);
    const printed = io.outLines.join('\n');
    expect(printed).toContain('https://example.test/device');
    expect(printed).toContain('WXYZ-1234');
    expect(printed).toContain('via OAuth');

    // Device-code request carried the client id and scope.
    const deviceCall = calls.find((c) => c.url.endsWith('/device/code'))!;
    expect(deviceCall.body).toContain('client_id=argonaut-cli');
    expect(deviceCall.body).toContain('scope=');

    // Polled twice, sleeping the advertised interval each time.
    expect(calls.filter((c) => c.url.endsWith('/token')).length).toBe(2);
    expect(sleeps).toEqual([2000, 2000]);

    const stored = await keychain.get('argonaut', 'oauth:anthropic');
    expect(stored).not.toBeNull();
    const bundle = JSON.parse(stored!) as Record<string, unknown>;
    expect(bundle.access_token).toBe('tok-xyz');
    expect(bundle.refresh_token).toBe('ref-1');
    expect(bundle.expires_at).toBe(1_000_000 + 3600 * 1000);
    expect(await keychain.get('argonaut', 'provider:anthropic')).toBeNull();
  });

  test('honours slow_down by widening the poll interval', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);
    const sleeps: number[] = [];
    let polls = 0;

    const doFetch = async (url: string) => {
      if (url.endsWith('/device/code')) {
        return jsonResponse({
          device_code: 'd',
          user_code: 'U',
          verification_uri: 'https://example.test/d',
          interval: 1,
        });
      }
      polls += 1;
      if (polls === 1) return jsonResponse({ error: 'slow_down' });
      return jsonResponse({ access_token: 'tok' });
    };

    const code = await authMain('login', 'google', {
      keychain,
      io,
      fetch: doFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(code).toBe(0);
    expect(sleeps).toEqual([1000, 6000]);
  });

  test('surfaces access_denied as a failure', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const doFetch = async (url: string) => {
      if (url.endsWith('/device/code')) {
        return jsonResponse({
          device_code: 'd',
          user_code: 'U',
          verification_uri: 'https://example.test/d',
          interval: 1,
        });
      }
      return jsonResponse({ error: 'access_denied' });
    };

    const code = await authMain('login', 'anthropic', {
      keychain,
      io,
      fetch: doFetch,
      sleep: async () => {},
    });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('denied');
    expect(keychain.store.size).toBe(0);
  });

  test('gives up after maxPolls', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const doFetch = async (url: string) => {
      if (url.endsWith('/device/code')) {
        return jsonResponse({
          device_code: 'd',
          user_code: 'U',
          verification_uri: 'https://example.test/d',
          interval: 1,
        });
      }
      return jsonResponse({ error: 'authorization_pending' });
    };

    const code = await authMain('login', 'anthropic', {
      keychain,
      io,
      fetch: doFetch,
      sleep: async () => {},
      maxPolls: 3,
    });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('timed out');
  });

  test('reports a malformed device-code response', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('login', 'anthropic', {
      keychain,
      io,
      fetch: async () => jsonResponse({ device_code: 'only-this' }),
      sleep: async () => {},
    });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('missing');
  });
});

/* ------------------------------------------------------------------ */
/* logout                                                              */
/* ------------------------------------------------------------------ */

describe('auth logout', () => {
  test('removes both api-key and oauth entries', async () => {
    const keychain = new MemoryKeychain();
    await keychain.set('argonaut', 'provider:openai', 'sk');
    await keychain.set('argonaut', 'oauth:openai', '{"access_token":"t"}');
    const io = makeIO([]);

    const code = await authMain('logout', 'openai', { keychain, io });

    expect(code).toBe(0);
    expect(await keychain.get('argonaut', 'provider:openai')).toBeNull();
    expect(await keychain.get('argonaut', 'oauth:openai')).toBeNull();
    expect(io.outLines.join('\n')).toContain('Logged out of OpenAI.');
  });

  test('is idempotent when nothing is stored', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('logout', 'openai', { keychain, io });

    expect(code).toBe(0);
    expect(io.outLines.join('\n')).toContain('No stored credentials');
  });

  test('requires a provider argument', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('logout', undefined, { keychain, io });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('requires a provider');
  });
});

/* ------------------------------------------------------------------ */
/* list                                                                */
/* ------------------------------------------------------------------ */

describe('auth list', () => {
  test('reports method per provider and never leaks secrets', async () => {
    const keychain = new MemoryKeychain();
    await keychain.set('argonaut', 'provider:openai', 'sk-super-secret');
    await keychain.set('argonaut', 'oauth:anthropic', '{"access_token":"tok-secret"}');
    const io = makeIO([]);

    const code = await authMain('list', undefined, { keychain, io });

    expect(code).toBe(0);
    const text = io.outLines.join('\n');
    expect(text).toMatch(/openai\s+api-key/);
    expect(text).toMatch(/anthropic\s+oauth/);
    expect(text).toMatch(/ollama\s+local/);
    expect(text).toMatch(/google\s+none/);
    expect(text).not.toContain('sk-super-secret');
    expect(text).not.toContain('tok-secret');
  });

  test('oauth takes precedence over a leftover api key', async () => {
    const keychain = new MemoryKeychain();
    await keychain.set('argonaut', 'provider:google', 'sk');
    await keychain.set('argonaut', 'oauth:google', '{"access_token":"t"}');
    const io = makeIO([]);

    await authMain('list', undefined, { keychain, io });

    expect(io.outLines.join('\n')).toMatch(/google\s+oauth/);
  });
});

/* ------------------------------------------------------------------ */
/* error handling                                                      */
/* ------------------------------------------------------------------ */

describe('auth error handling', () => {
  test('unknown subcommand exits 1', async () => {
    const keychain = new MemoryKeychain();
    const io = makeIO([]);

    const code = await authMain('bogus' as 'login', undefined, { keychain, io });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('unknown auth subcommand');
  });

  test('keychain failures are reported, not thrown', async () => {
    const io = makeIO(['sk']);
    const keychain: AuthKeychain = {
      async get() {
        return null;
      },
      async set() {
        throw new Error('keychain locked');
      },
      async delete() {},
    };

    const code = await authMain('login', 'openai', { keychain, io });

    expect(code).toBe(1);
    expect(io.errLines.join('\n')).toContain('keychain locked');
  });
});
