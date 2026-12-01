/**
 * provider-local — auto-discovery of locally running model servers.
 *
 * Wave 1 targets the three servers people actually run on a laptop:
 *
 *   - Ollama      http://localhost:11434   (native `/api/tags` + `/api/chat`)
 *   - LM Studio   http://localhost:1234    (OpenAI-compatible `/v1/models`)
 *   - vLLM        http://localhost:8000    (OpenAI-compatible `/v1/models`)
 *
 * Discovery probes every endpoint in parallel with a hard 500 ms budget. A
 * probe that answers with a recognisable model list registers a provider under
 * a stable id (`ollama`, `lmstudio`, `vllm`) so the rest of the app can resolve
 * `ollama/llama3.2` etc. exactly like a hosted provider. Nothing here requires
 * the network: unreachable ports simply yield no models, which keeps the
 * discovery path offline-safe and deterministic under test.
 *
 * Streaming is OpenAI-compatible for LM Studio and vLLM. Ollama has its own
 * newline-delimited JSON protocol, so it gets a dedicated parser. Both paths
 * emit the same `StreamDelta` sequence and always terminate with `done` or
 * `error` (§5).
 *
 * The module is deliberately self-contained: cross-module imports are type-only
 * or resolved dynamically, so it builds and tests in isolation from the rest of
 * wave 1.
 */
import type { Message, ModelInfo, Usage } from '../core/types';
import type {
  Provider,
  ProviderCtx,
  ProviderFactory,
  PromptRequest,
  StreamDelta,
  ToolSchema,
} from './interface';
import type { ProviderConfig } from '../config/schema';

// ---------------------------------------------------------------------------
// Error plumbing (ArgoError when available, local fallback otherwise)
// ---------------------------------------------------------------------------

interface ArgoErrorLike extends Error {
  code: string;
  cause?: unknown;
}

const errorsMod = await import('../core/errors').catch(() => null);

function makeError(code: string, message: string, cause?: unknown): ArgoErrorLike {
  const Ctor = (
    errorsMod as
      | { ArgoError?: new (code: string, message: string, cause?: unknown) => ArgoErrorLike }
      | null
  )?.ArgoError;
  if (Ctor) return new Ctor(code, message, cause);
  const err = new Error(message) as ArgoErrorLike;
  err.code = code;
  if (cause !== undefined) (err as { cause?: unknown }).cause = cause;
  return err;
}

const CODES = {
  ProviderHttp: 'provider.http',
  ProviderAuth: 'provider.auth',
  ProviderStreamCut: 'provider.stream_cut',
  Abort: 'abort',
} as const;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Hard ceiling for a single discovery probe. */
export const PROBE_TIMEOUT_MS = 500;

/** Default context window assumed for a discovered model with no metadata. */
const DEFAULT_CONTEXT = 8_192;
const DEFAULT_MAX_OUTPUT = 4_096;

/** Local inference is free. */
const LOCAL_COST = 0;

/** A local server we know how to talk to. */
export interface LocalEndpoint {
  /** Provider id used in `provider/model` specs. */
  id: string;
  /** Human label. */
  label: string;
  /** Base URL without a trailing slash. */
  baseURL: string;
  /** Wire protocol. */
  protocol: 'ollama' | 'openai';
  /** Path (relative to baseURL) that lists models. */
  modelsPath: string;
}

/** The three servers probed by default, in priority order. */
export const DEFAULT_ENDPOINTS: readonly LocalEndpoint[] = [
  { id: 'ollama', label: 'Ollama', baseURL: 'http://localhost:11434', protocol: 'ollama', modelsPath: '/api/tags' },
  { id: 'lmstudio', label: 'LM Studio', baseURL: 'http://localhost:1234', protocol: 'openai', modelsPath: '/v1/models' },
  { id: 'vllm', label: 'vLLM', baseURL: 'http://localhost:8000', protocol: 'openai', modelsPath: '/v1/models' },
];

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

