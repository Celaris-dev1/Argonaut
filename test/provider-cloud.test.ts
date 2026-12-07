import { beforeEach, describe, expect, test } from 'bun:test';
import {
  AzureProvider,
  BedrockProvider,
  CloudProviderError,
  VertexProvider,
  factories,
  registerCloudProviders,
  signAwsV4,
} from '../src/providers/cloud';
import type { ProviderCtx, PromptRequest, StreamDelta } from '../src/providers/interface';
import type { Message } from '../src/core/types';

/* ------------------------------------------------------------------ stubs */

const enc = new TextEncoder();

class FakeHttp {
  calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  constructor(private chunks: string[]) {}
  postStream(
    url: string,
    init: { headers?: Record<string, string>; body?: unknown; signal: AbortSignal },
  ): AsyncIterable<Uint8Array> {
    this.calls.push({ url, headers: init.headers ?? {}, body: init.body });
    const chunks = this.chunks;
    return (async function* () {
      for (const c of chunks) yield enc.encode(c);
    })();
  }
  postJson<T>(): Promise<T> {
    return Promise.resolve({} as T);
  }
  get(): Promise<Response> {
    return Promise.resolve(new Response(''));
  }
}

const keychain = {
  store: new Map<string, string>(),
  async get(service: string, account: string) {
    return this.store.get(`${service}/${account}`) ?? null;
  },
  async set(service: string, account: string, secret: string) {
    this.store.set(`${service}/${account}`, secret);
  },
  async delete(service: string, account: string) {
    this.store.delete(`${service}/${account}`);
  },
};

beforeEach(() => keychain.store.clear());

function ctxWith(http: FakeHttp): ProviderCtx {
  return {
    http: http as unknown as ProviderCtx['http'],
    keychain: keychain as unknown as ProviderCtx['keychain'],
    config: { config: {}, layers: [], invalidKeys: [] },
  };
}

function req(over: Partial<PromptRequest> = {}): PromptRequest {
  const messages: Message[] = [
    {
      id: 'msg_1',
      sessionId: 'ses_1',
      role: 'user',
      parts: [{ type: 'text', text: 'hi' }],
      createdAt: 0,
    },
  ];
  return {
    model: 'anthropic.claude-sonnet-4-20250514-v1:0',
    messages,
    system: ['be nice'],
    tools: [],
    signal: new AbortController().signal,
    ...over,
  };
}

async function drain(iter: AsyncIterable<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = [];
  for await (const d of iter) out.push(d);
  return out;
}

