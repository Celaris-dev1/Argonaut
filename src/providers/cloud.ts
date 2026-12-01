/**
 * Cloud pseudo-providers: AWS Bedrock, Google Vertex AI, Azure OpenAI.
 *
 * These are *transport* adapters. They reuse the wire formats of the
 * anthropic (Bedrock/Vertex Claude) and openai (Azure) adapters but differ in
 * auth, URL construction and response framing. Each is exposed as a
 * pseudo-provider id (`bedrock`, `vertex`, `azure`) so the registry can
 * resolve `bedrock/anthropic.claude-...` style specs.
 *
 * Everything here is dependency-free and offline-testable: the only external
 * surface is `HttpClient` (injected) and `crypto` from node.
 */
import { createHash, createHmac } from 'node:crypto';
import { ArgoError } from '../core/errors';
import type { Message, ModelInfo, Usage, EffortLevel } from '../core/types';
import type {
  Provider,
  ProviderCtx,
  ProviderFactory,
  PromptRequest,
  StreamDelta,
  ToolSchema,
} from './interface';
import type { ProviderConfig } from '../config/schema';

/* ------------------------------------------------------------------ errors */

/**
 * Module error type. Extends the shared `ArgoError` base (contract: all module
 * errors carry a `.code` string) so the loop and fallback machinery can
 * branch on codes uniformly.
 */
export class CloudProviderError extends ArgoError {
  constructor(code: string, message: string, cause?: unknown) {
    super(code, message, cause);
    this.name = 'CloudProviderError';
  }
}

const CODES = {
  auth: 'provider.auth',
  http: 'provider.http',
  streamCut: 'provider.stream_cut',
  abort: 'abort',
} as const;

/* --------------------------------------------------------------- utilities */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Uint8Array, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function hex(buf: Buffer): string {
  return buf.toString('hex');
}

function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function abortError(): CloudProviderError {
  return new CloudProviderError(CODES.abort, 'aborted');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

/** Concatenate async byte chunks into a string. */
async function collect(iter: AsyncIterable<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of iter) out += decoder.decode(chunk, { stream: true });
  return out + decoder.decode();
}

/**
 * Split a byte stream into SSE `data:` payloads. Yields raw payload strings
 * (without the `data: ` prefix). Handles CRLF, multi-line data and comments.
 */
async function* sseData(iter: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  let buf = '';
  let dataLines: string[] = [];
  for await (const chunk of iter) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.search(/\r?\n/)) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + (buf[idx] === '\r' ? 2 : 1));
      if (line === '') {
        if (dataLines.length) {
          yield dataLines.join('\n');
          dataLines = [];
        }
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  if (buf.startsWith('data:')) dataLines.push(buf.slice(5).replace(/^ /, ''));
  if (dataLines.length) yield dataLines.join('\n');
}

function parseJson<T>(raw: string, what: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new CloudProviderError(CODES.streamCut, `malformed ${what} payload`, err);
  }
}

/* ------------------------------------------------------------ message wire */

/** Flatten Argo messages into anthropic `messages` blocks. */
function toAnthropicMessages(messages: Message[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const blocks: Array<Record<string, unknown>> = [];
    for (const part of m.parts) {
      switch (part.type) {
        case 'text':
          if (part.text) blocks.push({ type: 'text', text: part.text });
          break;
        case 'reasoning':
          blocks.push({ type: 'thinking', thinking: part.text });
          break;
        case 'tool_call':
          blocks.push({
            type: 'tool_use',
            id: part.id,
            name: part.name,
            input: part.input ?? {},
          });
          break;
        case 'tool_result':
          blocks.push({
            type: 'tool_result',
            tool_use_id: part.callId,
            content: part.output?.text ?? '',
            ...(part.isError ? { is_error: true } : {}),
          });
          break;
        case 'image':
          if (part.data) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: part.mime,
                data: Buffer.from(part.data).toString('base64'),
              },
            });
          }
          break;
        default:
          break;
      }
    }
    if (!blocks.length) continue;
    const role = m.role === 'tool' ? 'user' : m.role;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      (prev.content as Array<Record<string, unknown>>).push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  }
  return out;
}

