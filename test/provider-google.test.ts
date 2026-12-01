/**
 * provider-google tests — fully offline: a stub HttpClient feeds canned SSE
 * frames and records the request it was handed.
 */
import { describe, expect, test } from 'bun:test';
import { factory } from '../src/providers/google.ts';
import { ArgoError, Codes } from '../src/core/errors.ts';
import type { Message, ModelInfo } from '../src/core/types.ts';
import type { PromptRequest, StreamDelta } from '../src/providers/interface.ts';

/* ------------------------------------------------------------------ */
/* Stubs                                                               */
/* ------------------------------------------------------------------ */

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

class StubHttp {
  readonly streams: Recorded[] = [];
  readonly gets: Recorded[] = [];
  readonly posts: Recorded[] = [];

  constructor(
    private readonly frames: string[] = [],
    private readonly opts: { throwAfter?: number; error?: unknown; status?: number } = {},
  ) {}

  async *postStream(
    url: string,
    init: { headers?: Record<string, string>; body?: unknown; signal: AbortSignal },
  ): AsyncIterable<Uint8Array> {
    this.streams.push({ url, headers: init.headers ?? {}, body: init.body });
    const encoder = new TextEncoder();
    let sent = 0;
    for (const frame of this.frames) {
      if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
        throw this.opts.error ?? new Error('boom');
      }
      sent += 1;
      yield encoder.encode(frame);
    }
    if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
      throw this.opts.error ?? new Error('boom');
    }
  }

  async postJson<T>(url: string, init: { headers?: Record<string, string>; body?: unknown }): Promise<T> {
    this.posts.push({ url, headers: init.headers ?? {}, body: init.body });
    return { totalTokens: 42 } as unknown as T;
  }

  async get(url: string, init?: { headers?: Record<string, string> }): Promise<Response> {
    this.gets.push({ url, headers: init?.headers ?? {}, body: undefined });
    const status = this.opts.status ?? 200;
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'nope' } }), { status });
    }
    return new Response(
      JSON.stringify({
        models: [
          {
            name: 'models/gemini-2.5-pro',
            inputTokenLimit: 1_048_576,
            outputTokenLimit: 65_536,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
          {
            name: 'models/embedding-001',
            supportedGenerationMethods: ['embedContent'],
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
}

class StubKeychain {
  constructor(private readonly secret: string | null = 'kc-secret') {}
  async get(): Promise<string | null> {
    return this.secret;
  }
  async set(): Promise<void> {}
  async delete(): Promise<void> {}
}

function ctx(http: StubHttp, keychain = new StubKeychain()) {
  return { http, keychain, config: { config: {}, layers: [], invalidKeys: [] } } as any;
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function msg(role: Message['role'], parts: Message['parts'], id = 'msg_1'): Message {
  return { id, sessionId: 'ses_1', role, parts, createdAt: 0 };
}

function request(overrides: Partial<PromptRequest> = {}): PromptRequest {
  return {
    model: 'gemini-2.5-flash',
    messages: [msg('user', [{ type: 'text', text: 'hi' }])],
    system: [],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(iter: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const delta of iter) out.push(delta);
  return out;
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('google factory', () => {
  test('exposes the google type and builds a provider', () => {
    expect(factory.type).toBe('google');
    const provider = factory.create({}, ctx(new StubHttp()));
    expect(provider.id).toBe('google');
  });
});

describe('google request shaping', () => {
  test('posts to streamGenerateContent with SSE and the api key header', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'direct-key' }, ctx(http));
    await collect(provider.stream(request()));

    expect(http.streams).toHaveLength(1);
    const call = http.streams[0]!;
    expect(call.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(call.headers['x-goog-api-key']).toBe('direct-key');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.url).not.toContain('key=');
  });

  test('falls back to the keychain when no apiKey is configured', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({}, ctx(http));
    await collect(provider.stream(request()));
    expect(http.streams[0]!.headers['x-goog-api-key']).toBe('kc-secret');
  });

  test('honours a custom baseURL and extra headers', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create(
      { apiKey: 'k', baseURL: 'https://proxy.example/v1beta/', headers: { 'x-trace': 'abc' } },
      ctx(http),
    );
    await collect(provider.stream(request()));
    expect(http.streams[0]!.url).toBe(
      'https://proxy.example/v1beta/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(http.streams[0]!.headers['x-trace']).toBe('abc');
  });

  test('sends req.system blocks as systemInstruction', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(provider.stream(request({ system: ['be terse', 'stay safe'] })));

    const body = http.streams[0]!.body as any;
    expect(body.systemInstruction.parts).toEqual([{ text: 'be terse' }, { text: 'stay safe' }]);
    expect(body.contents).toHaveLength(1);
  });

  test('maps system parts to systemInstruction and merges consecutive roles', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(
      provider.stream(
        request({
          system: ['be terse'],
          messages: [
            msg('system', [{ type: 'text', text: 'sys part' }], 'msg_s'),
            msg('user', [{ type: 'text', text: 'one' }], 'msg_a'),
            msg('user', [{ type: 'text', text: 'two' }], 'msg_b'),
            msg('assistant', [{ type: 'text', text: 'three' }], 'msg_c'),
          ],
        }),
      ),
    );

    const body = http.streams[0]!.body as any;
    expect(body.systemInstruction.parts).toEqual([{ text: 'be terse' }, { text: 'sys part' }]);
    expect(body.contents).toHaveLength(2);
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts).toEqual([{ text: 'one' }, { text: 'two' }]);
    expect(body.contents[1].role).toBe('model');
  });

  test('replays tool results as functionResponse with the original tool name', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(
      provider.stream(
        request({
          messages: [
            msg('assistant', [{ type: 'tool_call', id: 'call_1', name: 'read', input: { path: 'a.ts' } }]),
            msg('tool', [{ type: 'tool_result', callId: 'call_1', output: { text: 'contents' } }]),
          ],
        }),
      ),
    );

    const body = http.streams[0]!.body as any;
    expect(body.contents[0].parts[0]).toEqual({ functionCall: { name: 'read', args: { path: 'a.ts' } } });
    expect(body.contents[1].parts[0]).toEqual({
      functionResponse: { name: 'read', response: { result: 'contents' } },
    });
  });

  test('inlines image parts as base64 inlineData', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(
      provider.stream(
        request({
          messages: [
            msg('user', [
              { type: 'text', text: 'look' },
              { type: 'image', mime: 'image/png', data: new Uint8Array([1, 2, 3]) },
            ]),
          ],
        }),
      ),
    );

    const parts = (http.streams[0]!.body as any).contents[0].parts;
    expect(parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'AQID' } });
  });

  test('sanitizes unsupported JSON-schema keywords out of tool declarations', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(
      provider.stream(
        request({
          tools: [
            {
              name: 'read',
              description: 'read a file',
              parameters: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                additionalProperties: false,
                properties: { path: { type: 'string', default: 'x' } },
                required: ['path'],
              },
            },
          ],
        }),
      ),
    );

    const decl = (http.streams[0]!.body as any).tools[0].functionDeclarations[0];
    expect(decl.name).toBe('read');
    expect(decl.parameters.$schema).toBeUndefined();
    expect(decl.parameters.additionalProperties).toBeUndefined();
    expect(decl.parameters.properties.path.default).toBeUndefined();
    expect(decl.parameters.required).toEqual(['path']);
  });

  test('maps effort onto thinkingConfig and applies maxTokens', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await collect(provider.stream(request({ effort: 'max', maxTokens: 1234 })));

    const gen = (http.streams[0]!.body as any).generationConfig;
    expect(gen.maxOutputTokens).toBe(1234);
    expect(gen.thinkingConfig.thinkingLevel).toBe('high');
  });

  test('merges config body extras into generationConfig', async () => {
    const http = new StubHttp([sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })]);
    const provider = factory.create(
      { apiKey: 'k', body: { generationConfig: { temperature: 0.2 }, safetySettings: [] } },
      ctx(http),
    );
    await collect(provider.stream(request()));

    const body = http.streams[0]!.body as any;
    expect(body.generationConfig.temperature).toBe(0.2);
    expect(body.safetySettings).toEqual([]);
  });
});

