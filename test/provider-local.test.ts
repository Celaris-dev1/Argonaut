/**
 * provider-local tests — fully offline.
 *
 * Discovery is driven by an injected `fetch` stub, and streaming is driven by a
 * stub `HttpClient` that replays canned frames. No sockets are opened, so the
 * suite is deterministic on any machine (even one with Ollama running).
 */
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_ENDPOINTS,
  LocalProvider,
  PROBE_TIMEOUT_MS,
  discoverLocal,
  discoveredModels,
  factory,
  providerFor,
  registerDiscovered,
} from '../src/providers/local.ts';
import type { LocalEndpoint } from '../src/providers/local.ts';
import type { Message } from '../src/core/types.ts';
import type { PromptRequest, StreamDelta } from '../src/providers/interface.ts';

/* ------------------------------------------------------------------ */
/* Stubs                                                               */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Minimal HttpClient stand-in that replays pre-encoded chunks. */
class StubHttp {
  readonly streams: Recorded[] = [];

  constructor(
    private readonly chunks: string[] = [],
    private readonly opts: { throwAfter?: number; error?: unknown } = {},
  ) {}

  async *postStream(
    url: string,
    init: { headers?: Record<string, string>; body?: unknown; signal: AbortSignal },
  ): AsyncIterable<Uint8Array> {
    this.streams.push({ url, headers: init.headers ?? {}, body: init.body });
    let sent = 0;
    for (const chunk of this.chunks) {
      if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
        throw this.opts.error ?? new Error('connection reset');
      }
      sent += 1;
      yield encoder.encode(chunk);
    }
    if (this.opts.throwAfter !== undefined && sent >= this.opts.throwAfter) {
      throw this.opts.error ?? new Error('connection reset');
    }
  }

  async postJson<T>(): Promise<T> {
    return {} as T;
  }

  async get(): Promise<Response> {
    return new Response('');
  }
}

/** Build a fetch stub from a URL → payload map. Unknown URLs reject. */
function fetchStub(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!(url in routes)) throw new Error(`unexpected fetch: ${url}`);
    const payload = routes[url];
    if (payload instanceof Error) throw payload;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

function userMessage(text: string): Message {
  return {
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: 0,
  };
}

