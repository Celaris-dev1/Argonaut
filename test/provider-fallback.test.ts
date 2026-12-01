/**
 * provider-fallback tests — offline, deterministic, fake providers only.
 */
import { describe, expect, test } from 'bun:test';
import { ArgoError, Codes } from '../src/core/errors.ts';
import { streamWithFallback } from '../src/providers/fallback.ts';
import type { PromptRequest, Provider, ResolvedModel, StreamDelta } from '../src/providers/interface.ts';
import type { ModelInfo } from '../src/core/types.ts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

type Script = (call: number, signal: AbortSignal) => AsyncIterable<StreamDelta>;

function model(id: string): ModelInfo {
  return {
    id,
    provider: 'fake',
    context: 1000,
    maxOutput: 100,
    inputCost: 0,
    outputCost: 0,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
  };
}

class ScriptedProvider implements Provider {
  calls = 0;
  readonly id: string;
  constructor(id: string, private script: Script) {
    this.id = id;
  }
  async listModels(): Promise<ModelInfo[]> {
    return [model(this.id)];
  }
  stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    const n = this.calls++;
    return this.script(n, req.signal);
  }
}

function chainOf(...providers: Provider[]): ResolvedModel[] {
  return providers.map((provider, i) => ({
    provider,
    model: model(`m${i}`),
    spec: `fake/m${i}`,
  }));
}

function request(signal = new AbortController().signal): PromptRequest {
  return { model: 'ignored', messages: [], system: [], tools: [], signal };
}

async function* deltas(...items: StreamDelta[]): AsyncIterable<StreamDelta> {
  for (const item of items) yield item;
}

async function collect(iter: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const d of iter) out.push(d);
  return out;
}

const fast = { backoffMs: [1, 1, 1] as const };

