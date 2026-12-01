import { test, expect, describe } from 'bun:test';

import { ProviderRegistry, registry } from '../src/providers/interface.ts';
import type {
  Provider,
  PromptRequest,
  StreamDelta,
  ProviderFactory,
  ProviderCtx,
} from '../src/providers/interface.ts';
import { ArgoError } from '../src/core/errors.ts';

// ---------------------------------------------------------------------------
// Fake provider — offline, deterministic, no network.
// ---------------------------------------------------------------------------

class FakeProvider implements Provider {
  recordedRequests: PromptRequest[] = [];

  constructor(
    public id: string,
    private script: StreamDelta[][] = [
      [
        { type: 'text', text: 'hi' },
        { type: 'done', finishReason: 'stop' },
      ],
    ],
  ) {}

  async listModels() {
    return [];
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.recordedRequests.push(req);
    const steps = this.script[this.recordedRequests.length - 1] ?? this.script[0]!;
    for (const d of steps) yield d;
  }
}

function makeFactory(type: string, provider: Provider): ProviderFactory {
  return { type, create: () => provider };
}

function makeCtx(providers: Record<string, unknown> = {}): ProviderCtx {
  return {
    http: {} as ProviderCtx['http'],
    keychain: {} as ProviderCtx['keychain'],
    config: { config: { providers }, layers: [], invalidKeys: [] } as unknown as ProviderCtx['config'],
  };
}