function request(overrides: Partial<PromptRequest> = {}): PromptRequest {
  return {
    model: 'llama3.2',
    messages: [userMessage('hello')],
    system: ['be terse'],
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

const OLLAMA: LocalEndpoint = DEFAULT_ENDPOINTS[0]!;
const LMSTUDIO: LocalEndpoint = DEFAULT_ENDPOINTS[1]!;
const VLLM: LocalEndpoint = DEFAULT_ENDPOINTS[2]!;

/* ------------------------------------------------------------------ */
/* Discovery                                                           */
/* ------------------------------------------------------------------ */

describe('discoverLocal', () => {
  test('probes the documented ports with a 500 ms budget', () => {
    expect(PROBE_TIMEOUT_MS).toBe(500);
    expect(DEFAULT_ENDPOINTS.map((e) => e.baseURL)).toEqual([
      'http://localhost:11434',
      'http://localhost:1234',
      'http://localhost:8000',
    ]);
    expect(DEFAULT_ENDPOINTS.map((e) => e.id)).toEqual(['ollama', 'lmstudio', 'vllm']);
  });

  test('registers models from every reachable server', async () => {
    const fetchImpl = fetchStub({
      'http://localhost:11434/api/tags': {
        models: [
          { name: 'llama3.2:latest', details: { family: 'llama' } },
          { name: 'llava:7b' },
        ],
      },
      'http://localhost:1234/v1/models': {
        data: [{ id: 'qwen2.5-coder-7b-instruct', max_context_length: 32768 }],
      },
      'http://localhost:8000/v1/models': {
        data: [{ id: 'mistral-7b', max_model_len: 16384 }],
      },
    });

    const servers = await discoverLocal({ fetchImpl });
    expect(servers.map((s) => s.endpoint.id)).toEqual(['ollama', 'lmstudio', 'vllm']);

    const models = discoveredModels(servers);
    expect(models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      'ollama/llama3.2:latest',
      'ollama/llava:7b',
      'lmstudio/qwen2.5-coder-7b-instruct',
      'vllm/mistral-7b',
    ]);

    const lmstudio = models.find((m) => m.provider === 'lmstudio')!;
    expect(lmstudio.context).toBe(32768);
    expect(lmstudio.inputCost).toBe(0);
    expect(lmstudio.outputCost).toBe(0);
    expect(lmstudio.capabilities.tools).toBe(true);

    // Vision heuristic picks up llava.
    expect(models.find((m) => m.id === 'llava:7b')!.capabilities.vision).toBe(true);
    expect(models.find((m) => m.id === 'llama3.2:latest')!.capabilities.vision).toBe(false);
  });

  test('skips unreachable servers without throwing', async () => {
    const fetchImpl = fetchStub({
      'http://localhost:11434/api/tags': { models: [{ name: 'llama3.2' }] },
      // 1234 and 8000 are absent → the stub rejects.
    });

    const servers = await discoverLocal({ fetchImpl });
    expect(servers).toHaveLength(1);
    expect(servers[0]!.endpoint.id).toBe('ollama');
  });

  test('ignores servers that answer with an empty model list', async () => {
    const fetchImpl = fetchStub({
      'http://localhost:11434/api/tags': { models: [] },
      'http://localhost:1234/v1/models': { data: [] },
      'http://localhost:8000/v1/models': { data: [{ id: 'x' }] },
    });
    const servers = await discoverLocal({ fetchImpl });
    expect(servers.map((s) => s.endpoint.id)).toEqual(['vllm']);
  });

  test('honours the probe timeout for a hanging server', async () => {
    const hanging = (async (_input: unknown, init?: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return new Response('{}');
    }) as unknown as typeof fetch;

    const started = Date.now();
    const servers = await discoverLocal({
      endpoints: [OLLAMA],
      timeoutMs: 25,
      fetchImpl: hanging,
    });
    const elapsed = Date.now() - started;
    expect(servers).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });

  test('treats non-2xx responses as absent', async () => {
    const fetchImpl = (async () =>
      new Response('nope', { status: 503 })) as unknown as typeof fetch;
    expect(await discoverLocal({ endpoints: [LMSTUDIO], fetchImpl })).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* OpenAI-compatible streaming (LM Studio / vLLM)                      */
/* ------------------------------------------------------------------ */

describe('LocalProvider — OpenAI-compatible', () => {
  test('streams text, usage and a terminal done', async () => {
    const http = new StubHttp([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const provider = providerFor(LMSTUDIO, {}, { http } as never);

    const deltas = await collect(provider.stream(request({ model: 'qwen2.5-coder' })));

    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text)).toEqual(['Hel', 'lo']);
    const usage = deltas.find((d) => d.type === 'usage')!.usage!;
    expect(usage.input).toBe(7);
    expect(usage.output).toBe(2);
    expect(deltas.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' });

    expect(http.streams).toHaveLength(1);
    expect(http.streams[0]!.url).toBe('http://localhost:1234/v1/chat/completions');
    const body = http.streams[0]!.body as Record<string, unknown>;
    expect(body['model']).toBe('qwen2.5-coder');
    expect(body['stream']).toBe(true);
    expect(body['messages']).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hello' },
    ]);
  });

  test('emits reasoning deltas', async () => {
    const http = new StubHttp([
      'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const provider = providerFor(VLLM, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));

    expect(deltas.find((d) => d.type === 'reasoning')!.text).toBe('thinking...');
    expect(deltas.find((d) => d.type === 'text')!.text).toBe('answer');
    expect(deltas.at(-1)!.type).toBe('done');
  });

  test('expands streamed tool calls into start/delta/end triples', async () => {
    const http = new StubHttp([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const provider = providerFor(LMSTUDIO, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));

    const start = deltas.find((d) => d.type === 'tool_call_start')!;
    expect(start).toMatchObject({ callId: 'call_a', name: 'read' });
    const args = deltas
      .filter((d) => d.type === 'tool_call_delta')
      .map((d) => d.inputDelta)
      .join('');
    expect(JSON.parse(args)).toEqual({ path: 'a.ts' });
    expect(deltas.find((d) => d.type === 'tool_call_end')).toMatchObject({ callId: 'call_a' });
    expect(deltas.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' });
  });

  test('passes tool schemas through in OpenAI shape', async () => {
    const http = new StubHttp(['data: [DONE]\n\n']);
    const provider = providerFor(LMSTUDIO, {}, { http } as never);
    await collect(
      provider.stream(
        request({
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
    const body = http.streams[0]!.body as Record<string, unknown>;
    expect(body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ]);
  });

  test('surfaces an in-band error frame as error + done', async () => {
    const http = new StubHttp(['data: {"error":{"message":"model not loaded"}}\n\n']);
    const provider = providerFor(LMSTUDIO, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));
    expect(deltas[0]).toMatchObject({ type: 'error', error: 'model not loaded' });
    expect(deltas.at(-1)).toMatchObject({ type: 'done', finishReason: 'error' });
  });

  test('throws ProviderStreamCut when the stream dies mid-flight', async () => {
    const http = new StubHttp(['data: {"choices":[{"delta":{"content":"par"}}]}\n\n'], {
      throwAfter: 1,
      error: new Error('socket hang up'),
    });
    const provider = providerFor(LMSTUDIO, {}, { http } as never);
    await expect(collect(provider.stream(request()))).rejects.toMatchObject({
      code: 'provider.stream_cut',
    });
  });

  test('honours an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const http = new StubHttp(['data: {"choices":[{"delta":{"content":"x"}}]}\n\n']);
    const provider = providerFor(LMSTUDIO, {}, { http } as never);
    await expect(
      collect(provider.stream(request({ signal: controller.signal }))),
    ).rejects.toMatchObject({ code: 'abort' });
  });
});

/* ------------------------------------------------------------------ */
/* Ollama streaming                                                    */
/* ------------------------------------------------------------------ */

describe('LocalProvider — Ollama', () => {
  test('streams newline-delimited JSON with usage and done', async () => {
    const http = new StubHttp([
      '{"message":{"role":"assistant","content":"Hi"}}\n',
      '{"message":{"role":"assistant","content":" there"}}\n',
      '{"done":true,"done_reason":"stop","prompt_eval_count":11,"eval_count":3}\n',
    ]);
    const provider = providerFor(OLLAMA, {}, { http } as never);
    const deltas = await collect(provider.stream(request({ model: 'llama3.2' })));

    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text)).toEqual(['Hi', ' there']);
    expect(deltas.find((d) => d.type === 'usage')!.usage).toMatchObject({ input: 11, output: 3 });
    expect(deltas.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' });

    expect(http.streams[0]!.url).toBe('http://localhost:11434/api/chat');
    const body = http.streams[0]!.body as Record<string, unknown>;
    expect(body['model']).toBe('llama3.2');
    expect(body['stream']).toBe(true);
  });

  test('emits thinking as reasoning', async () => {
    const http = new StubHttp([
      '{"message":{"thinking":"hmm"}}\n',
      '{"message":{"content":"ok"},"done":true}\n',
    ]);
    const provider = providerFor(OLLAMA, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));
    expect(deltas.find((d) => d.type === 'reasoning')!.text).toBe('hmm');
    expect(deltas.find((d) => d.type === 'text')!.text).toBe('ok');
  });

  test('expands Ollama tool calls', async () => {
    const http = new StubHttp([
      '{"message":{"tool_calls":[{"function":{"name":"glob","arguments":{"pattern":"*.ts"}}}]},"done":true}\n',
    ]);
    const provider = providerFor(OLLAMA, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));

    expect(deltas.find((d) => d.type === 'tool_call_start')).toMatchObject({ name: 'glob' });
    const args = deltas.find((d) => d.type === 'tool_call_delta')!.inputDelta!;
    expect(JSON.parse(args)).toEqual({ pattern: '*.ts' });
    expect(deltas.find((d) => d.type === 'tool_call_end')).toBeDefined();
    expect(deltas.at(-1)!.type).toBe('done');
  });

  test('throws ProviderStreamCut when done never arrives', async () => {
    const http = new StubHttp(['{"message":{"content":"partial"}}\n']);
    const provider = providerFor(OLLAMA, {}, { http } as never);
    await expect(collect(provider.stream(request()))).rejects.toMatchObject({
      code: 'provider.stream_cut',
    });
  });

  test('surfaces an in-band error', async () => {
    const http = new StubHttp(['{"error":"model \\"ghost\\" not found"}\n']);
    const provider = providerFor(OLLAMA, {}, { http } as never);
    const deltas = await collect(provider.stream(request()));
    expect(deltas[0]).toMatchObject({ type: 'error' });
    expect(deltas.at(-1)).toMatchObject({ type: 'done', finishReason: 'error' });
  });
});

/* ------------------------------------------------------------------ */
/* Factory & misc                                                      */
/* ------------------------------------------------------------------ */

const stubCtx = { http: new StubHttp(), keychain: {}, config: {} } as never;

describe('factory', () => {
  test('is registered under the local type', () => {
    expect(factory.type).toBe('local');
  });

  test('selects Ollama by default', () => {
    const provider = factory.create({}, stubCtx) as LocalProvider;
    expect(provider.id).toBe('ollama');
  });

  test('selects the endpoint matching a configured baseURL', () => {
    expect((factory.create({ baseURL: 'http://localhost:1234' }, stubCtx) as LocalProvider).id).toBe('lmstudio');
    expect((factory.create({ baseURL: 'http://localhost:8000/' }, stubCtx) as LocalProvider).id).toBe('vllm');
  });

  test('infers the protocol for an unknown baseURL', () => {
    expect((factory.create({ baseURL: 'http://localhost:11434' }, stubCtx) as LocalProvider).id).toBe('ollama');
    expect((factory.create({ baseURL: 'http://10.0.0.5:9000' }, stubCtx) as LocalProvider).id).toBe('local');
  });

  test('countTokens approximates from text parts', async () => {
    const provider = providerFor(OLLAMA);
    const tokens = await provider.countTokens!([userMessage('abcdefgh')]);
    expect(tokens).toBe(2);
  });

  test('registerDiscovered registers one instance per server', async () => {
    const fetchImpl = fetchStub({
      'http://localhost:11434/api/tags': { models: [{ name: 'llama3.2' }] },
      'http://localhost:8000/v1/models': { data: [{ id: 'mistral-7b' }] },
    });
    const servers = await discoverLocal({ fetchImpl });
    const registered: string[] = [];
    const ids = registerDiscovered(
      { registerInstance: (p) => registered.push(p.id) },
      servers,
    );
    expect(ids).toEqual(['ollama', 'vllm']);
    expect(registered).toEqual(['ollama', 'vllm']);
  });

  test('listModels returns an empty list when the server is down', async () => {
    // Port 1 is reserved and never listening in CI.
    const provider = new LocalProvider({ ...OLLAMA, baseURL: 'http://127.0.0.1:1' });
    expect(await provider.listModels()).toEqual([]);
  });
});