function toAnthropicTools(tools: ToolSchema[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

function toOpenAIMessages(
  messages: Message[],
  system: string[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (system.length) out.push({ role: 'system', content: system.join('\n\n') });
  for (const m of messages) {
    if (m.role === 'system') continue;
    const text = m.parts
      .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('');
    const calls = m.parts.filter(
      (p): p is Extract<typeof p, { type: 'tool_call' }> => p.type === 'tool_call',
    );
    const results = m.parts.filter(
      (p): p is Extract<typeof p, { type: 'tool_result' }> => p.type === 'tool_result',
    );
    if (results.length) {
      for (const r of results) {
        out.push({
          role: 'tool',
          tool_call_id: r.callId,
          content: r.output?.text ?? '',
        });
      }
      continue;
    }
    if (calls.length) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        })),
      });
      continue;
    }
    if (text) out.push({ role: m.role === 'tool' ? 'user' : m.role, content: text });
  }
  return out;
}

function toOpenAITools(tools: ToolSchema[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

/* --------------------------------------------------------------- sigv4 */

export interface SigV4Input {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}

/**
 * Sign a request with AWS Signature Version 4. Returns the headers that must
 * be sent (including `authorization`). Pure function — no clock/network.
 */
export function signAwsV4(input: SigV4Input): Record<string, string> {
  const url = new URL(input.url);
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v;
  headers['host'] = url.host;
  headers['x-amz-date'] = amzDate;
  if (input.sessionToken) headers['x-amz-security-token'] = input.sessionToken;

  const signedHeaders = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaders
    .map((k) => `${k}:${(headers[k] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeadersList = signedHeaders.join(';');

  const canonicalQuery = [...url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalRequest = [
    input.method.toUpperCase(),
    url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeadersList,
    sha256Hex(input.body),
  ].join('\n');

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hex(hmac(kSigning, stringToSign));

  headers['authorization'] =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeadersList}, Signature=${signature}`;

  return headers;
}

/* ------------------------------------------------------------ base class */

interface CloudEnv {
  region?: string;
  project?: string;
  location?: string;
  apiVersion?: string;
  deployment?: string;
  resource?: string;
}

abstract class CloudProviderBase implements Provider {
  abstract id: string;
  protected cfg: ProviderConfig;
  protected ctx: ProviderCtx;
  protected env: CloudEnv;

  constructor(cfg: ProviderConfig, ctx: ProviderCtx) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.env = (cfg.body ?? {}) as CloudEnv;
  }

  protected abstract models(): ModelInfo[];

  async listModels(): Promise<ModelInfo[]> {
    return this.models();
  }

  protected abstract streamOnce(req: PromptRequest): AsyncIterable<StreamDelta>;

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    throwIfAborted(req.signal);
    let sawTerminal = false;
    for await (const delta of this.streamOnce(req)) {
      if (delta.type === 'done' || delta.type === 'error') sawTerminal = true;
      yield delta;
      if (sawTerminal) return;
    }
    if (!sawTerminal) {
      throw new CloudProviderError(
        CODES.streamCut,
        `${this.id}: stream ended without terminal event`,
      );
    }
  }

  /** Resolve an API key from config, then keychain. */
  protected async secret(account: string): Promise<string> {
    const direct = this.cfg.apiKey;
    if (direct) return direct;
    const fromStore = await this.ctx.keychain.get(this.id, account);
    if (fromStore) return fromStore;
    throw new CloudProviderError(
      CODES.auth,
      `${this.id}: missing credentials (set providers.${this.id}.apiKey or run auth login)`,
    );
  }

  protected modelInfo(modelId: string): ModelInfo {
    const found = this.models().find((m) => m.id === modelId);
    if (found) return found;
    return {
      id: modelId,
      provider: this.id,
      context: 200_000,
      maxOutput: 8_192,
      inputCost: 0,
      outputCost: 0,
      capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
    };
  }
}

/* ------------------------------------------------------------- anthropic */

interface AnthropicStreamState {
  blocks: Map<number, { kind: 'text' | 'thinking' | 'tool'; callId?: string }>;
  usage: Usage;
  finish?: 'stop' | 'tool_calls' | 'length' | 'error';
}

function anthropicEffort(effort?: EffortLevel): Record<string, unknown> {
  if (!effort) return {};
  const budget: Record<EffortLevel, number> = {
    low: 1_024,
    medium: 4_096,
    high: 16_384,
    max: 32_768,
  };
  return { thinking: { type: 'enabled', budget_tokens: budget[effort] } };
}

/**
 * Shared anthropic-messages-over-SSE decoder used by Bedrock and Vertex.
 * `send` performs the transport and returns the raw byte stream.
 */
async function* streamAnthropicWire(
  send: () => AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<StreamDelta> {
  const state: AnthropicStreamState = { blocks: new Map(), usage: emptyUsage() };
  let sawStop = false;

  for await (const payload of sseData(send())) {
    throwIfAborted(signal);
    if (payload === '[DONE]') continue;
    const evt = parseJson<Record<string, any>>(payload, 'anthropic event');
    switch (evt.type) {
      case 'message_start': {
        const u = evt.message?.usage ?? {};
        state.usage.input = u.input_tokens ?? 0;
        state.usage.cacheRead = u.cache_read_input_tokens ?? 0;
        state.usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
        break;
      }
      case 'content_block_start': {
        const block = evt.content_block ?? {};
        const index = evt.index ?? 0;
        if (block.type === 'tool_use') {
          state.blocks.set(index, { kind: 'tool', callId: block.id });
          yield {
            type: 'tool_call_start',
            callId: block.id,
            name: block.name,
            inputDelta: block.input && Object.keys(block.input).length
              ? JSON.stringify(block.input)
              : undefined,
          };
        } else if (block.type === 'thinking') {
          state.blocks.set(index, { kind: 'thinking' });
          if (block.thinking) yield { type: 'reasoning', text: block.thinking };
        } else {
          state.blocks.set(index, { kind: 'text' });
          if (block.text) yield { type: 'text', text: block.text };
        }
        break;
      }
      case 'content_block_delta': {
        const d = evt.delta ?? {};
        const block = state.blocks.get(evt.index ?? 0);
        if (d.type === 'text_delta' && d.text) yield { type: 'text', text: d.text };
        else if (d.type === 'thinking_delta' && d.thinking)
          yield { type: 'reasoning', text: d.thinking };
        else if (d.type === 'input_json_delta' && block?.callId)
          yield {
            type: 'tool_call_delta',
            callId: block.callId,
            inputDelta: d.partial_json ?? '',
          };
        break;
      }
      case 'content_block_stop': {
        const block = state.blocks.get(evt.index ?? 0);
        if (block?.kind === 'tool' && block.callId)
          yield { type: 'tool_call_end', callId: block.callId };
        break;
      }
      case 'message_delta': {
        const u = evt.usage ?? {};
        if (typeof u.output_tokens === 'number') state.usage.output = u.output_tokens;
        if (typeof u.reasoning_tokens === 'number')
          state.usage.reasoning = u.reasoning_tokens;
        const stop = evt.delta?.stop_reason;
        if (stop === 'tool_use') state.finish = 'tool_calls';
        else if (stop === 'max_tokens') state.finish = 'length';
        else if (stop) state.finish = 'stop';
        break;
      }
      case 'message_stop':
        sawStop = true;
        break;
      case 'error': {
        const msg = evt.error?.message ?? 'anthropic stream error';
        yield { type: 'error', error: msg, finishReason: 'error' };
        return;
      }
      default:
        break;
    }
  }

  if (!sawStop) {
    throw new CloudProviderError(CODES.streamCut, 'anthropic stream cut before message_stop');
  }
  yield { type: 'usage', usage: state.usage };
  yield { type: 'done', finishReason: state.finish ?? 'stop' };
}

function anthropicBody(req: PromptRequest, anthropicVersion: string): Record<string, unknown> {
  return {
    anthropic_version: anthropicVersion,
    max_tokens: req.maxTokens ?? 4_096,
    system: req.system.length
      ? req.system.map((text: string) => ({ type: 'text', text }))
      : undefined,
    messages: toAnthropicMessages(req.messages),
    tools: req.tools.length ? toAnthropicTools(req.tools) : undefined,
    stream: true,
    ...anthropicEffort(req.effort),
  };
}

/* ---------------------------------------------------------------- bedrock */

export class BedrockProvider extends CloudProviderBase {
  id = 'bedrock';

  protected models(): ModelInfo[] {
    const region = this.env.region ?? 'us-east-1';
    const mk = (id: string, context: number, reasoning = false): ModelInfo => ({
      id,
      provider: 'bedrock',
      context,
      maxOutput: 8_192,
      inputCost: 0.003,
      outputCost: 0.015,
      capabilities: { tools: true, vision: true, reasoning, attachments: true },
    });
    return [
      mk(`anthropic.claude-sonnet-4-20250514-v1:0`, 200_000, true),
      mk(`anthropic.claude-3-5-haiku-20241022-v1:0`, 200_000),
      mk(`meta.llama3-1-70b-instruct-v1:0`, 128_000),
      mk(`amazon.nova-pro-v1:0`, 300_000),
    ].map((m) => ({ ...m, provider: `bedrock:${region}` }));
  }

  private endpoint(model: string): string {
    const region = this.env.region ?? 'us-east-1';
    const base =
      this.cfg.baseURL ?? `https://bedrock-runtime.${region}.amazonaws.com`;
    const resource = this.env.resource ?? 'invoke-with-response-stream';
    return `${base.replace(/\/$/, '')}/model/${encodeURIComponent(model)}/${resource}`;
  }

  protected async *streamOnce(req: PromptRequest): AsyncIterable<StreamDelta> {
    const region = this.env.region ?? 'us-east-1';
    const accessKeyId = this.cfg.headers?.['x-aws-access-key-id'] ?? (await this.secret('accessKeyId'));
    const secretAccessKey =
      this.cfg.headers?.['x-aws-secret-access-key'] ?? (await this.secret('secretAccessKey'));
    const sessionToken =
      this.cfg.headers?.['x-aws-session-token'] ?? (await this.ctx.keychain.get('bedrock', 'sessionToken')) ?? undefined;

    const url = this.endpoint(req.model);
    const body = JSON.stringify(anthropicBody(req, 'bedrock-2023-05-31'));
    const signed = signAwsV4({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        accept: 'application/vnd.amazon.eventstream',
      },
      body,
      region,
      service: 'bedrock',
      accessKeyId,
      secretAccessKey,
      sessionToken,
    });

    yield* streamAnthropicWire(
      () =>
        this.ctx.http.postStream(url, {
          headers: signed,
          body: JSON.parse(body),
          signal: req.signal,
        }),
      req.signal,
    );
  }
}

/* ----------------------------------------------------------------- vertex */

export class VertexProvider extends CloudProviderBase {
  id = 'vertex';

  protected models(): ModelInfo[] {
    const location = this.env.location ?? 'us-central1';
    const mk = (id: string, reasoning = false): ModelInfo => ({
      id,
      provider: `vertex:${location}`,
      context: 200_000,
      maxOutput: 8_192,
      inputCost: 0.003,
      outputCost: 0.015,
      capabilities: { tools: true, vision: true, reasoning, attachments: true },
    });
    return [
      mk('claude-sonnet-4@20250514', true),
      mk('claude-3-5-haiku@20241022'),
      mk('gemini-2.0-flash'),
    ];
  }

  private endpoint(model: string): string {
    const project = this.env.project ?? 'default';
    const location = this.env.location ?? 'us-central1';
    const base = this.cfg.baseURL ?? `https://${location}-aiplatform.googleapis.com`;
    return (
      `${base.replace(/\/$/, '')}/v1/projects/${project}/locations/${location}` +
      `/publishers/anthropic/models/${encodeURIComponent(model)}:streamRawPredict`
    );
  }

  protected async *streamOnce(req: PromptRequest): AsyncIterable<StreamDelta> {
    const token = await this.secret('accessToken');
    const url = this.endpoint(req.model);
    const body = anthropicBody(req, 'vertex-2023-10-16');

    yield* streamAnthropicWire(
      () =>
        this.ctx.http.postStream(url, {
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            authorization: `Bearer ${token}`,
          },
          body,
          signal: req.signal,
        }),
      req.signal,
    );
  }
}