function req(overrides: Partial<PromptRequest> = {}): PromptRequest {
  return {
    model: 'claude-sonnet-4-5',
    messages: [],
    system: [],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// resolve()
// ---------------------------------------------------------------------------

describe('ProviderRegistry.resolve', () => {
  test('parses provider/model against the bundled catalog', () => {
    const r = new ProviderRegistry();
    const p = new FakeProvider('anthropic');
    r.register(makeFactory('anthropic', p));
    r.setContext(makeCtx());

    const out = r.resolve('anthropic/claude-sonnet-4-5');
    expect(out.provider).toBe(p);
    expect(out.model.id).toBe('claude-sonnet-4-5');
    expect(out.model.provider).toBe('anthropic');
    expect(out.model.context).toBe(200_000);
    expect(out.model.capabilities.tools).toBe(true);
    expect(out.variant).toBeUndefined();
  });

  test('parses provider/model#variant', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('anthropic/claude-sonnet-4-5#thinking');
    expect(out.variant).toBe('thinking');
    expect(out.model.id).toBe('claude-sonnet-4-5');
  });

  test('splits on the first slash so model ids may contain slashes', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openrouter', new FakeProvider('openrouter')));
    r.setContext(makeCtx());

    const out = r.resolve('openrouter/meta-llama/llama-3.3-70b-instruct');
    expect(out.model.id).toBe('meta-llama/llama-3.3-70b-instruct');
    expect(out.model.provider).toBe('openrouter');
    expect(out.model.context).toBe(131_072);
  });

  test('handles a variant on a slash-containing model id', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openrouter', new FakeProvider('openrouter')));
    r.setContext(makeCtx());

    const out = r.resolve('openrouter/meta-llama/llama-3.3-70b-instruct#free');
    expect(out.model.id).toBe('meta-llama/llama-3.3-70b-instruct');
    expect(out.variant).toBe('free');
  });

  test('an empty variant is treated as absent', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    expect(r.resolve('anthropic/claude-sonnet-4-5#').variant).toBeUndefined();
  });

  test('infers the provider for a bare model id', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('claude-sonnet-4-5');
    expect(out.model.provider).toBe('anthropic');
    expect(out.model.id).toBe('claude-sonnet-4-5');
  });

  test('trims surrounding whitespace from the spec', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('  anthropic/claude-sonnet-4-5  ');
    expect(out.model.id).toBe('claude-sonnet-4-5');
  });

  test('throws ConfigInvalid for an unknown provider', () => {
    const r = new ProviderRegistry();
    r.setContext(makeCtx());

    // NOTE: assert on the message, not `.code` — other suites in the repo mock
    // `core/errors.ts` with an empty `Codes` object, which would make the code
    // value undefined when the whole suite runs together.
    expect(() => r.resolve('nope/model')).toThrow(/unknown provider: nope/);
    try {
      r.resolve('nope/model');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).name).toBe('ArgoError');
    }
  });

  test('throws ConfigInvalid for an uninferrable bare model id', () => {
    const r = new ProviderRegistry();
    r.setContext(makeCtx());
    expect(() => r.resolve('mystery-model')).toThrow(/cannot infer provider/);
  });

  test('throws ConfigInvalid for empty or malformed specs', () => {
    const r = new ProviderRegistry();
    r.setContext(makeCtx());
    expect(() => r.resolve('')).toThrow(/invalid model spec/);
    expect(() => r.resolve('   ')).toThrow(/invalid model spec/);
    expect(() => r.resolve('/model')).toThrow(/invalid model spec/);
    expect(() => r.resolve('provider/')).toThrow(/invalid model spec/);
  });

  test('synthesizes a descriptor for an unknown model on a known provider', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('anthropic/brand-new-model');
    expect(out.model.id).toBe('brand-new-model');
    expect(out.model.provider).toBe('anthropic');
    expect(out.model.capabilities.tools).toBe(true);
    expect(out.model.context).toBe(0);
  });

  test('caches provider instances per type', () => {
    const r = new ProviderRegistry();
    let created = 0;
    r.register({
      type: 'anthropic',
      create: () => {
        created++;
        return new FakeProvider('anthropic');
      },
    });
    r.setContext(makeCtx());

    const a = r.resolve('anthropic/claude-sonnet-4-5');
    const b = r.resolve('anthropic/claude-opus-4-1');
    expect(a.provider).toBe(b.provider);
    expect(created).toBe(1);
  });

  test('passes the provider config slice to the factory', () => {
    const r = new ProviderRegistry();
    let seen: unknown;
    r.register({
      type: 'anthropic',
      create: (cfg) => {
        seen = cfg;
        return new FakeProvider('anthropic');
      },
    });
    r.setContext(makeCtx({ anthropic: { baseURL: 'https://example.test', apiKey: 'k' } }));

    r.resolve('anthropic/claude-sonnet-4-5');
    expect(seen).toEqual({ baseURL: 'https://example.test', apiKey: 'k' });
  });

  test('passes an empty config object when the provider has no config', () => {
    const r = new ProviderRegistry();
    let seen: unknown = 'unset';
    r.register({
      type: 'anthropic',
      create: (cfg) => {
        seen = cfg;
        return new FakeProvider('anthropic');
      },
    });
    r.setContext(makeCtx());

    r.resolve('anthropic/claude-sonnet-4-5');
    expect(seen).toEqual({});
  });

  test('requires a context before instantiating a factory', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    expect(() => r.resolve('anthropic/claude-sonnet-4-5')).toThrow(/context not set/);
  });

  test('registerInstance bypasses the factory and the context', () => {
    const r = new ProviderRegistry();
    const p = new FakeProvider('local');
    r.registerInstance(p);

    const out = r.resolve('local/llama3');
    expect(out.provider).toBe(p);
    expect(out.model.id).toBe('llama3');
  });

  test('rejects factories without a type', () => {
    const r = new ProviderRegistry();
    expect(() => r.register({ type: '', create: () => new FakeProvider('x') })).toThrow(
      /non-empty type/,
    );
  });

  test('rejects instances without an id', () => {
    const r = new ProviderRegistry();
    expect(() => r.registerInstance({ id: '' } as Provider)).toThrow(/non-empty id/);
  });

  test('re-registering a factory invalidates the cached instance', () => {
    const r = new ProviderRegistry();
    const first = new FakeProvider('anthropic');
    const second = new FakeProvider('anthropic');
    r.register(makeFactory('anthropic', first));
    r.setContext(makeCtx());
    expect(r.resolve('anthropic/claude-sonnet-4-5').provider).toBe(first);

    r.register(makeFactory('anthropic', second));
    expect(r.resolve('anthropic/claude-sonnet-4-5').provider).toBe(second);
  });

  test('honours providers.<id>.type as an adapter alias', () => {
    const r = new ProviderRegistry();
    const p = new FakeProvider('openai');
    r.register(makeFactory('openai', p));
    r.setContext(makeCtx({ proxy: { type: 'openai', baseURL: 'https://proxy.test' } }));

    const out = r.resolve('proxy/gpt-5');
    expect(out.provider).toBe(p);
    expect(out.model.id).toBe('gpt-5');
    expect(out.model.provider).toBe('proxy');
    expect(r.has('proxy')).toBe(true);
  });

  test('passes the aliased provider its own config slice', () => {
    const r = new ProviderRegistry();
    let seen: unknown;
    r.register({
      type: 'openai',
      create: (cfg) => {
        seen = cfg;
        return new FakeProvider('openai');
      },
    });
    r.setContext(makeCtx({ proxy: { type: 'openai', baseURL: 'https://proxy.test' } }));

    r.resolve('proxy/gpt-5');
    expect(seen).toEqual({ type: 'openai', baseURL: 'https://proxy.test' });
  });

  test('applies providers.<id>.models overrides to the descriptor', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(
      makeCtx({
        anthropic: {
          models: { 'claude-sonnet-4-5': { context: 999_999, inputCost: 0.5 } },
        },
      }),
    );

    const out = r.resolve('anthropic/claude-sonnet-4-5');
    expect(out.model.context).toBe(999_999);
    expect(out.model.inputCost).toBe(0.5);
    // Untouched fields survive the patch.
    expect(out.model.maxOutput).toBe(64_000);
    expect(out.model.capabilities.vision).toBe(true);
  });

  test('model overrides match case-insensitively', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx({ anthropic: { models: { 'Claude-Sonnet-4-5': { context: 1234 } } } }));

    expect(r.resolve('anthropic/claude-sonnet-4-5').model.context).toBe(1234);
  });

  test('does not mutate the frozen bundled catalog when patching', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx({ anthropic: { models: { 'claude-sonnet-4-5': { context: 1 } } } }));

    r.resolve('anthropic/claude-sonnet-4-5');
    // A second registry without overrides still sees the pristine catalog.
    const plain = new ProviderRegistry();
    plain.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    plain.setContext(makeCtx());
    expect(plain.resolve('anthropic/claude-sonnet-4-5').model.context).toBe(200_000);
  });

  test('a custom model declared in config is resolvable by bare id', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openai', new FakeProvider('openai')));
    r.setContext(makeCtx({ openai: { models: { 'my-finetune': { context: 8192 } } } }));

    const out = r.resolve('my-finetune');
    expect(out.model.provider).toBe('openai');
    expect(out.model.id).toBe('my-finetune');
    expect(out.model.context).toBe(8192);
  });

  test('a custom model on a known provider gets its override applied', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openai', new FakeProvider('openai')));
    r.setContext(makeCtx({ openai: { models: { 'my-finetune': { context: 8192, maxOutput: 512 } } } }));

    const out = r.resolve('openai/my-finetune');
    expect(out.model.context).toBe(8192);
    expect(out.model.maxOutput).toBe(512);
  });
});