function httpError(status: number): ArgoError {
  const err = new ArgoError(Codes.ProviderHttp, `http ${status}`);
  (err as ArgoError & { status?: number }).status = status;
  return err;
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('streamWithFallback', () => {
  test('streams from the primary provider without retrying', async () => {
    const primary = new ScriptedProvider('a', () =>
      deltas({ type: 'text', text: 'hi' }, { type: 'done', finishReason: 'stop' }),
    );
    const retries: Array<[number, unknown]> = [];

    const out = await collect(
      streamWithFallback(chainOf(primary), request(), (a, e) => retries.push([a, e]), fast),
    );

    expect(out.map((d) => d.type)).toEqual(['text', 'done']);
    expect(out[0]!.text).toBe('hi');
    expect(primary.calls).toBe(1);
    expect(retries).toEqual([]);
  });

  test('retries a 429 three times then advances to the next provider', async () => {
    const primary = new ScriptedProvider('a', () => {
      throw httpError(429);
    });
    const secondary = new ScriptedProvider('b', () =>
      deltas({ type: 'text', text: 'ok' }, { type: 'done', finishReason: 'stop' }),
    );
    const retries: Array<[number, unknown]> = [];

    const out = await collect(
      streamWithFallback(chainOf(primary, secondary), request(), (a, e) => retries.push([a, e]), fast),
    );

    expect(out.map((d) => d.type)).toEqual(['text', 'done']);
    expect(primary.calls).toBe(4); // 1 attempt + 3 retries
    expect(secondary.calls).toBe(1);
    expect(retries.map(([a]) => a)).toEqual([1, 2, 3, 4]);
    expect((retries[0]![1] as ArgoError).code).toBe(Codes.ProviderHttp);
  });

  test('retries a 5xx and succeeds on the same provider', async () => {
    const primary = new ScriptedProvider('a', (n) =>
      n === 0
        ? (async function* () {
            throw httpError(503);
          })()
        : deltas({ type: 'text', text: 'recovered' }, { type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual(['text', 'done']);
    expect(out[0]!.text).toBe('recovered');
    expect(primary.calls).toBe(2);
  });

  test('does not retry a non-transient auth failure', async () => {
    const primary = new ScriptedProvider('a', () => {
      throw new ArgoError(Codes.ProviderAuth, 'bad key');
    });
    const secondary = new ScriptedProvider('b', () =>
      deltas({ type: 'done', finishReason: 'stop' }),
    );
    const retries: Array<[number, unknown]> = [];

    const out = await collect(
      streamWithFallback(chainOf(primary, secondary), request(), (a, e) => retries.push([a, e]), fast),
    );

    expect(out.map((d) => d.type)).toEqual(['done']);
    expect(primary.calls).toBe(1);
    expect(retries).toHaveLength(1); // only the chain advance
    expect((retries[0]![1] as ArgoError).code).toBe(Codes.ProviderAuth);
  });

  test('re-emits a tool call cut mid-argument exactly once', async () => {
    const primary = new ScriptedProvider('a', (n) =>
      n === 0
        ? deltas(
            { type: 'tool_call_start', callId: 'c1', name: 'read' },
            { type: 'tool_call_delta', callId: 'c1', inputDelta: '{"pa' },
          )
        : deltas(
            { type: 'tool_call_start', callId: 'c1', name: 'read' },
            { type: 'tool_call_delta', callId: 'c1', inputDelta: '{"path":"a.ts"}' },
            { type: 'tool_call_end', callId: 'c1', name: 'read' },
            { type: 'done', finishReason: 'tool_calls' },
          ),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual([
      'tool_call_start',
      'tool_call_delta',
      'tool_call_end',
      'done',
    ]);
    expect(out[1]!.inputDelta).toBe('{"path":"a.ts"}');
    expect(primary.calls).toBe(2);
  });

  test('suppresses already-delivered text when a stream is cut', async () => {
    const primary = new ScriptedProvider('a', (n) =>
      n === 0
        ? deltas({ type: 'text', text: 'Hel' })
        : deltas({ type: 'text', text: 'Hello' }, { type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));
    const text = out.filter((d) => d.type === 'text').map((d) => d.text).join('');

    expect(text).toBe('Hello');
    expect(out.at(-1)!.type).toBe('done');
  });

  test('flushes a buffered tool call when the provider ends with done', async () => {
    const primary = new ScriptedProvider('a', () =>
      deltas(
        { type: 'tool_call_start', callId: 'c1', name: 'glob' },
        { type: 'tool_call_delta', callId: 'c1', inputDelta: '{"pattern":"*"}' },
        { type: 'done', finishReason: 'tool_calls' },
      ),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual([
      'tool_call_start',
      'tool_call_delta',
      'tool_call_end',
      'done',
    ]);
    expect(out[2]!.callId).toBe('c1');
  });

  test('treats an error delta with a 500 as retryable', async () => {
    const primary = new ScriptedProvider('a', (n) =>
      n === 0
        ? deltas({ type: 'error', error: 'upstream 500' })
        : deltas({ type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual(['done']);
    expect(primary.calls).toBe(2);
  });

  test('does not retry an error delta carrying a 4xx status', async () => {
    const primary = new ScriptedProvider('a', () => deltas({ type: 'error', error: '400 bad request' }));
    const secondary = new ScriptedProvider('b', () => deltas({ type: 'done', finishReason: 'stop' }));
    const retries: Array<[number, unknown]> = [];

    const out = await collect(
      streamWithFallback(chainOf(primary, secondary), request(), (a, e) => retries.push([a, e]), fast),
    );

    expect(out.map((d) => d.type)).toEqual(['done']);
    expect(primary.calls).toBe(1); // permanent failure: no retries
    expect(retries).toHaveLength(1); // only the chain advance
    expect((retries[0]![1] as ArgoError).code).toBe(Codes.ProviderHttp);
  });

  test('classifies a 401 error delta as an auth failure', async () => {
    const primary = new ScriptedProvider('a', () => deltas({ type: 'error', error: '401 unauthorized' }));
    const secondary = new ScriptedProvider('b', () => deltas({ type: 'done', finishReason: 'stop' }));

    const out = await collect(streamWithFallback(chainOf(primary, secondary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual(['done']);
    expect(primary.calls).toBe(1);
  });

  test('does not re-emit usage when a stream is cut after reporting it', async () => {
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    const primary = new ScriptedProvider('a', (n) =>
      n === 0
        ? deltas({ type: 'usage', usage })
        : deltas({ type: 'usage', usage }, { type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual(['usage', 'done']);
    expect(primary.calls).toBe(2);
  });

  test('forwards the next provider text in full after a hand-off', async () => {
    const primary = new ScriptedProvider('a', () => deltas({ type: 'text', text: 'Hel' }));
    const secondary = new ScriptedProvider('b', () =>
      deltas({ type: 'text', text: 'Hello' }, { type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary, secondary), request(), () => {}, fast));
    const text = out.filter((d) => d.type === 'text').map((d) => d.text).join('');

    // A different model's output is unrelated, so it is not prefix-suppressed.
    expect(text).toBe('HelHello');
    expect(out.at(-1)!.type).toBe('done');
  });

  test('throws the last error when the whole chain fails', async () => {
    const a = new ScriptedProvider('a', () => {
      throw httpError(500);
    });
    const b = new ScriptedProvider('b', () => {
      throw new ArgoError(Codes.ProviderAuth, 'nope');
    });

    const err = await collect(streamWithFallback(chainOf(a, b), request(), () => {}, fast)).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe(Codes.ProviderAuth);
    expect(a.calls).toBe(4);
    expect(b.calls).toBe(1);
  });

  test('honours an abort during backoff without retrying further', async () => {
    const controller = new AbortController();
    const primary = new ScriptedProvider('a', () => {
      throw httpError(429);
    });
    const secondary = new ScriptedProvider('b', () => deltas({ type: 'done', finishReason: 'stop' }));

    const iter = streamWithFallback(
      chainOf(primary, secondary),
      request(controller.signal),
      () => controller.abort(),
      { backoffMs: [10_000] },
    );

    const err = await collect(iter).catch((e: unknown) => e);

    expect((err as ArgoError).code).toBe(Codes.Abort);
    expect(primary.calls).toBe(1);
    expect(secondary.calls).toBe(0);
  });

  test('honours an abort raised mid-stream', async () => {
    const controller = new AbortController();
    const primary = new ScriptedProvider('a', async function* () {
      yield { type: 'text', text: 'a' };
      controller.abort();
      yield { type: 'text', text: 'b' };
      yield { type: 'done', finishReason: 'stop' };
    });

    const err = await collect(
      streamWithFallback(chainOf(primary), request(controller.signal), () => {}, fast),
    ).catch((e: unknown) => e);

    expect((err as ArgoError).code).toBe(Codes.Abort);
  });

  test('rejects an empty chain', async () => {
    const err = await collect(streamWithFallback([], request(), () => {})).catch((e: unknown) => e);
    expect((err as ArgoError).code).toBe(Codes.ProviderHttp);
  });

  test('retargets the request model per chain entry', async () => {
    const seen: string[] = [];
    const a = new ScriptedProvider('a', () => {
      throw httpError(500);
    });
    const b = new ScriptedProvider('b', () => deltas({ type: 'done', finishReason: 'stop' }));

    const chain = chainOf(a, b);
    const req = request();
    const spy: ResolvedModel[] = chain.map((entry) => ({
      ...entry,
      provider: {
        ...entry.provider,
        stream: (r: PromptRequest) => {
          seen.push(r.model);
          return entry.provider.stream(r);
        },
      } as Provider,
    }));

    await collect(streamWithFallback(spy, req, () => {}, { ...fast, maxRetries: 0 }));

    expect(seen).toEqual(['m0', 'm1']);
    expect(req.model).toBe('ignored'); // original request untouched
  });
});

describe('streamWithFallback backoff', () => {
  test('uses the 1s/2s/4s schedule by default', async () => {
    const primary = new ScriptedProvider('a', () => {
      throw httpError(429);
    });
    const secondary = new ScriptedProvider('b', () => deltas({ type: 'done', finishReason: 'stop' }));
    const slept: number[] = [];

    await collect(
      streamWithFallback(chainOf(primary, secondary), request(), () => {}, {
        sleep: async (ms) => {
          slept.push(ms);
        },
      }),
    );

    expect(slept).toEqual([1000, 2000, 4000]);
  });

  test('retries a stream that ends without a terminal event', async () => {
    const primary = new ScriptedProvider('a', (n) =>
      n === 0 ? deltas({ type: 'text', text: 'x' }) : deltas({ type: 'done', finishReason: 'stop' }),
    );

    const out = await collect(streamWithFallback(chainOf(primary), request(), () => {}, fast));

    expect(out.map((d) => d.type)).toEqual(['text', 'done']);
    expect(primary.calls).toBe(2);
  });
});