interface OllamaTag {
  name?: string;
  model?: string;
  size?: number;
  details?: {
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
}

interface OllamaTagsResponse {
  models?: OllamaTag[];
}

interface OpenAIModelEntry {
  id?: string;
  object?: string;
  owned_by?: string;
  context_length?: number;
  max_context_length?: number;
  max_model_len?: number;
}

interface OpenAIModelsResponse {
  data?: OpenAIModelEntry[];
  models?: OpenAIModelEntry[];
}

interface OpenAIChatChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { message?: string };
}

interface OllamaChatChunk {
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Result of probing a single endpoint. */
export interface DiscoveredServer {
  endpoint: LocalEndpoint;
  models: ModelInfo[];
}

/** Options accepted by `discoverLocal`. */
export interface DiscoverOptions {
  /** Endpoints to probe. Defaults to `DEFAULT_ENDPOINTS`. */
  endpoints?: readonly LocalEndpoint[];
  /** Per-probe timeout in ms. Defaults to 500. */
  timeoutMs?: number;
  /** Injectable fetch for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Build a `ModelInfo` for a locally served model. */
function localModel(provider: string, id: string, context?: number, vision = false): ModelInfo {
  return {
    id,
    provider,
    context: context && context > 0 ? context : DEFAULT_CONTEXT,
    maxOutput: Math.min(DEFAULT_MAX_OUTPUT, context && context > 0 ? context : DEFAULT_MAX_OUTPUT),
    inputCost: LOCAL_COST,
    outputCost: LOCAL_COST,
    capabilities: {
      tools: true,
      vision,
      reasoning: false,
      attachments: vision,
    },
  };
}

/** Heuristic: does this model id look like a vision model? */
function looksVision(id: string): boolean {
  return /llava|vision|gemma3|qwen2?\.?5?-vl|minicpm-v|moondream/i.test(id);
}

/** Parse an Ollama `/api/tags` payload into models. */
function parseOllamaModels(raw: unknown): ModelInfo[] {
  const body = raw as OllamaTagsResponse | null;
  const tags = Array.isArray(body?.models) ? body!.models! : [];
  const out: ModelInfo[] = [];
  for (const tag of tags) {
    const id = (tag.name ?? tag.model ?? '').trim();
    if (!id) continue;
    out.push(localModel('ollama', id, undefined, looksVision(id)));
  }
  return out;
}

/** Parse an OpenAI-compatible `/v1/models` payload into models. */
function parseOpenAIModels(provider: string, raw: unknown): ModelInfo[] {
  const body = raw as OpenAIModelsResponse | null;
  const entries = Array.isArray(body?.data)
    ? body!.data!
    : Array.isArray(body?.models)
      ? body!.models!
      : [];
  const out: ModelInfo[] = [];
  for (const entry of entries) {
    const id = (entry.id ?? '').trim();
    if (!id) continue;
    const context = entry.max_model_len ?? entry.max_context_length ?? entry.context_length;
    out.push(localModel(provider, id, context, looksVision(id)));
  }
  return out;
}

/** Fetch JSON with a hard timeout; resolves `null` on any failure. */
async function probeJson(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Probe one endpoint; returns `null` when it is not serving models. */
async function probeEndpoint(
  endpoint: LocalEndpoint,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<DiscoveredServer | null> {
  const url = `${endpoint.baseURL}${endpoint.modelsPath}`;
  const raw = await probeJson(url, timeoutMs, fetchImpl);
  if (raw === null) return null;
  const models =
    endpoint.protocol === 'ollama' ? parseOllamaModels(raw) : parseOpenAIModels(endpoint.id, raw);
  if (models.length === 0) return null;
  return { endpoint, models };
}

/**
 * Probe all endpoints in parallel and return the ones that answered with at
 * least one model. Never throws: a dead port is simply absent from the result.
 */
export async function discoverLocal(opts: DiscoverOptions = {}): Promise<DiscoveredServer[]> {
  const endpoints = opts.endpoints ?? DEFAULT_ENDPOINTS;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const results = await Promise.all(
    endpoints.map((endpoint) => probeEndpoint(endpoint, timeoutMs, fetchImpl)),
  );
  return results.filter((r): r is DiscoveredServer => r !== null);
}

/** Flatten discovery results into a single model list. */
export function discoveredModels(servers: DiscoveredServer[]): ModelInfo[] {
  return servers.flatMap((s) => s.models);
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/** Convert Argonaut messages into OpenAI chat-completions messages. */
function toOpenAIMessages(req: PromptRequest): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  for (const system of req.system) messages.push({ role: 'system', content: system });
  for (const message of req.messages) {
    const text = message.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    const role = message.role === 'tool' ? 'user' : message.role;
    messages.push({ role, content: text });
  }
  return messages;
}

/** Convert Argonaut messages into Ollama chat messages. */
function toOllamaMessages(req: PromptRequest): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  for (const system of req.system) messages.push({ role: 'system', content: system });
  for (const message of req.messages) {
    const text = message.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    const role = message.role === 'tool' ? 'user' : message.role;
    messages.push({ role, content: text });
  }
  return messages;
}

/** Split a byte stream into newline-delimited lines. */
async function* lines(chunks: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.length > 0) yield line;
      index = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  const tail = buffer.replace(/\r$/, '');
  if (tail.length > 0) yield tail;
}

/** Split a byte stream into SSE `data:` payloads. */
async function* sseData(chunks: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  for await (const line of lines(chunks)) {
    if (!line.startsWith('data:')) continue;
    yield line.slice(5).trim();
  }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeFinish(raw: string | null | undefined): StreamDelta['finishReason'] {
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'error':
      return 'error';
    default:
      return 'stop';
  }
}

/**
 * A provider backed by a single local server. The wire protocol is chosen from
 * the endpoint descriptor; both protocols stream through the injected
 * `HttpClient` when present, or the global `fetch` otherwise.
 */
export class LocalProvider implements Provider {
  readonly id: string;
  private readonly baseURL: string;
  private readonly protocol: 'ollama' | 'openai';
  private readonly http: ProviderCtx['http'] | undefined;
  private readonly extraBody: Record<string, unknown>;
  private readonly headers: Record<string, string>;

