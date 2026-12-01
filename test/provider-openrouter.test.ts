/**
 * Offline tests for the OpenRouter provider adapter.
 * Uses a fake HttpClient (no network) and a stub keychain/config context.
 */
import { describe, test, expect } from 'bun:test';
import { OpenRouterProvider, factory, OPENROUTER_DEFAULT_BASE_URL } from '../src/providers/openrouter';
import type { ModelInfo, Message, Usage } from '../src/core/types';
import type { PromptRequest, StreamDelta } from '../src/providers/interface';
import type { HttpClient } from '../src/lib/http';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeHttpClient implements HttpClient {
  constructor(
    private readonly sseChunks: string[],
    private readonly modelsBody?: unknown,
    public readonly postStreamCalls: Array<{ url: string; init: { headers?: Record<string, string>; body?: unknown } }> = [],
    public readonly getCalls: Array<{ url: string; init?: { headers?: Record<string, string> } }> = [],
  ) {}

  async *postStream(url: string, init: { headers?: Record<string, string>; body?: unknown }): AsyncIterable<Uint8Array> {
    this.postStreamCalls.push({ url, init });
    for (const c of this.sseChunks) yield new TextEncoder().encode(c);
  }

  async postJson<T>(url: string, init: { headers?: Record<string, string>; body?: unknown }): Promise<T> {
    void url; void init;
    return this.modelsBody as T;
  }

  async get(url: string, init?: { headers?: Record<string, string> }): Promise<Response> {
    this.getCalls.push({ url, init });
    const status = (init?.headers as Record<string, string> | undefined)?.['x-fake-status'];
    const code = status ? Number(status) : 200;
    const body = code === 200 ? JSON.stringify(this.modelsBody ?? { data: [] }) : JSON.stringify({ error: 'nope' });
    return new Response(body, { status: code, headers: { 'content-type': 'application/json' } });
  }
}

const ctx = (http: HttpClient) => ({
  http,
  keychain: {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
  },
  config: {
    config: {},
    layers: [],
    invalidKeys: [],
  },
});

function makeMsg(role: Message['role'], text: string): Message {
  return {
    id: `msg_${role}`,
    sessionId: 'ses_test',
    role,
    parts: [{ type: 'text', text }],
    createdAt: 0,
  };
}

