import { test, expect, describe, mock, beforeEach } from 'bun:test';

// ---------------------------------------------------------------------------
// Stubs for modules owned by other bots (may not exist yet).
// ---------------------------------------------------------------------------

mock.module('../src/core/errors.ts', () => {
  class ArgoError extends Error {
    constructor(
      public code: string,
      message: string,
      public cause?: unknown,
    ) {
      super(message);
      this.name = 'ArgoError';
    }
  }
  const Codes = {
    ConfigInvalid: 'config.invalid',
    ProviderHttp: 'provider.http',
    ProviderStreamCut: 'provider.stream_cut',
    ProviderAuth: 'provider.auth',
    PermissionDenied: 'permission.denied',
    BudgetExceeded: 'budget.exceeded',
    TurnLimit: 'turn_limit.exceeded',
    ToolFailed: 'tool.failed',
    StaleFile: 'tool.stale_file',
    Abort: 'abort',
  } as const;
  return { ArgoError, Codes };
});

// A tiny catalog: `anthropic/claude-x` and a slash-containing openrouter id.
const CATALOG: Record<string, any> = {
  'anthropic/claude-x': {
    id: 'claude-x',
    provider: 'anthropic',
    context: 200000,
    maxOutput: 8192,
    inputCost: 3,
    outputCost: 15,
    capabilities: { tools: true, vision: true, reasoning: true, attachments: true },
  },
  'openrouter/meta-llama/llama-3.1-70b': {
    id: 'meta-llama/llama-3.1-70b',
    provider: 'openrouter',
    context: 128000,
    maxOutput: 4096,
    inputCost: 0.5,
    outputCost: 1,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
  },
};

mock.module('../src/providers/models.ts', () => ({
  lookup: (provider: string, modelId: string) => {
    if (provider === '') {
      // Bare-id inference: search by model id suffix.
      for (const m of Object.values(CATALOG)) {
        if (m.id === modelId) return m;
      }
      return undefined;
    }
    return CATALOG[`${provider}/${modelId}`];
  },
}));

const { ProviderRegistry, registry } = await import('../src/providers/interface.ts');
type Provider = import('../src/providers/interface.ts').Provider;
type StreamDelta = import('../src/providers/interface.ts').StreamDelta;
type PromptRequest = import('../src/providers/interface.ts').PromptRequest;

// ---------------------------------------------------------------------------
// Fake provider
// ---------------------------------------------------------------------------

class FakeProvider implements Provider {
  constructor(
    public id: string,
    private script: StreamDelta[][] = [[{ type: 'text', text: 'hi' }, { type: 'done', finishReason: 'stop' }]],
  ) {}
  recordedRequests: PromptRequest[] = [];
  async listModels() {
    return Object.values(CATALOG).filter((m) => m.provider === this.id);
  }
  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.recordedRequests.push(req);
    const steps = this.script[this.recordedRequests.length - 1] ?? this.script[0]!;
    for (const d of steps) yield d;
  }
}

function makeFactory(type: string, provider: Provider) {
  return { type, create: () => provider };
}