// ---------------------------------------------------------------------------
// fallbackChain()
// ---------------------------------------------------------------------------

describe('ProviderRegistry.fallbackChain', () => {
  test('returns primary first, then fallbacks in order', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.register(makeFactory('openai', new FakeProvider('openai')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-sonnet-4-5', ['openai/gpt-5']);
    expect(chain.map((c) => c.spec)).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
    expect(chain[0]!.model.provider).toBe('anthropic');
    expect(chain[1]!.model.provider).toBe('openai');
    expect(chain[0]!.provider).toBeInstanceOf(FakeProvider);
  });

  test('preserves variants in the chain', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-sonnet-4-5#fast', []);
    expect(chain[0]!.variant).toBe('fast');
    expect(chain[0]!.spec).toBe('anthropic/claude-sonnet-4-5#fast');
  });

  test('deduplicates repeated specs', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-sonnet-4-5', [
      'anthropic/claude-sonnet-4-5',
      'anthropic/claude-sonnet-4-5',
    ]);
    expect(chain).toHaveLength(1);
  });

  test('skips unresolvable fallbacks but keeps the primary', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-sonnet-4-5', ['ghost/model', '']);
    expect(chain.map((c) => c.spec)).toEqual(['anthropic/claude-sonnet-4-5']);
  });

  test('throws when the primary cannot resolve', () => {
    const r = new ProviderRegistry();
    r.setContext(makeCtx());
    expect(() => r.fallbackChain('ghost/model', [])).toThrow(/unknown provider/);
  });

  test('tolerates a missing fallbacks array', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());
    expect(r.fallbackChain('anthropic/claude-sonnet-4-5', undefined as unknown as string[])).toHaveLength(1);
  });

  test('builds a three-deep chain across distinct providers', () => {
    const r = new ProviderRegistry();
    for (const id of ['anthropic', 'openai', 'google']) {
      r.register(makeFactory(id, new FakeProvider(id)));
    }
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-sonnet-4-5', [
      'openai/gpt-5',
      'google/gemini-2.5-pro',
    ]);
    expect(chain.map((c) => c.model.provider)).toEqual(['anthropic', 'openai', 'google']);
  });
});