describe('google streaming', () => {
  test('emits text deltas then done', async () => {
    const http = new StubHttp([
      sse({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
      sse({ candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }] }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));

    expect(deltas).toEqual([
      { type: 'text', text: 'Hel' },
      { type: 'text', text: 'lo' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  test('surfaces thought summaries as reasoning deltas', async () => {
    const http = new StubHttp([
      sse({ candidates: [{ content: { parts: [{ text: 'pondering', thought: true }] } }] }),
      sse({ candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }] }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));

    expect(deltas[0]).toEqual({ type: 'reasoning', text: 'pondering' });
    expect(deltas[1]).toEqual({ type: 'text', text: 'answer' });
  });

  test('expands function calls into start/delta/end with tool_* ids and finishes with tool_calls', async () => {
    const http = new StubHttp([
      sse({
        candidates: [
          {
            content: { parts: [{ functionCall: { name: 'read', args: { path: 'a.ts' } } }] },
            finishReason: 'STOP',
          },
        ],
      }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));

    expect(deltas.map((d) => d.type)).toEqual([
      'tool_call_start',
      'tool_call_delta',
      'tool_call_end',
      'done',
    ]);
    expect(deltas[0]!.name).toBe('read');
    expect(deltas[0]!.callId).toMatch(/^tool_/);
    expect(deltas[1]!.callId).toBe(deltas[0]!.callId);
    expect(deltas[2]!.callId).toBe(deltas[0]!.callId);
    expect(JSON.parse(deltas[1]!.inputDelta!)).toEqual({ path: 'a.ts' });
    expect(deltas[3]!.finishReason).toBe('tool_calls');
  });

  test('emits usage deltas from usageMetadata', async () => {
    const http = new StubHttp([
      sse({
        candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          cachedContentTokenCount: 3,
          thoughtsTokenCount: 2,
        },
      }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));

    const usage = deltas.find((d) => d.type === 'usage')!;
    expect(usage.usage).toEqual({ input: 10, output: 5, cacheRead: 3, cacheWrite: 0, reasoning: 2 });
  });

  test('maps MAX_TOKENS to a length finish reason', async () => {
    const http = new StubHttp([
      sse({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' }] }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas.at(-1)).toEqual({ type: 'done', finishReason: 'length' });
  });

  test('handles frames split across chunk boundaries', async () => {
    const full = sse({ candidates: [{ content: { parts: [{ text: 'split' }] }, finishReason: 'STOP' }] });
    const http = new StubHttp([full.slice(0, 20), full.slice(20)]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toEqual([
      { type: 'text', text: 'split' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  test('tolerates CRLF line endings in SSE frames', async () => {
    const http = new StubHttp([
      'data: {"candidates":[{"content":{"parts":[{"text":"crlf"}]},"finishReason":"STOP"}]}\r\n\r\n',
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toEqual([
      { type: 'text', text: 'crlf' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  test('ignores malformed JSON frames and [DONE] sentinels', async () => {
    const http = new StubHttp([
      'data: {not json}\n\n',
      'data: [DONE]\n\n',
      sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }),
    ]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });
});

describe('google error handling', () => {
  test('emits an auth error when no key is available', async () => {
    const provider = factory.create({}, ctx(new StubHttp(), new StubKeychain(null)));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toContain('no API key');
  });

  test('emits an error delta for an in-band error frame', async () => {
    const http = new StubHttp([sse({ error: { code: 429, message: 'quota' } })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toEqual([{ type: 'error', error: 'google: quota', finishReason: 'error' }]);
  });

  test('emits an error delta when the prompt is blocked', async () => {
    const http = new StubHttp([sse({ promptFeedback: { blockReason: 'SAFETY' } })]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toContain('SAFETY');
  });

  test('propagates ArgoError from the http layer as an error delta', async () => {
    const http = new StubHttp([], {
      throwAfter: 0,
      error: new ArgoError(Codes.ProviderStreamCut, 'stream cut'),
    });
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toEqual([{ type: 'error', error: 'stream cut', finishReason: 'error' }]);
  });

  test('reports abort distinctly', async () => {
    const controller = new AbortController();
    const http = new StubHttp([], { throwAfter: 0, error: new Error('aborted') });
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    controller.abort();
    const deltas = await collect(provider.stream(request({ signal: controller.signal })));
    expect(deltas).toEqual([{ type: 'error', error: 'aborted', finishReason: 'error' }]);
  });

  test('errors when the stream ends without any terminal event', async () => {
    const http = new StubHttp([]);
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const deltas = await collect(provider.stream(request()));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toContain('without a terminal event');
  });
});

describe('google listModels / countTokens', () => {
  test('lists only generateContent-capable models', async () => {
    const http = new StubHttp();
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const models: ModelInfo[] = await provider.listModels();

    expect(models.map((m) => m.id)).toEqual(['gemini-2.5-pro']);
    expect(models[0]!.provider).toBe('google');
    expect(models[0]!.context).toBe(1_048_576);
    expect(http.gets[0]!.url).toContain('/v1beta/models?pageSize=1000');
  });

  test('throws an auth ArgoError on 401 from listModels', async () => {
    const http = new StubHttp([], { status: 401 });
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    await expect(provider.listModels()).rejects.toMatchObject({ code: Codes.ProviderAuth });
  });

  test('countTokens posts the contents and returns totalTokens', async () => {
    const http = new StubHttp();
    const provider = factory.create({ apiKey: 'k' }, ctx(http));
    const count = await provider.countTokens!([msg('user', [{ type: 'text', text: 'hi' }])]);
    expect(count).toBe(42);
    expect(http.posts[0]!.url).toContain(':countTokens');
  });
});