  constructor(
    endpoint: LocalEndpoint,
    cfg: ProviderConfig = {},
    ctx?: ProviderCtx,
  ) {
    this.id = endpoint.id;
    this.baseURL = (cfg.baseURL ?? endpoint.baseURL).replace(/\/+$/, '');
    this.protocol = endpoint.protocol;
    this.http = ctx?.http;
    this.extraBody = cfg.body ?? {};
    this.headers = { 'content-type': 'application/json', ...(cfg.headers ?? {}) };
  }

  async listModels(): Promise<ModelInfo[]> {
    const path = this.protocol === 'ollama' ? '/api/tags' : '/v1/models';
    const url = `${this.baseURL}${path}`;
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) return [];
      const raw = (await res.json()) as unknown;
      return this.protocol === 'ollama'
        ? parseOllamaModels(raw)
        : parseOpenAIModels(this.id, raw);
    } catch {
      return [];
    }
  }

  async countTokens(messages: Message[]): Promise<number> {
    let chars = 0;
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type === 'text') chars += part.text.length;
      }
    }
    return Math.ceil(chars / 4);
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    if (this.protocol === 'ollama') {
      yield* this.streamOllama(req);
    } else {
      yield* this.streamOpenAI(req);
    }
  }

  /** Obtain the raw byte stream for a POST, via HttpClient or fetch. */
  private async openStream(
    url: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    if (this.http) {
      return this.http.postStream(url, { headers: this.headers, body, signal });
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw makeError(CODES.Abort, `${this.id} stream aborted`, err);
      throw makeError(CODES.ProviderHttp, `${this.id} request failed: ${(err as Error).message}`, err);
    }
    if (res.status === 401 || res.status === 403) {
      throw makeError(CODES.ProviderAuth, `${this.id} auth failed (${res.status})`);
    }
    if (res.status >= 400) {
      throw makeError(CODES.ProviderHttp, `${this.id} request failed with status ${res.status}`);
    }
    if (!res.body) throw makeError(CODES.ProviderStreamCut, `${this.id} returned an empty body`);
    return res.body as unknown as AsyncIterable<Uint8Array>;
  }

  private buildOpenAIBody(req: PromptRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOpenAIMessages(req),
      stream: true,
      ...this.extraBody,
    };
    if (req.maxTokens) body['max_tokens'] = req.maxTokens;
    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((tool: ToolSchema) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    return body;
  }

  private async *streamOpenAI(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseURL}/v1/chat/completions`;
    const chunks = await this.openStream(url, this.buildOpenAIBody(req), req.signal);

    const calls = new Map<number, { id: string; name: string; started: boolean }>();
    let finishReason: StreamDelta['finishReason'] | undefined;
    let usage: Usage | undefined;
    let sawTerminal = false;

    try {
      for await (const payload of sseData(chunks)) {
        if (req.signal.aborted) throw makeError(CODES.Abort, `${this.id} stream aborted`);
        if (payload === '[DONE]') break;
        let chunk: OpenAIChatChunk;
        try {
          chunk = JSON.parse(payload) as OpenAIChatChunk;
        } catch {
          continue; // tolerate keep-alives / malformed frames
        }
        if (chunk.error) {
          yield { type: 'error', error: chunk.error.message ?? `${this.id} stream error` };
          yield { type: 'done', finishReason: 'error' };
          sawTerminal = true;
          return;
        }
        const choice = chunk.choices?.[0];
        if (choice) {
          const delta = choice.delta ?? {};
          const reasoning = delta.reasoning ?? delta.reasoning_content;
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            yield { type: 'reasoning', text: reasoning };
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield { type: 'text', text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const index = num(tc.index);
              let entry = calls.get(index);
              if (!entry) {
                entry = { id: tc.id ?? `call_${index}`, name: tc.function?.name ?? '', started: false };
                calls.set(index, entry);
              }
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name = tc.function.name;
              if (!entry.started) {
                entry.started = true;
                yield { type: 'tool_call_start', callId: entry.id, name: entry.name };
              }
              if (tc.function?.arguments) {
                yield { type: 'tool_call_delta', callId: entry.id, inputDelta: tc.function.arguments };
              }
            }
          }
          if (choice.finish_reason) finishReason = normalizeFinish(choice.finish_reason);
        }
        if (chunk.usage) {
          usage = {
            input: num(chunk.usage.prompt_tokens),
            output: num(chunk.usage.completion_tokens),
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: num(chunk.usage.completion_tokens_details?.reasoning_tokens),
          };
          yield { type: 'usage', usage };
        }
      }
    } catch (err) {
      if (req.signal.aborted) throw makeError(CODES.Abort, `${this.id} stream aborted`, err);
      throw makeError(CODES.ProviderStreamCut, `${this.id} stream cut: ${(err as Error).message}`, err);
    }

    for (const [, entry] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (entry.started) yield { type: 'tool_call_end', callId: entry.id };
    }

    if (!sawTerminal) {
      yield {
        type: 'done',
        usage,
        finishReason: finishReason ?? (calls.size > 0 ? 'tool_calls' : 'stop'),
      };
    }
  }

  private buildOllamaBody(req: PromptRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOllamaMessages(req),
      stream: true,
      ...this.extraBody,
    };
    if (req.maxTokens) body['options'] = { num_predict: req.maxTokens };
    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((tool: ToolSchema) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    return body;
  }

  private async *streamOllama(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseURL}/api/chat`;
    const chunks = await this.openStream(url, this.buildOllamaBody(req), req.signal);

    let usage: Usage | undefined;
    let finishReason: StreamDelta['finishReason'] | undefined;
    let sawTerminal = false;
    let callIndex = 0;

    try {
      for await (const line of lines(chunks)) {
        if (req.signal.aborted) throw makeError(CODES.Abort, `${this.id} stream aborted`);
        let chunk: OllamaChatChunk;
        try {
          chunk = JSON.parse(line) as OllamaChatChunk;
        } catch {
          continue;
        }
        if (chunk.error) {
          yield { type: 'error', error: chunk.error };
          yield { type: 'done', finishReason: 'error' };
          sawTerminal = true;
          return;
        }
        const message = chunk.message;
        if (message) {
          if (typeof message.thinking === 'string' && message.thinking.length > 0) {
            yield { type: 'reasoning', text: message.thinking };
          }
          if (typeof message.content === 'string' && message.content.length > 0) {
            yield { type: 'text', text: message.content };
          }
          if (Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
              const id = `call_${callIndex++}`;
              const name = call.function?.name ?? '';
              const args =
                typeof call.function?.arguments === 'string'
                  ? call.function.arguments
                  : JSON.stringify(call.function?.arguments ?? {});
              yield { type: 'tool_call_start', callId: id, name };
              yield { type: 'tool_call_delta', callId: id, inputDelta: args };
              yield { type: 'tool_call_end', callId: id, name };
            }
          }
        }
        if (chunk.done) {
          usage = {
            input: num(chunk.prompt_eval_count),
            output: num(chunk.eval_count),
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
          };
          yield { type: 'usage', usage };
          finishReason = normalizeFinish(chunk.done_reason);
          sawTerminal = true;
          break;
        }
      }
    } catch (err) {
      if (req.signal.aborted) throw makeError(CODES.Abort, `${this.id} stream aborted`, err);
      throw makeError(CODES.ProviderStreamCut, `${this.id} stream cut: ${(err as Error).message}`, err);
    }

    if (!sawTerminal) {
      // The connection closed before Ollama sent its `done: true` frame.
      throw makeError(CODES.ProviderStreamCut, `${this.id} stream ended without a terminal event`);
    }

    yield { type: 'done', usage, finishReason: finishReason ?? 'stop' };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Factory for the local provider family. The `type` is `local`; the concrete
 * server is selected by `cfg.baseURL` (matching one of the default endpoints)
 * or by `cfg.body.__endpoint`. When nothing matches, Ollama is assumed because
 * it is the most common local runtime.
 */