function makeReq(overrides: Partial<PromptRequest> = {}): PromptRequest {
  return {
    model: 'anthropic/claude-sonnet-4',
    messages: [makeMsg('user', 'hello')],
    system: ['be terse'],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(it: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const d of it) out.push(d);
  return out;
}

// ---------------------------------------------------------------------------
// Factory / identity
// ---------------------------------------------------------------------------

describe('openrouter factory', () => {
  test('exposes type openrouter and creates a provider', () => {
    expect(factory.type).toBe('openrouter');
    const p = factory.create({}, ctx(new FakeHttpClient([])));
    expect(p).toBeInstanceOf(OpenRouterProvider);
    expect(p.id).toBe('openrouter');
  });

  test('default base URL is openrouter v1', () => {
    expect(OPENROUTER_DEFAULT_BASE_URL).toBe('https://openrouter.ai/api/v1');
  });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe('openrouter streaming', () => {
  test('emits text deltas then a done delta with usage', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n',
      'data: [DONE]\n',
    ];
    const http = new FakeHttpClient(sse);
    const p = new OpenRouterProvider({ apiKey: 'sk-test' }, ctx(http));
    const deltas = await collect(p.stream(makeReq()));

    const texts = deltas.filter((d) => d.type === 'text').map((d) => d.text).join('');
    expect(texts).toBe('Hello');
    const done = deltas[deltas.length - 1];
    expect(done.type).toBe('done');
    expect(done.finishReason).toBe('stop');
    const usageDelta = deltas.find((d) => d.type === 'usage');
    expect(usageDelta?.usage).toEqual({
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    } satisfies Usage);
  });

  test('sends OpenAI-compatible request body with system, tools and effort', async () => {
    const http = new FakeHttpClient(['data: [DONE]\n']);
    const p = new OpenRouterProvider({ apiKey: 'sk-test' }, ctx(http));
    await collect(p.stream(makeReq({
      effort: 'max',
      maxTokens: 256,
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }],
    })));

    expect(http.postStreamCalls).toHaveLength(1);
    const { url, init } = http.postStreamCalls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(init.headers?.['authorization']).toBe('Bearer sk-test');
    expect(init.headers?.['content-type']).toBe('application/json');
    const body = init.body as Record<string, unknown>;
    expect(body['model']).toBe('anthropic/claude-sonnet-4');
    expect(body['stream']).toBe(true);
    expect(body['max_tokens']).toBe(256);
    expect(body['reasoning']).toEqual({ effort: 'high' }); // max clamps to high
    const messages = body['messages'] as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: 'system', content: 'be terse' });
    expect(messages[1]).toEqual({ role: 'user', content: 'hello' });
    const tools = body['tools'] as Array<{ type: string; function: { name: string } }>;
    expect(tools[0].type).toBe('function');
    expect(tools[0].function.name).toBe('read');
  });

  test('streams tool calls: start, deltas, end, done with tool_calls finish', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"edit","arguments":"{\\"path\\""}}]}}]}\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"a.ts\\"}"}}]}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n',
      'data: [DONE]\n',
    ];
    const p = new OpenRouterProvider({ apiKey: 'k' }, ctx(new FakeHttpClient(sse)));
    const deltas = await collect(p.stream(makeReq()));

    expect(deltas[0]).toMatchObject({ type: 'tool_call_start', callId: 'call_1', name: 'edit' });
    const deltaParts = deltas.filter((d) => d.type === 'tool_call_delta');
    expect(deltaParts.map((d) => d.inputDelta).join('')).toBe('{"path":"a.ts"}');
    const end = deltas.find((d) => d.type === 'tool_call_end');
    expect(end?.callId).toBe('call_1');
    const done = deltas[deltas.length - 1];
    expect(done.type).toBe('done');
    expect(done.finishReason).toBe('tool_calls');
  });

  test('emits reasoning deltas from reasoning field', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":"thinking..."}}]}\n',
      'data: {"choices":[{"delta":{"content":"answer"}}]}\n',
      'data: [DONE]\n',
    ];
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient(sse)));
    const deltas = await collect(p.stream(makeReq()));
    expect(deltas[0]).toEqual({ type: 'reasoning', text: 'thinking...' });
    expect(deltas[1]).toEqual({ type: 'text', text: 'answer' });
  });

  test('error chunk yields error then done(error) as terminal', async () => {
    const sse = [
      'data: {"error":{"message":"overloaded"}}\n',
    ];
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient(sse)));
    const deltas = await collect(p.stream(makeReq()));
    expect(deltas[deltas.length - 2]).toMatchObject({ type: 'error', error: 'overloaded' });
    expect(deltas[deltas.length - 1]).toEqual({ type: 'done', finishReason: 'error' });
  });

  test('tolerates malformed SSE lines and keep-alives', async () => {
    const sse = [
      ': keep-alive\n',
      'data: not-json\n',
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
      'data: [DONE]\n',
    ];
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient(sse)));
    const deltas = await collect(p.stream(makeReq()));
    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text)).toEqual(['ok']);
  });

  test('honors abort signal mid-stream', async () => {
    const ac = new AbortController();
    async function* slowChunks(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n');
      await new Promise((r) => setTimeout(r, 30));
      yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"b"}}]}\n');
    }
    const http = new FakeHttpClient([]);
    // override postStream with a slow generator
    (http as unknown as { postStream: unknown }).postStream = slowChunks;
    const p = new OpenRouterProvider({}, ctx(http));
    setTimeout(() => ac.abort(), 5);
    await expect(collect(p.stream(makeReq({ signal: ac.signal })))).rejects.toMatchObject({ code: 'abort' });
  });
});

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