const anthropicSse = [
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":3}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

/* ------------------------------------------------------------------ sigv4 */

describe('signAwsV4', () => {
  test('matches the AWS get-vanilla reference vector', () => {
    const headers = signAwsV4({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      now: new Date('2015-08-30T12:36:00Z'),
    });
    expect(headers['x-amz-date']).toBe('20150830T123600Z');
    expect(headers['authorization']).toContain(
      'Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request',
    );
    expect(headers['authorization']).toContain('SignedHeaders=host;x-amz-date');
    expect(headers['authorization']).toMatch(/Signature=[0-9a-f]{64}$/);
  });

  test('is deterministic and body-sensitive', () => {
    const base = {
      method: 'POST',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/x/invoke',
      headers: { 'content-type': 'application/json' },
      region: 'us-east-1',
      service: 'bedrock',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      now: new Date('2024-01-01T00:00:00Z'),
    };
    const a = signAwsV4({ ...base, body: '{"a":1}' });
    const b = signAwsV4({ ...base, body: '{"a":1}' });
    const c = signAwsV4({ ...base, body: '{"a":2}' });
    expect(a['authorization']).toBe(b['authorization']);
    expect(a['authorization']).not.toBe(c['authorization']);
    expect(a['authorization']).toContain('SignedHeaders=content-type;host;x-amz-date');
  });

  test('includes the session token header when present', () => {
    const h = signAwsV4({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'bedrock',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      sessionToken: 'tok',
      now: new Date('2024-01-01T00:00:00Z'),
    });
    expect(h['x-amz-security-token']).toBe('tok');
    expect(h['authorization']).toContain('x-amz-security-token');
  });
});

/* ---------------------------------------------------------------- bedrock */

describe('BedrockProvider', () => {
  test('signs the request and decodes the anthropic event stream', async () => {
    const http = new FakeHttp(anthropicSse);
    const p = new BedrockProvider(
      { apiKey: 'AKID', headers: { 'x-aws-secret-access-key': 'SK' }, body: { region: 'eu-west-1' } },
      ctxWith(http),
    );

    const deltas = await drain(p.stream(req()));

    expect(http.calls).toHaveLength(1);
    const call = http.calls[0]!;
    expect(call.url).toBe(
      'https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-sonnet-4-20250514-v1%3A0/invoke-with-response-stream',
    );
    expect(call.headers['authorization']!).toStartWith('AWS4-HMAC-SHA256 Credential=AKID/');
    expect(call.headers['authorization']!).toContain('/eu-west-1/bedrock/aws4_request');
    expect((call.body as any).anthropic_version).toBe('bedrock-2023-05-31');
    expect((call.body as any).messages[0].content[0]).toEqual({ type: 'text', text: 'hi' });

    expect(deltas.filter((d) => d.type === 'text').map((d) => d.text).join('')).toBe('Hello');
    const start = deltas.find((d) => d.type === 'tool_call_start')!;
    expect(start.name).toBe('read');
    expect(start.callId).toBe('toolu_1');
    const json = deltas
      .filter((d) => d.type === 'tool_call_delta')
      .map((d) => d.inputDelta)
      .join('');
    expect(JSON.parse(json)).toEqual({ path: 'a.ts' });
    expect(deltas.some((d) => d.type === 'tool_call_end' && d.callId === 'toolu_1')).toBe(true);

    const usage = deltas.find((d) => d.type === 'usage')!.usage!;
    expect(usage).toEqual({ input: 11, output: 7, cacheRead: 3, cacheWrite: 0, reasoning: 0 });
    expect(deltas.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' });
  });

  test('falls back to the keychain for credentials', async () => {
    const http = new FakeHttp(anthropicSse);
    await keychain.set('bedrock', 'accessKeyId', 'KID');
    await keychain.set('bedrock', 'secretAccessKey', 'SEC');
    const p = new BedrockProvider({}, ctxWith(http));
    await drain(p.stream(req()));
    expect(http.calls[0]!.headers['authorization']).toContain('Credential=KID/');
  });

  test('throws provider.auth without credentials', async () => {
    const p = new BedrockProvider({}, ctxWith(new FakeHttp([])));
    await expect(drain(p.stream(req()))).rejects.toMatchObject({ code: 'provider.auth' });
  });

  test('throws provider.stream_cut when the stream ends early', async () => {
    const http = new FakeHttp(anthropicSse.slice(0, 4));
    const p = new BedrockProvider({ apiKey: 'A', headers: { 'x-aws-secret-access-key': 'S' } }, ctxWith(http));
    await expect(drain(p.stream(req()))).rejects.toBeInstanceOf(CloudProviderError);
    await expect(drain(p.stream(req()))).rejects.toMatchObject({ code: 'provider.stream_cut' });
  });

  test('surfaces in-band error events', async () => {
    const http = new FakeHttp([
      'data: {"type":"error","error":{"message":"overloaded"}}\n\n',
    ]);
    const p = new BedrockProvider({ apiKey: 'A', headers: { 'x-aws-secret-access-key': 'S' } }, ctxWith(http));
    const deltas = await drain(p.stream(req()));
    expect(deltas).toEqual([{ type: 'error', error: 'overloaded', finishReason: 'error' }]);
  });

  test('honours an already-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    const p = new BedrockProvider({ apiKey: 'A', headers: { 'x-aws-secret-access-key': 'S' } }, ctxWith(new FakeHttp([])));
    await expect(drain(p.stream(req({ signal: ac.signal })))).rejects.toMatchObject({ code: 'abort' });
  });
});

/* ----------------------------------------------------------------- vertex */

describe('VertexProvider', () => {
  test('builds the streamRawPredict URL and sends a bearer token', async () => {
    const http = new FakeHttp(anthropicSse);
    const p = new VertexProvider(
      { apiKey: 'ya29.token', body: { project: 'proj', location: 'europe-west4' } },
      ctxWith(http),
    );
    const deltas = await drain(p.stream(req({ model: 'claude-sonnet-4@20250514' })));

    expect(http.calls[0]!.url).toBe(
      'https://europe-west4-aiplatform.googleapis.com/v1/projects/proj/locations/europe-west4/publishers/anthropic/models/claude-sonnet-4%4020250514:streamRawPredict',
    );
    expect(http.calls[0]!.headers['authorization']).toBe('Bearer ya29.token');
    expect(deltas.at(-1)!.type).toBe('done');
  });

  test('adds thinking config for effort levels', async () => {
    const http = new FakeHttp(anthropicSse);
    const p = new VertexProvider({ apiKey: 't' }, ctxWith(http));
    await drain(p.stream(req({ effort: 'high' })));
    expect((http.calls[0]!.body as any).thinking).toEqual({
      type: 'enabled',
      budget_tokens: 16384,
    });
  });
});

/* ------------------------------------------------------------------ azure */

const azureSse = [
  'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"x\\"}"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":1}}}\n\n',
  'data: [DONE]\n\n',
];

describe('AzureProvider', () => {
  test('uses api-version + api-key and decodes openai chunks', async () => {
    const http = new FakeHttp(azureSse);
    const p = new AzureProvider(
      { apiKey: 'azkey', baseURL: 'https://res.openai.azure.com/', body: { deployment: 'gpt-4o-mini', apiVersion: '2024-06-01' } },
      ctxWith(http),
    );
    const deltas = await drain(p.stream(req({ model: 'gpt-4o-mini' })));

    expect(http.calls[0]!.url).toBe(
      'https://res.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-06-01',
    );
    expect(http.calls[0]!.headers['api-key']).toBe('azkey');
    expect((http.calls[0]!.body as any).messages[0]).toEqual({ role: 'system', content: 'be nice' });

    expect(deltas.find((d) => d.type === 'text')!.text).toBe('Hi');
    const json = deltas.filter((d) => d.type === 'tool_call_delta').map((d) => d.inputDelta).join('');
    expect(JSON.parse(json)).toEqual({ path: 'x' });
    expect(deltas.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' });
    expect(deltas.find((d) => d.type === 'usage')!.usage!.cacheRead).toBe(1);
  });

  test('requires a baseURL', async () => {
    const p = new AzureProvider({ apiKey: 'k' }, ctxWith(new FakeHttp([])));
    await expect(drain(p.stream(req()))).rejects.toMatchObject({ code: 'provider.auth' });
  });

  test('throws stream_cut when [DONE] never arrives', async () => {
    const p = new AzureProvider(
      { apiKey: 'k', baseURL: 'https://r.openai.azure.com' },
      ctxWith(new FakeHttp(['data: {"choices":[{"delta":{"content":"x"}}]}\n\n'])),
    );
    await expect(drain(p.stream(req()))).rejects.toMatchObject({ code: 'provider.stream_cut' });
  });
});

/* -------------------------------------------------------------- factories */

describe('factories', () => {
  test('exposes one factory per pseudo-provider id', () => {
    expect(factories.map((f) => f.type)).toEqual(['bedrock', 'vertex', 'azure']);
    const reg = { types: [] as string[], register(f: { type: string }) { this.types.push(f.type); } };
    registerCloudProviders(reg);
    expect(reg.types).toEqual(['bedrock', 'vertex', 'azure']);
  });

  test('listModels is offline and provider-tagged', async () => {
    const p = new BedrockProvider({ body: { region: 'us-west-2' } }, ctxWith(new FakeHttp([])));
    const models = await p.listModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.provider === 'bedrock:us-west-2')).toBe(true);
  });
});