function makeCtx(providers: Record<string, any> = {}) {
  return {
    http: {} as any,
    keychain: {} as any,
    config: { config: { providers }, layers: [], invalidKeys: [] } as any,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ProviderRegistry.resolve', () => {
  test('parses provider/model', () => {
    const r = new ProviderRegistry();
    const p = new FakeProvider('anthropic');
    r.register(makeFactory('anthropic', p));
    r.setContext(makeCtx());

    const out = r.resolve('anthropic/claude-x');
    expect(out.provider).toBe(p);
    expect(out.model.id).toBe('claude-x');
    expect(out.model.provider).toBe('anthropic');
    expect(out.model.context).toBe(200000);
    expect(out.variant).toBeUndefined();
  });

  test('parses provider/model#variant', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('anthropic/claude-x#thinking');
    expect(out.variant).toBe('thinking');
    expect(out.model.id).toBe('claude-x');
  });

  test('splits on the first slash so model ids may contain slashes', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openrouter', new FakeProvider('openrouter')));
    r.setContext(makeCtx());

    const out = r.resolve('openrouter/meta-llama/llama-3.1-70b');
    expect(out.model.id).toBe('meta-llama/llama-3.1-70b');
    expect(out.model.provider).toBe('openrouter');
  });

  test('handles variant on a slash-containing model id', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('openrouter', new FakeProvider('openrouter')));
    r.setContext(makeCtx());

    const out = r.resolve('openrouter/meta-llama/llama-3.1-70b#free');
    expect(out.model.id).toBe('meta-llama/llama-3.1-70b');
    expect(out.variant).toBe('free');
  });

  test('empty variant is treated as absent', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    expect(r.resolve('anthropic/claude-x#').variant).toBeUndefined();
  });

  test('infers the provider for a bare model id', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const out = r.resolve('claude-x');
    expect(out.model.provider).toBe('anthropic');
    expect(out.model.id).toBe('claude-x');
  });

  test('throws ConfigInvalid for an unknown provider', () => {
    const r = new ProviderRegistry();
    r.setContext(makeCtx());
    expect(() => r.resolve('nope/model')).toThrow(/unknown provider: nope/);
    try {
      r.resolve('nope/model');
    } catch (e: any) {
      expect(e.code).toBe('config.invalid');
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

    const a = r.resolve('anthropic/claude-x');
    const b = r.resolve('anthropic/claude-x');
    expect(a.provider).toBe(b.provider);
    expect(created).toBe(1);
  });

  test('passes the provider config slice to the factory', () => {
    const r = new ProviderRegistry();
    let seen: any;
    r.register({
      type: 'anthropic',
      create: (cfg) => {
        seen = cfg;
        return new FakeProvider('anthropic');
      },
    });
    r.setContext(makeCtx({ anthropic: { baseURL: 'https://example.test', apiKey: 'k' } }));

    r.resolve('anthropic/claude-x');
    expect(seen).toEqual({ baseURL: 'https://example.test', apiKey: 'k' });
  });

  test('requires a context before instantiating a factory', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    expect(() => r.resolve('anthropic/claude-x')).toThrow(/context not set/);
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

  test('re-registering a factory invalidates the cached instance', () => {
    const r = new ProviderRegistry();
    const first = new FakeProvider('anthropic');
    const second = new FakeProvider('anthropic');
    r.register(makeFactory('anthropic', first));
    r.setContext(makeCtx());
    expect(r.resolve('anthropic/claude-x').provider).toBe(first);

    r.register(makeFactory('anthropic', second));
    expect(r.resolve('anthropic/claude-x').provider).toBe(second);
  });
});

describe('ProviderRegistry.fallbackChain', () => {
  test('returns primary first, then fallbacks in order', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.register(makeFactory('openai', new FakeProvider('openai')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-x', ['openai/gpt-x']);
    expect(chain.map((c) => c.spec)).toEqual(['anthropic/claude-x', 'openai/gpt-x']);
    expect(chain[0]!.model.provider).toBe('anthropic');
    expect(chain[1]!.model.provider).toBe('openai');
  });

  test('preserves variants in the chain', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-x#fast', []);
    expect(chain[0]!.variant).toBe('fast');
  });

  test('deduplicates repeated specs', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-x', [
      'anthropic/claude-x',
      'anthropic/claude-x',
    ]);
    expect(chain).toHaveLength(1);
  });

  test('skips unresolvable fallbacks but keeps the primary', () => {
    const r = new ProviderRegistry();
    r.register(makeFactory('anthropic', new FakeProvider('anthropic')));
    r.setContext(makeCtx());

    const chain = r.fallbackChain('anthropic/claude-x', ['ghost/model', '']);
    expect(chain.map((c) => c.spec)).toEqual(['anthropic/claude-x']);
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
    expect(r.fallbackChain('anthropic/claude-x', undefined as any)).toHaveLength(1);
  });
});

describe('Provider.stream contract', () => {
  test('a provider emits a terminal done delta last', async () => {
    const p = new FakeProvider('anthropic');
    const deltas: StreamDelta[] = [];
    for await (const d of p.stream({
      model: 'claude-x',
      messages: [],
      system: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      deltas.push(d);
    }
    expect(deltas.at(-1)!.type).toBe('done');
    expect(deltas.filter((d) => d.type === 'done')).toHaveLength(1);
  });

  test('a provider can emit a terminal error delta', async () => {
    const p = new FakeProvider('anthropic', [[{ type: 'error', error: 'boom' }]]);
    const deltas: StreamDelta[] = [];
    for await (const d of p.stream({
      model: 'claude-x',
      messages: [],
      system: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      deltas.push(d);
    }
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.type).toBe('error');
    expect(deltas[0]!.error).toBe('boom');
  });

  test('recordedRequests captures the request for assertions', async () => {
    const p = new FakeProvider('anthropic');
    const req: PromptRequest = {
      model: 'claude-x',
      messages: [],
      system: ['be nice'],
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      effort: 'high',
      maxTokens: 1024,
      signal: new AbortController().signal,
      cacheHints: true,
    };
    for await (const _ of p.stream(req)) {
      /* drain */
    }
    expect(p.recordedRequests).toHaveLength(1);
    expect(p.recordedRequests[0]!.system).toEqual(['be nice']);
    expect(p.recordedRequests[0]!.effort).toBe('high');
    expect(p.recordedRequests[0]!.cacheHints).toBe(true);
  });
});

describe('shared registry singleton', () => {
  test('is a ProviderRegistry instance', () => {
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
});