export const factory: ProviderFactory = {
  type: 'local',
  create(cfg: ProviderConfig, ctx?: ProviderCtx): Provider {
    const endpoint = resolveEndpoint(cfg);
    return new LocalProvider(endpoint, cfg, ctx);
  },
};

/** Pick the endpoint descriptor for a config. */
function resolveEndpoint(cfg: ProviderConfig): LocalEndpoint {
  const base = (cfg.baseURL ?? '').replace(/\/+$/, '');
  if (base) {
    const match = DEFAULT_ENDPOINTS.find((e) => e.baseURL === base);
    if (match) return match;
    // Unknown base URL: infer the protocol from the port.
    const protocol: 'ollama' | 'openai' = /:11434$/.test(base) ? 'ollama' : 'openai';
    return {
      id: protocol === 'ollama' ? 'ollama' : 'local',
      label: 'Local',
      baseURL: base,
      protocol,
      modelsPath: protocol === 'ollama' ? '/api/tags' : '/v1/models',
    };
  }
  return DEFAULT_ENDPOINTS[0]!;
}

/** Build a provider for a specific discovered endpoint. */
export function providerFor(endpoint: LocalEndpoint, cfg: ProviderConfig = {}, ctx?: ProviderCtx): Provider {
  return new LocalProvider(endpoint, cfg, ctx);
}

/**
 * Register a provider instance for every discovered server so that specs like
 * `ollama/llama3.2` resolve through the shared registry. Returns the ids that
 * were registered. The registry is typed structurally to avoid a hard import
 * cycle with `interface.ts`.
 */
export function registerDiscovered(
  target: { registerInstance(provider: Provider): void },
  servers: DiscoveredServer[],
  cfg: ProviderConfig = {},
  ctx?: ProviderCtx,
): string[] {
  const ids: string[] = [];
  for (const server of servers) {
    target.registerInstance(new LocalProvider(server.endpoint, cfg, ctx));
    ids.push(server.endpoint.id);
  }
  return ids;
}

export default factory;