/* ------------------------------------------------------------------ azure */

export class AzureProvider extends CloudProviderBase {
  id = 'azure';

  protected models(): ModelInfo[] {
    const deployment = this.env.deployment ?? 'gpt-4o';
    return [
      {
        id: deployment,
        provider: 'azure',
        context: 128_000,
        maxOutput: 16_384,
        inputCost: 0.0025,
        outputCost: 0.01,
        capabilities: { tools: true, vision: true, reasoning: false, attachments: true },
      },
    ];
  }

  private endpoint(model: string): string {
    const base = this.cfg.baseURL;
    if (!base) {
      throw new CloudProviderError(
        CODES.auth,
        'azure: providers.azure.baseURL (resource endpoint) is required',
      );
    }
    const version = this.env.apiVersion ?? '2024-10-21';
    const deployment = this.env.deployment ?? model;
    return (
      `${base.replace(/\/$/, '')}/openai/deployments/${encodeURIComponent(deployment)}` +
      `/chat/completions?api-version=${encodeURIComponent(version)}`
    );
  }

  protected async *streamOnce(req: PromptRequest): AsyncIterable<StreamDelta> {
    const key = await this.secret('apiKey');
    const url = this.endpoint(req.model);
    const body: Record<string, unknown> = {
      messages: toOpenAIMessages(req.messages, req.system),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: req.maxTokens ?? 4_096,
      ...(req.tools.length ? { tools: toOpenAITools(req.tools) } : {}),
      ...(req.effort ? { reasoning_effort: req.effort } : {}),
      ...(this.cfg.body?.body as Record<string, unknown> | undefined),
    };

    const calls = new Map<number, string>();
    const usage = emptyUsage();
    let finish: 'stop' | 'tool_calls' | 'length' | 'error' = 'stop';
    let sawDone = false;
    let sawFinish = false;

    for await (const payload of sseData(
      this.ctx.http.postStream(url, {
        headers: { 'content-type': 'application/json', 'api-key': key },
        body,
        signal: req.signal,
      }),
    )) {
      throwIfAborted(req.signal);
      if (payload === '[DONE]') {
        sawDone = true;
        break;
      }
      const evt = parseJson<Record<string, any>>(payload, 'azure chunk');
      if (evt.error) {
        yield { type: 'error', error: evt.error.message ?? 'azure error', finishReason: 'error' };
        return;
      }
      if (evt.usage) {
        usage.input = evt.usage.prompt_tokens ?? 0;
        usage.output = evt.usage.completion_tokens ?? 0;
        usage.cacheRead = evt.usage.prompt_tokens_details?.cached_tokens ?? 0;
      }
      const choice = evt.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (delta.content) yield { type: 'text', text: delta.content };
      if (delta.reasoning_content) yield { type: 'reasoning', text: delta.reasoning_content };
      for (const tc of delta.tool_calls ?? []) {
        const index: number = tc.index ?? 0;
        let callId: string | undefined = calls.get(index);
        if (!callId) {
          callId = (tc.id as string | undefined) ?? `call_${index}`;
          calls.set(index, callId);
          yield { type: 'tool_call_start', callId, name: tc.function?.name };
        }
        if (tc.function?.arguments)
          yield { type: 'tool_call_delta', callId, inputDelta: tc.function.arguments };
      }
      if (choice.finish_reason) sawFinish = true;
      if (choice.finish_reason === 'tool_calls') finish = 'tool_calls';
      else if (choice.finish_reason === 'length') finish = 'length';
    }

    if (!sawDone && !sawFinish) {
      throw new CloudProviderError(CODES.streamCut, 'azure stream cut before [DONE]');
    }
    for (const callId of calls.values()) yield { type: 'tool_call_end', callId };
    yield { type: 'usage', usage };
    yield { type: 'done', finishReason: finish };
  }
}

/* --------------------------------------------------------------- factories */

function makeFactory(type: string, create: (cfg: ProviderConfig, ctx: ProviderCtx) => Provider): ProviderFactory {
  return { type, create };
}

export const bedrockFactory: ProviderFactory = makeFactory(
  'bedrock',
  (cfg, ctx) => new BedrockProvider(cfg, ctx),
);
export const vertexFactory: ProviderFactory = makeFactory(
  'vertex',
  (cfg, ctx) => new VertexProvider(cfg, ctx),
);
export const azureFactory: ProviderFactory = makeFactory(
  'azure',
  (cfg, ctx) => new AzureProvider(cfg, ctx),
);

/** All three pseudo-provider factories, in registration order. */
export const factories: ProviderFactory[] = [bedrockFactory, vertexFactory, azureFactory];

/** Contract-mandated export: the module's primary factory (bedrock). */
export const factory: ProviderFactory = bedrockFactory;

/** Register every cloud pseudo-provider on a registry. */
export function registerCloudProviders(reg: { register(f: ProviderFactory): void }): void {
  for (const f of factories) reg.register(f);
}
