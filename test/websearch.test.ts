import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  websearchTool,
  filterResults,
  registerWebSearchProvider,
  unregisterWebSearchProvider,
  listWebSearchProviders,
  formatResults,
  type WebSearchProvider,
  type WebSearchResult,
} from '../src/tools/websearch';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';

/** Minimal ToolCtx stub — websearch only touches config, signal and emitProgress. */
function makeCtx(websearch: Record<string, unknown> | undefined, signal?: AbortSignal): ToolCtx {
  const progress: string[] = [];
  const ctx = {
    sessionId: 'ses_test',
    cwd: '/tmp/project',
    signal: signal ?? new AbortController().signal,
    config: { config: websearch === undefined ? {} : { websearch } },
    progress,
    emitProgress: (text: string) => progress.push(text),
  } as unknown as ToolCtx & { progress: string[] };
  return ctx;
}

function fakeProvider(
  id: string,
  results: WebSearchResult[] | ((query: string) => Promise<WebSearchResult[]>),
): WebSearchProvider & { calls: Array<{ query: string; maxResults: number }> } {
  const calls: Array<{ query: string; maxResults: number }> = [];
  return {
    id,
    calls,
    async search(query, opts) {
      calls.push({ query, maxResults: opts.maxResults });
      return typeof results === 'function' ? await results(query) : results;
    },
  };
}

const SAMPLE: WebSearchResult[] = [
  { title: 'Bun docs', url: 'https://bun.sh/docs', snippet: 'Bun is a fast runtime.' },
  { title: 'Node docs', url: 'https://nodejs.org/api', snippet: 'Node.js API docs.' },
  { title: 'Bun blog', url: 'https://blog.bun.sh/post', snippet: 'Release notes.' },
];

afterEach(() => {
  for (const id of listWebSearchProviders()) {
    if (id !== 'http') unregisterWebSearchProvider(id);
  }
});

describe('websearch tool shape', () => {
  test('declares a read-only, concurrency-safe tool with a query schema', () => {
    expect(websearchTool.name).toBe('websearch');
    expect(websearchTool.isReadOnly).toBe(true);
    expect(websearchTool.concurrencySafe).toBe(true);
    expect(websearchTool.description.length).toBeGreaterThan(10);
    const schema = websearchTool.schema as Record<string, any>;
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['query']);
    expect(schema.properties.query.type).toBe('string');
    expect(schema.properties.allowed_domains.type).toBe('array');
    expect(schema.properties.blocked_domains.type).toBe('array');
  });
});

