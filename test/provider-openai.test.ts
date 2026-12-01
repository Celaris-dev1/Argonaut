/**
 * provider-openai tests — fully offline.
 *
 * A stub `HttpClient` replays recorded SSE fixtures (the exact frame shapes the
 * OpenAI chat-completions and responses APIs emit) and records the request it
 * was handed so we can assert on body construction.
 */
import { describe, expect, test } from 'bun:test';
import { factory } from '../src/providers/openai.ts';
import { ArgoError, Codes } from '../src/core/errors.ts';
import type { Message, ModelInfo } from '../src/core/types.ts';
import type { PromptRequest, Provider, StreamDelta } from '../src/providers/interface.ts';

/* ------------------------------------------------------------------ */
/* Stubs                                                               */
/* ------------------------------------------------------------------ */

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

class StubHttp {
  readonly streams: Recorded[] = [];
  readonly gets: Recorded[] = [];

  constructor(
    private readonly frames: string[] = [],
    private readonly opts: { throwAfter?: number; error?: unknown; status?: number } = {},
  ) {}

  async *postStream(
    url: string,
    init: { headers?: Record<string, string>; body?: unknown; signal: AbortSignal },
  ): AsyncIterable<Uint8Array> {
    this.streams.push({
      url,
      headers: init.headers ?? {},
      body: (init.body ?? {}) as Record<string, unknown>,
    });
    const encoder = new TextEncoder();
    let sent = 0;
    for (const frame of this.frames) {
      if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
        throw this.opts.error ?? new Error('socket hang up');
      }
      sent += 1;
      yield encoder.encode(frame);
    }
    if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
      throw this.opts.error ?? new Error('socket hang up');
    }
  }

  async postJson<T>(): Promise<T> {
    return {} as T;
  }

  async get(url: string, init?: { headers?: Record<string, string> }): Promise<Response> {
    this.gets.push({ url, headers: init?.headers ?? {}, body: {} });
    const status = this.opts.status ?? 200;
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'nope' } }), { status });
    }
    return new Response(
      JSON.stringify({
        data: [{ id: 'gpt-5' }, { id: 'gpt-4.1-mini' }, { id: 'brand-new-model' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
}

const keychain = {
  async get(): Promise<string | null> {
    return 'sk-test';
  },
  async set(): Promise<void> {},
  async delete(): Promise<void> {},
};

function makeProvider(
  http: StubHttp,
  cfg: Record<string, unknown> = {},
): Provider {
  return factory.create(
    { apiKey: 'sk-test', ...cfg } as never,
    { http, keychain, config: { config: {}, layers: [], invalidKeys: [] } } as never,
  );
}

function req(overrides: Partial<PromptRequest> = {}): PromptRequest {
  return {
    model: 'gpt-5',
    messages: [
      {
        id: 'msg_1',
        sessionId: 'ses_1',
        role: 'user',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: 0,
      },
    ],
    system: ['You are Argonaut.'],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(iter: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const d of iter) out.push(d);
  return out;
}

function sse(...payloads: unknown[]): string[] {
  return payloads.map((p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`);
}

/* ------------------------------------------------------------------ */
/* Recorded fixtures                                                   */
/* ------------------------------------------------------------------ */

/** A plain text answer with a trailing usage frame. */
const TEXT_FIXTURE = sse(
  { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
  { id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: 'Hello' } }] },
  { id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: ', world' } }] },
  { id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  {
    id: 'chatcmpl-1',
    choices: [],
    usage: {
      prompt_tokens: 11,
      completion_tokens: 4,
      total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 7 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  },
  '[DONE]',
);

/** Two parallel tool calls streamed as argument fragments. */
const TOOL_FIXTURE = sse(
  {
    id: 'chatcmpl-2',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '' } },
          ],
        },
      },
    ],
  },
  {
    id: 'chatcmpl-2',
    choices: [
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } },
    ],
  },
  {
    id: 'chatcmpl-2',
    choices: [
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } },
    ],
  },
  {
    id: 'chatcmpl-2',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 1, id: 'call_b', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*.ts"}' } },
          ],
        },
      },
    ],
  },
  { id: 'chatcmpl-2', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  '[DONE]',
);

/** Reasoning tokens followed by text (o-series style). */
const REASONING_FIXTURE = sse(
  { choices: [{ index: 0, delta: { reasoning_content: 'Let me think. ' } }] },
  { choices: [{ index: 0, delta: { reasoning_content: 'Done.' } }] },
  { choices: [{ index: 0, delta: { content: 'Answer.' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  '[DONE]',
);

/** Responses API event stream. */
const RESPONSES_FIXTURE = sse(
  { type: 'response.created', response: { status: 'in_progress' } },
  { type: 'response.reasoning_summary_text.delta', delta: 'thinking…' },
  { type: 'response.output_text.delta', delta: 'Hi' },
  { type: 'response.output_text.delta', delta: ' there' },
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'function_call', name: 'read', call_id: 'call_r1', id: 'fc_1' },
  },
  { type: 'response.function_call_arguments.delta', call_id: 'call_r1', delta: '{"path":' },
  { type: 'response.function_call_arguments.delta', call_id: 'call_r1', delta: '"x.ts"}' },
  { type: 'response.function_call_arguments.done', call_id: 'call_r1', name: 'read' },
  {
    type: 'response.completed',
    response: {
      status: 'completed',
      usage: {
        input_tokens: 20,
        output_tokens: 9,
        input_tokens_details: { cached_tokens: 5 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
    },
  },
);

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('openai provider — factory', () => {
  test('exposes the openai factory type', () => {
    expect(factory.type).toBe('openai');
  });

  test('creates a provider with the openai id', () => {
    const provider = makeProvider(new StubHttp());
    expect(provider.id).toBe('openai');
  });
});

describe('openai provider — chat completions', () => {
  test('streams text deltas and a terminal done', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    const deltas = await collect(makeProvider(http).stream(req()));

    const text = deltas.filter((d) => d.type === 'text').map((d) => d.text).join('');
    expect(text).toBe('Hello, world');

    const done = deltas.filter((d) => d.type === 'done');
    expect(done).toHaveLength(1);
    expect(done[0]!.finishReason).toBe('stop');
    // done must be the last delta
    expect(deltas[deltas.length - 1]!.type).toBe('done');
  });

  test('normalizes usage including cache and reasoning tokens', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    const deltas = await collect(makeProvider(http).stream(req()));
    const usage = deltas.find((d) => d.type === 'usage')?.usage;
    expect(usage).toEqual({ input: 11, output: 4, cacheRead: 7, cacheWrite: 0, reasoning: 2 });
  });

  test('posts to /chat/completions with bearer auth and stream flags', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(http).stream(req()));

    expect(http.streams).toHaveLength(1);
    const call = http.streams[0]!;
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call.headers['authorization']).toBe('Bearer sk-test');
    expect(call.body['stream']).toBe(true);
    expect(call.body['model']).toBe('gpt-5');
    expect(call.body['stream_options']).toEqual({ include_usage: true });
  });

  test('prepends the system prompt as a system message', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(http).stream(req({ system: ['rule one', 'rule two'] })));

    const messages = http.streams[0]!.body['messages'] as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: 'system', content: 'rule one\n\nrule two' });
    expect(messages[1]).toEqual({ role: 'user', content: 'hello' });
  });

  test('honors a custom baseURL', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(http, { baseURL: 'http://localhost:1234/v1/' }).stream(req()));
    expect(http.streams[0]!.url).toBe('http://localhost:1234/v1/chat/completions');
  });

  test('reassembles streamed tool calls into start/delta/end triples', async () => {
    const http = new StubHttp(TOOL_FIXTURE);
    const deltas = await collect(makeProvider(http).stream(req()));

    const starts = deltas.filter((d) => d.type === 'tool_call_start');
    expect(starts.map((d) => d.name)).toEqual(['read', 'glob']);
    expect(starts.map((d) => d.callId)).toEqual(['call_a', 'call_b']);

    const argsFor = (callId: string) =>
      deltas
        .filter((d) => d.type === 'tool_call_delta' && d.callId === callId)
        .map((d) => d.inputDelta)
        .join('');
    expect(argsFor('call_a')).toBe('{"path":"a.ts"}');
    expect(argsFor('call_b')).toBe('{"pattern":"*.ts"}');

    const done = deltas.find((d) => d.type === 'done');
    expect(done?.finishReason).toBe('tool_calls');
  });

  test('surfaces reasoning deltas separately from text', async () => {
    const http = new StubHttp(REASONING_FIXTURE);
    const deltas = await collect(makeProvider(http).stream(req()));

    const reasoning = deltas.filter((d) => d.type === 'reasoning').map((d) => d.text).join('');
    expect(reasoning).toBe('Let me think. Done.');
    const text = deltas.filter((d) => d.type === 'text').map((d) => d.text).join('');
    expect(text).toBe('Answer.');
  });

  test('maps reasoning effort onto reasoning_effort', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(http).stream(req({ effort: 'high' })));
    expect(http.streams[0]!.body['reasoning_effort']).toBe('high');
  });

  test('collapses max effort to high', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(http).stream(req({ effort: 'max' })));
    expect(http.streams[0]!.body['reasoning_effort']).toBe('high');
  });

  test('emits prompt-cache hints only when requested', async () => {
    const withHints = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(withHints).stream(req({ cacheHints: true })));
    const key = withHints.streams[0]!.body['prompt_cache_key'];
    expect(typeof key).toBe('string');
    expect((key as string).length).toBeGreaterThan(0);

    const without = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(without).stream(req()));
    expect(without.streams[0]!.body['prompt_cache_key']).toBeUndefined();
  });

  test('cache key is stable across identical requests', async () => {
    const a = new StubHttp(TEXT_FIXTURE);
    const b = new StubHttp(TEXT_FIXTURE);
    await collect(makeProvider(a).stream(req({ cacheHints: true })));
    await collect(makeProvider(b).stream(req({ cacheHints: true })));
    expect(a.streams[0]!.body['prompt_cache_key']).toBe(b.streams[0]!.body['prompt_cache_key']);
  });

  test('serializes tool schemas into function declarations', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(
      makeProvider(http).stream(
        req({
          tools: [
            {
              name: 'read',
              description: 'Read a file',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          ],
        }),
      ),
    );
    expect(http.streams[0]!.body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ]);
    expect(http.streams[0]!.body['tool_choice']).toBe('auto');
  });

  test('replays tool calls and results in the OpenAI message shape', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    const messages: Message[] = [
      { id: 'm1', sessionId: 's', role: 'user', parts: [{ type: 'text', text: 'read a.ts' }], createdAt: 0 },
      {
        id: 'm2',
        sessionId: 's',
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'call_a', name: 'read', input: { path: 'a.ts' } }],
        createdAt: 1,
      },
      {
        id: 'm3',
        sessionId: 's',
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'call_a', output: { text: 'file body' } }],
        createdAt: 2,
      },
    ];
    await collect(makeProvider(http).stream(req({ messages, system: [] })));

    const sent = http.streams[0]!.body['messages'] as Array<Record<string, unknown>>;
    expect(sent).toEqual([
      { role: 'user', content: 'read a.ts' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'file body' },
    ]);
  });

  test('sends image parts as data URLs', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    const messages: Message[] = [
      {
        id: 'm1',
        sessionId: 's',
        role: 'user',
        parts: [
          { type: 'text', text: 'look' },
          { type: 'image', mime: 'image/png', data: new Uint8Array([1, 2, 3]) },
        ],
        createdAt: 0,
      },
    ];
    await collect(makeProvider(http).stream(req({ messages, system: [] })));

    const sent = http.streams[0]!.body['messages'] as Array<{ content: unknown }>;
    expect(sent[0]!.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
    ]);
  });

  test('applies config body extras and model variants', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    await collect(
      makeProvider(http, { body: { temperature: 0.2, api: 'chat' } }).stream(req({ variant: 'minimal' })),
    );
    const body = http.streams[0]!.body;
    expect(body['temperature']).toBe(0.2);
    expect(body['reasoning']).toEqual({ effort: 'minimal' });
    // adapter-local key must not leak onto the wire
    expect(body['api']).toBeUndefined();
  });

  test('reports an error delta when the stream ends without a terminal frame', async () => {
    const http = new StubHttp(sse({ choices: [{ index: 0, delta: { content: 'partial' } }] }));
    const deltas = await collect(makeProvider(http).stream(req()));
    expect(deltas.some((d) => d.type === 'text')).toBe(true);
    const last = deltas[deltas.length - 1]!;
    expect(last.type).toBe('error');
    expect(last.finishReason).toBe('error');
  });

  test('reports an error delta when the transport throws mid-stream', async () => {
    const http = new StubHttp(TEXT_FIXTURE, { throwAfter: 2, error: new Error('socket hang up') });
    const deltas = await collect(makeProvider(http).stream(req()));
    const last = deltas[deltas.length - 1]!;
    expect(last.type).toBe('error');
    expect(last.error).toContain('socket hang up');
  });

  test('reports an error delta for an in-band error frame', async () => {
    const http = new StubHttp(sse({ error: { message: 'rate limited', type: 'rate_limit' } }));
    const deltas = await collect(makeProvider(http).stream(req()));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toBe('rate limited');
  });

  test('reports an error delta when no API key is available', async () => {
    const http = new StubHttp(TEXT_FIXTURE);
    const provider = factory.create({} as never, {
      http,
      keychain: { async get() { return null; }, async set() {}, async delete() {} },
      config: { config: {}, layers: [], invalidKeys: [] },
    } as never);
    const deltas = await collect(provider.stream(req()));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toContain('no API key');
    expect(http.streams).toHaveLength(0);
  });

  test('tolerates keep-alive and malformed frames', async () => {
    const http = new StubHttp([
      ': keep-alive\n\n',
      'data: not-json\n\n',
      ...sse({ choices: [{ index: 0, delta: { content: 'ok' } }] }),
      ...sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
    const deltas = await collect(makeProvider(http).stream(req()));
    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text).join('')).toBe('ok');
    expect(deltas[deltas.length - 1]!.type).toBe('done');
  });

  test('handles frames split across chunk boundaries', async () => {
    const whole = sse(
      { choices: [{ index: 0, delta: { content: 'split' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ).join('');
    const mid = Math.floor(whole.length / 3);
    const http = new StubHttp([whole.slice(0, mid), whole.slice(mid, mid * 2), whole.slice(mid * 2)]);
    const deltas = await collect(makeProvider(http).stream(req()));
    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text).join('')).toBe('split');
    expect(deltas[deltas.length - 1]!.type).toBe('done');
  });
});

describe('openai provider — responses API', () => {
  test('translates responses events into stream deltas', async () => {
    const http = new StubHttp(RESPONSES_FIXTURE);
    const deltas = await collect(makeProvider(http, { body: { api: 'responses' } }).stream(req()));

    expect(http.streams[0]!.url).toBe('https://api.openai.com/v1/responses');

    expect(deltas.filter((d) => d.type === 'reasoning').map((d) => d.text).join('')).toBe('thinking…');
    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text).join('')).toBe('Hi there');

    const start = deltas.find((d) => d.type === 'tool_call_start');
    expect(start?.callId).toBe('call_r1');
    expect(start?.name).toBe('read');

    const args = deltas
      .filter((d) => d.type === 'tool_call_delta')
      .map((d) => d.inputDelta)
      .join('');
    expect(args).toBe('{"path":"x.ts"}');
    expect(deltas.some((d) => d.type === 'tool_call_end' && d.callId === 'call_r1')).toBe(true);

    const usage = deltas.find((d) => d.type === 'usage')?.usage;
    expect(usage).toEqual({ input: 20, output: 9, cacheRead: 5, cacheWrite: 0, reasoning: 3 });

    const last = deltas[deltas.length - 1]!;
    expect(last.type).toBe('done');
    expect(last.finishReason).toBe('stop');
  });

  test('builds a responses body with instructions, tools and reasoning', async () => {
    const http = new StubHttp(RESPONSES_FIXTURE);
    await collect(
      makeProvider(http, { body: { api: 'responses' } }).stream(
        req({
          effort: 'medium',
          maxTokens: 512,
          tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
        }),
      ),
    );

    const body = http.streams[0]!.body;
    expect(body['instructions']).toBe('You are Argonaut.');
    expect(body['max_output_tokens']).toBe(512);
    expect(body['reasoning']).toEqual({ effort: 'medium' });
    expect(body['tools']).toEqual([
      { type: 'function', name: 'read', description: 'Read', parameters: { type: 'object' } },
    ]);
    expect(body['input']).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ]);
  });

  test('maps response.failed to an error delta', async () => {
    const http = new StubHttp(
      sse({ type: 'response.failed', response: { status: 'failed', error: { message: 'bad request' } } }),
    );
    const deltas = await collect(makeProvider(http, { body: { api: 'responses' } }).stream(req()));
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toBe('bad request');
  });

  test('maps response.incomplete to a length finish', async () => {
    const http = new StubHttp(sse({ type: 'response.incomplete', response: { status: 'incomplete' } }));
    const deltas = await collect(makeProvider(http, { body: { api: 'responses' } }).stream(req()));
    expect(deltas[deltas.length - 1]).toEqual({ type: 'done', finishReason: 'length' });
  });

  test('replays tool calls and outputs as responses input items', async () => {
    const http = new StubHttp(RESPONSES_FIXTURE);
    const messages: Message[] = [
      { id: 'm1', sessionId: 's', role: 'user', parts: [{ type: 'text', text: 'go' }], createdAt: 0 },
      {
        id: 'm2',
        sessionId: 's',
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'call_a', name: 'read', input: { path: 'a.ts' } }],
        createdAt: 1,
      },
      {
        id: 'm3',
        sessionId: 's',
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'call_a', output: { text: 'body' } }],
        createdAt: 2,
      },
    ];
    await collect(makeProvider(http, { body: { api: 'responses' } }).stream(req({ messages, system: [] })));

    expect(http.streams[0]!.body['input']).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
      { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '{"path":"a.ts"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'body' },
    ]);
  });
});

describe('openai provider — listModels', () => {
  test('maps the /models payload into ModelInfo, merging the catalog', async () => {
    const http = new StubHttp();
    const models = await makeProvider(http).listModels();

    expect(http.gets[0]!.url).toBe('https://api.openai.com/v1/models');
    expect(models.map((m) => m.id)).toEqual(['gpt-5', 'gpt-4.1-mini', 'brand-new-model']);

    const gpt5 = models.find((m) => m.id === 'gpt-5') as ModelInfo;
    expect(gpt5.context).toBe(400_000);
    expect(gpt5.capabilities.reasoning).toBe(true);

    const unknown = models.find((m) => m.id === 'brand-new-model') as ModelInfo;
    expect(unknown.provider).toBe('openai');
    expect(unknown.context).toBeGreaterThan(0);
  });

  test('throws ProviderAuth on 401', async () => {
    const http = new StubHttp([], { status: 401 });
    let caught: unknown;
    try {
      await makeProvider(http).listModels();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgoError);
    expect((caught as ArgoError).code).toBe(Codes.ProviderAuth);
  });
});