describe('openrouter model listing', () => {
  const liveBody = {
    data: [
      {
        id: 'vendor/alpha',
        name: 'Alpha',
        context_length: 200000,
        top_provider: { max_completion_tokens: 8192 },
        pricing: { prompt: '0.000003', completion: '0.000015' },
        architecture: { input_modalities: ['text', 'image'] },
        supported_parameters: ['tools', 'reasoning'],
      },
      {
        id: 'vendor/beta',
        name: 'Beta',
        context_length: 8192,
        pricing: { prompt: '0', completion: '0' },
        architecture: { input_modalities: ['text'] },
        supported_parameters: [],
      },
      { name: 'missing id' },
    ],
  };

  test('maps live models into ModelInfo with capabilities', async () => {
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient([], liveBody)));
    const models = await p.listModels();
    const alpha = models.find((m) => m.id === 'vendor/alpha');
    expect(alpha).toBeDefined();
    expect(alpha!.provider).toBe('openrouter');
    expect(alpha!.context).toBe(200000);
    expect(alpha!.maxOutput).toBe(8192);
    expect(alpha!.inputCost).toBeCloseTo(0.000003, 10);
    expect(alpha!.outputCost).toBeCloseTo(0.000015, 10);
    expect(alpha!.capabilities).toEqual({ tools: true, vision: true, reasoning: true, attachments: true });
    const beta = models.find((m) => m.id === 'vendor/beta');
    expect(beta!.capabilities.tools).toBe(false);
    expect(models.find((m) => m.id === undefined)).toBeUndefined();
  });

  test('merges live listing over bundled catalog (live wins, bundled kept)', async () => {
    const bundled: ModelInfo[] = [
      {
        id: 'vendor/alpha', provider: 'openrouter', context: 1000, maxOutput: 100,
        inputCost: 1, outputCost: 1,
        capabilities: { tools: false, vision: false, reasoning: false, attachments: false },
      },
      {
        id: 'vendor/bundled-only', provider: 'openrouter', context: 4096, maxOutput: 1024,
        inputCost: 0, outputCost: 0,
        capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
      },
    ];
    const modelsMod = await import('../src/providers/models');
    const orig = modelsMod.BUNDLED_MODELS;
    Object.defineProperty(modelsMod, 'BUNDLED_MODELS', { get: () => bundled, configurable: true });
    try {
      const p = new OpenRouterProvider({}, ctx(new FakeHttpClient([], liveBody)));
      const models = await p.listModels();
      const alpha = models.find((m) => m.id === 'vendor/alpha')!;
      expect(alpha.context).toBe(200000); // live wins
      expect(models.find((m) => m.id === 'vendor/bundled-only')).toBeDefined(); // bundled kept
    } finally {
      Object.defineProperty(modelsMod, 'BUNDLED_MODELS', { value: orig, writable: true, configurable: true });
    }
  });

  test('falls back to bundled catalog when listing fails (non-auth)', async () => {
    const bundled: ModelInfo[] = [
      {
        id: 'vendor/bundled-only', provider: 'openrouter', context: 4096, maxOutput: 1024,
        inputCost: 0, outputCost: 0,
        capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
      },
    ];
    const modelsMod = await import('../src/providers/models');
    const orig = modelsMod.BUNDLED_MODELS;
    Object.defineProperty(modelsMod, 'BUNDLED_MODELS', { get: () => bundled, configurable: true });
    try {
      const p = new OpenRouterProvider({}, ctx(new FakeHttpClient([], undefined)));
      const models = await p.listModels();
      expect(models.some((m) => m.id === 'vendor/bundled-only')).toBe(true);
    } finally {
      Object.defineProperty(modelsMod, 'BUNDLED_MODELS', { value: orig, writable: true, configurable: true });
    }
  });

  test('auth failure on listing throws ProviderAuth', async () => {
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient([], undefined)));
    // force a 401 via header marker consumed by fake
    const http = new FakeHttpClient([], undefined);
    (http as unknown as { get: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response> }).get =
      async () => new Response('{"error":"unauthorized"}', { status: 401 });
    await expect(p.listModels()).rejects.toMatchObject({ code: 'provider.auth' });
  });

  test('caches listing across calls', async () => {
    const http = new FakeHttpClient([], liveBody);
    const p = new OpenRouterProvider({}, ctx(http));
    await p.listModels();
    await p.listModels();
    expect(http.getCalls).toHaveLength(1);
  });

  test('applies custom model overrides from config', async () => {
    const p = new OpenRouterProvider(
      { models: { 'vendor/beta': { context: 999999 } } },
      ctx(new FakeHttpClient([], liveBody)),
    );
    const models = await p.listModels();
    expect(models.find((m) => m.id === 'vendor/beta')!.context).toBe(999999);
  });
});

// ---------------------------------------------------------------------------
// Auth / config resolution
// ---------------------------------------------------------------------------

describe('openrouter auth', () => {
  test('uses OPENROUTER_API_KEY env when no config key', async () => {
    process.env.OPENROUTER_API_KEY = 'env-key';
    try {
      const http = new FakeHttpClient(['data: [DONE]\n']);
      const p = new OpenRouterProvider({}, ctx(http));
      await collect(p.stream(makeReq()));
      expect(http.postStreamCalls[0].init.headers?.['authorization']).toBe('Bearer env-key');
    } finally {
      delete process.env.OPENROUTER_API_KEY;
    }
  });

  test('expands {env:VAR} apiKey references', async () => {
    process.env.MY_OR_KEY = 'expanded-key';
    try {
      const http = new FakeHttpClient(['data: [DONE]\n']);
      const p = new OpenRouterProvider({ apiKey: '{env:MY_OR_KEY}' }, ctx(http));
      await collect(p.stream(makeReq()));
      expect(http.postStreamCalls[0].init.headers?.['authorization']).toBe('Bearer expanded-key');
    } finally {
      delete process.env.MY_OR_KEY;
    }
  });

  test('custom baseURL and extra headers/body are honored', async () => {
    const http = new FakeHttpClient(['data: [DONE]\n']);
    const p = new OpenRouterProvider(
      { baseURL: 'https://proxy.example/v1/', headers: { 'x-custom': '1' }, body: { temperature: 0.2 } },
      ctx(http),
    );
    await collect(p.stream(makeReq()));
    const { url, init } = http.postStreamCalls[0];
    expect(url).toBe('https://proxy.example/v1/chat/completions'); // trailing slash stripped
    expect(init.headers?.['x-custom']).toBe('1');
    expect((init.body as Record<string, unknown>)['temperature']).toBe(0.2);
  });
});

// ---------------------------------------------------------------------------
// countTokens
// ---------------------------------------------------------------------------

describe('openrouter countTokens', () => {
  test('approximates tokens from text parts', async () => {
    const p = new OpenRouterProvider({}, ctx(new FakeHttpClient([])));
    const n = await p.countTokens!([{ parts: [{ type: 'text', text: 'a'.repeat(40) }] }]);
    expect(n).toBe(10);
  });
});