describe('offline default', () => {
  test('fails deterministically when no provider is configured', async () => {
    const ctx = makeCtx(undefined);
    const err = (await websearchTool.execute({ query: 'bun' }, ctx).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('not configured');
    expect(err.message).toContain('websearch.provider');
  });

  test('fails deterministically when provider is an empty string', async () => {
    const ctx = makeCtx({ provider: '   ' });
    const err = (await websearchTool.execute({ query: 'bun' }, ctx).catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('not configured');
  });

  test('reports unknown providers and lists the known ones', async () => {
    const ctx = makeCtx({ provider: 'nope' });
    const err = (await websearchTool.execute({ query: 'bun' }, ctx).catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('unknown provider "nope"');
    expect(err.message).toContain('http');
  });

  test('rejects an empty query before touching the provider', async () => {
    const provider = fakeProvider('fake', SAMPLE);
    registerWebSearchProvider(provider);
    const ctx = makeCtx({ provider: 'fake' });
    const err = (await websearchTool.execute({ query: '  ' }, ctx).catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ToolFailed);
    expect(provider.calls).toHaveLength(0);
  });

  test('rejects non-array domain filters', async () => {
    registerWebSearchProvider(fakeProvider('fake', SAMPLE));
    const ctx = makeCtx({ provider: 'fake' });
    const err = (await websearchTool.execute(
      { query: 'bun', allowed_domains: 'bun.sh' as unknown as string[] },
      ctx,
    ).catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('allowed_domains');
  });
});

describe('provider dispatch', () => {
  test('returns formatted results from the configured provider', async () => {
    const provider = fakeProvider('fake', SAMPLE);
    registerWebSearchProvider(provider);
    const ctx = makeCtx({ provider: 'fake' }) as ToolCtx & { progress: string[] };

    const out = await websearchTool.execute({ query: 'bun runtime' }, ctx);

    expect(provider.calls).toEqual([{ query: 'bun runtime', maxResults: 10 }]);
    expect(out.text).toContain('1. Bun docs');
    expect(out.text).toContain('https://bun.sh/docs');
    expect(out.text).toContain('Bun is a fast runtime.');
    expect(ctx.progress[0]).toContain('bun runtime');
  });

  test('honours configured maxResults and clamps to 50', async () => {
    const provider = fakeProvider('fake', SAMPLE);
    registerWebSearchProvider(provider);
    await websearchTool.execute({ query: 'a' }, makeCtx({ provider: 'fake', maxResults: 2 }));
    await websearchTool.execute({ query: 'b' }, makeCtx({ provider: 'fake', maxResults: 999 }));
    expect(provider.calls.map((c) => c.maxResults)).toEqual([2, 50]);
  });

  test('truncates results to maxResults', async () => {
    registerWebSearchProvider(fakeProvider('fake', SAMPLE));
    const out = await websearchTool.execute({ query: 'x' }, makeCtx({ provider: 'fake', maxResults: 1 }));
    expect(out.text).toContain('Bun docs');
    expect(out.text).not.toContain('Node docs');
  });

  test('reports an empty result set clearly', async () => {
    registerWebSearchProvider(fakeProvider('fake', []));
    const out = await websearchTool.execute({ query: 'nothing here' }, makeCtx({ provider: 'fake' }));
    expect(out.text).toBe('No results for "nothing here".');
  });

  test('wraps provider failures as ToolFailed', async () => {
    registerWebSearchProvider(
      fakeProvider('fake', async () => {
        throw new Error('boom');
      }),
    );
    const err = (await websearchTool
      .execute({ query: 'x' }, makeCtx({ provider: 'fake' }))
      .catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('boom');
  });

  test('propagates ArgoError from the provider unchanged', async () => {
    registerWebSearchProvider(
      fakeProvider('fake', async () => {
        throw new ArgoError(Codes.ToolFailed, 'rate limited');
      }),
    );
    const err = (await websearchTool
      .execute({ query: 'x' }, makeCtx({ provider: 'fake' }))
      .catch((e) => e)) as ArgoError;
    expect(err.message).toBe('rate limited');
  });

  test('throws Abort when the signal is already aborted', async () => {
    registerWebSearchProvider(fakeProvider('fake', SAMPLE));
    const ac = new AbortController();
    ac.abort();
    const err = (await websearchTool
      .execute({ query: 'x' }, makeCtx({ provider: 'fake' }, ac.signal))
      .catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.Abort);
  });

  test('throws Abort when the signal fires mid-flight', async () => {
    const ac = new AbortController();
    registerWebSearchProvider(
      fakeProvider('fake', async () => {
        ac.abort();
        return SAMPLE;
      }),
    );
    const err = (await websearchTool
      .execute({ query: 'x' }, makeCtx({ provider: 'fake' }, ac.signal))
      .catch((e) => e)) as ArgoError;
    expect(err.code).toBe(Codes.Abort);
  });
});

describe('domain filtering', () => {
  test('allowed_domains keeps only matching hosts, subdomains included', async () => {
    registerWebSearchProvider(fakeProvider('fake', SAMPLE));
    const out = await websearchTool.execute(
      { query: 'bun', allowed_domains: ['bun.sh'] },
      makeCtx({ provider: 'fake' }),
    );
    expect(out.text).toContain('bun.sh/docs');
    expect(out.text).toContain('blog.bun.sh/post');
    expect(out.text).not.toContain('nodejs.org');
  });

  test('blocked_domains removes matches and wins over allowed', async () => {
    registerWebSearchProvider(fakeProvider('fake', SAMPLE));
    const out = await websearchTool.execute(
      { query: 'bun', allowed_domains: ['bun.sh'], blocked_domains: ['blog.bun.sh'] },
      makeCtx({ provider: 'fake' }),
    );
    expect(out.text).toContain('bun.sh/docs');
    expect(out.text).not.toContain('blog.bun.sh');
  });

  test('accepts URLs and leading dots in domain filters', () => {
    const filtered = filterResults(SAMPLE, ['https://bun.sh/docs'], ['.nodejs.org']);
    expect(filtered.map((r) => r.url)).toEqual(['https://bun.sh/docs', 'https://blog.bun.sh/post']);
  });

  test('does not match partial domain suffixes', () => {
    const filtered = filterResults(
      [{ title: 'x', url: 'https://notbun.sh/a', snippet: '' }],
      ['bun.sh'],
    );
    expect(filtered).toHaveLength(0);
  });

  test('de-duplicates by URL and drops unparsable URLs', () => {
    const filtered = filterResults(
      [
        { title: 'a', url: 'https://bun.sh/docs', snippet: '' },
        { title: 'a again', url: 'https://bun.sh/docs', snippet: '' },
        { title: 'bad', url: 'not a url', snippet: '' },
      ],
      undefined,
      undefined,
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.title).toBe('a');
  });

  test('empty allow-list means any domain', () => {
    expect(filterResults(SAMPLE, [], [])).toHaveLength(3);
  });
});

describe('provider registry', () => {
  test('rejects providers without an id or search()', () => {
    expect(() => registerWebSearchProvider({ id: '', search: async () => [] })).toThrow(ArgoError);
    expect(() =>
      registerWebSearchProvider({ id: 'x' } as unknown as WebSearchProvider),
    ).toThrow(ArgoError);
  });

  test('lists registered providers sorted and unregisters', () => {
    registerWebSearchProvider(fakeProvider('zeta', []));
    registerWebSearchProvider(fakeProvider('alpha', []));
    expect(listWebSearchProviders()).toEqual(['alpha', 'http', 'zeta']);
    unregisterWebSearchProvider('alpha');
    expect(listWebSearchProviders()).toEqual(['http', 'zeta']);
  });
});

describe('formatResults', () => {
  test('numbers results and omits empty snippets', () => {
    const text = formatResults('q', [
      { title: 'One', url: 'https://a.test/1', snippet: '' },
      { title: 'Two', url: 'https://a.test/2', snippet: 'snip' },
    ]);
    expect(text.split('\n')).toEqual([
      '1. One',
      '   https://a.test/1',
      '2. Two',
      '   https://a.test/2',
      '   snip',
    ]);
  });
});