// ---------------------------------------------------------------------------
// Provider.stream contract
// ---------------------------------------------------------------------------

describe('Provider.stream contract', () => {
  test('a provider emits a terminal done delta last', async () => {
    const p = new FakeProvider('anthropic');
    const deltas: StreamDelta[] = [];
    for await (const d of p.stream(req())) deltas.push(d);

    expect(deltas.at(-1)!.type).toBe('done');
    expect(deltas.filter((d) => d.type === 'done')).toHaveLength(1);
  });

  test('a provider can emit a terminal error delta', async () => {
    const p = new FakeProvider('anthropic', [[{ type: 'error', error: 'boom' }]]);
    const deltas: StreamDelta[] = [];
    for await (const d of p.stream(req())) deltas.push(d);

    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toBe('boom');
  });

  test('streams tool-call deltas in order', async () => {
    const p = new FakeProvider('anthropic', [
      [
        { type: 'tool_call_start', callId: 'c1', name: 'read' },
        { type: 'tool_call_delta', callId: 'c1', inputDelta: '{"path":' },
        { type: 'tool_call_delta', callId: 'c1', inputDelta: '"a.ts"}' },
        { type: 'tool_call_end', callId: 'c1' },
        { type: 'done', finishReason: 'tool_calls' },
      ],
    ]);
    const deltas: StreamDelta[] = [];
    for await (const d of p.stream(req())) deltas.push(d);

    expect(deltas.map((d) => d.type)).toEqual([
      'tool_call_start',
      'tool_call_delta',
      'tool_call_delta',
      'tool_call_end',
      'done',
    ]);
    expect(deltas.at(-1)!.finishReason).toBe('tool_calls');
  });

  test('recordedRequests captures the request for assertions', async () => {
    const p = new FakeProvider('anthropic');
    const r = req({
      system: ['be nice'],
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      effort: 'high',
      maxTokens: 1024,
      cacheHints: true,
    });
    for await (const _ of p.stream(r)) {
      /* drain */
    }

    expect(p.recordedRequests).toHaveLength(1);
    expect(p.recordedRequests[0]!.system).toEqual(['be nice']);
    expect(p.recordedRequests[0]!.effort).toBe('high');
    expect(p.recordedRequests[0]!.cacheHints).toBe(true);
    expect(p.recordedRequests[0]!.maxTokens).toBe(1024);
  });
});

// ---------------------------------------------------------------------------
// Introspection + shared singleton
// ---------------------------------------------------------------------------

describe('registry introspection', () => {
  test('the shared registry is a ProviderRegistry instance', () => {
    expect(registry).toBeInstanceOf(ProviderRegistry);
  });

  test('types() lists registered factories sorted and deduped', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openai', new FakeProvider('openai')));
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.registerInstance(new FakeProvider('local'));

    expect(r.types()).toEqual(['anthropic', 'local', 'openai']);
    expect(r.has('openai')).toBe(true);
    expect(r.has('nope')).toBe(false);
  });

  test('a factory and an instance with the same id collapse to one type', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.registerInstance(new FakeProvider('anthropic'));
    expect(r.types()).toEqual(['anthropic']);
  });
});
