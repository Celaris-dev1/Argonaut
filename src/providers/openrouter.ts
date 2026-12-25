/**
 * Argonaut provider adapter: OpenRouter.
 *
 * OpenAI-compatible chat-completions streaming plus live `GET /models`
 * listing merged into the bundled catalog (§5). The adapter is offline
 * testable: every network call flows through the injected `HttpClient`, and
 * the bundled catalog is read from `providers/models.ts`.
 */
import { liftToolImages } from './tool-images.ts';
import { readDelta, thoughtsFor } from './thoughts.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { BUNDLED_MODELS } from './models.ts';
import type { Message, ModelInfo, Part, Usage } from '../core/types.ts';
import type {
  PromptRequest,
  Provider,
  ProviderCtx,
  ProviderFactory,
  StreamDelta,
  ToolSchema,
} from './interface.ts';
import type { ProviderConfig } from '../config/schema.ts';
import type { HttpTransport } from '../lib/http.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

const KEYCHAIN_SERVICE = 'argonaut';
const KEYCHAIN_ACCOUNT = 'openrouter';

/** OpenRouter tops out at `high`; `max` collapses onto it. */
const EFFORT_MAP: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'high',
};

// ---------------------------------------------------------------------------
// Wire types (OpenRouter / OpenAI-compatible)
// ---------------------------------------------------------------------------

interface ORPricing {
  prompt?: string;
  completion?: string;
}

interface ORModel {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: ORPricing;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
  supported_parameters?: string[];
  top_provider?: { max_completion_tokens?: number | null };
}

interface ORModelsResponse {
  data?: ORModel[];
}

interface ORToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ORChunk {
  error?: { message?: string; code?: number | string };
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ORToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    /** OpenRouter reports cached prompt tokens here. */
    prompt_tokens_details?: { cached_tokens?: number } | null;
    /** Anthropic-style aliases, tolerated for compatibility. */
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/**
 * OpenRouter prices are USD *per token* (e.g. `"0.000003"`), while the shared
 * catalog convention is USD *per 1,000,000 tokens* (see `core/cost.ts`).
 */
function perMillion(v: unknown): number {
  return num(v, 0) * 1_000_000;
}

function resolveApiKey(cfg: ProviderConfig): string | undefined {
  const raw = cfg.apiKey?.trim();
  if (raw) {
    const m = /^\{env:([^}]+)\}$/.exec(raw);
    if (m) return process.env[m[1] ?? ''];
    return raw;
  }
  return process.env.OPENROUTER_API_KEY ?? process.env.ARGO_OPENROUTER_API_KEY;
}

function mapLiveModel(m: ORModel): ModelInfo | null {
  const id = m.id;
  if (typeof id !== 'string' || id.length === 0) return null;
  const inputs = m.architecture?.input_modalities ?? [];
  const params = m.supported_parameters ?? [];
  const vision = inputs.includes('image');
  return {
    id,
    provider: 'openrouter',
    context: num(m.context_length, 8192),
    maxOutput: num(m.top_provider?.max_completion_tokens, 4096),
    inputCost: perMillion(m.pricing?.prompt),
    outputCost: perMillion(m.pricing?.completion),
    capabilities: {
      tools: params.includes('tools') || params.includes('tool_choice'),
      vision,
      reasoning: params.includes('reasoning') || params.includes('include_reasoning'),
      attachments: vision,
    },
  };
}

function bundledOpenrouterModels(): ModelInfo[] {
  return BUNDLED_MODELS.filter((m) => m.provider === 'openrouter');
}

/** Live listing wins over the bundled catalog; bundled-only entries are kept. */
function mergeWithCatalog(live: ModelInfo[]): ModelInfo[] {
  const byId = new Map<string, ModelInfo>();
  for (const m of bundledOpenrouterModels()) byId.set(m.id, m);
  for (const m of live) byId.set(m.id, m);
  return [...byId.values()];
}

/**
 * Apply `providers.openrouter.models` overrides. Unknown ids are appended as
 * new models so users can register private/self-hosted routes.
 */
function applyCustomModels(models: ModelInfo[], custom?: Record<string, Partial<ModelInfo>>): ModelInfo[] {
  if (!custom || typeof custom !== 'object') return models;
  const out = models.map((m) => ({ ...m, capabilities: { ...m.capabilities } }));
  for (const [id, patch] of Object.entries(custom)) {
    if (!patch || typeof patch !== 'object') continue;
    const index = out.findIndex((m) => m.id === id);
    if (index === -1) {
      out.push({
        id,
        provider: patch.provider ?? 'openrouter',
        context: patch.context ?? 0,
        maxOutput: patch.maxOutput ?? 0,
        inputCost: patch.inputCost ?? 0,
        outputCost: patch.outputCost ?? 0,
        capabilities: {
          tools: true,
          vision: false,
          reasoning: false,
          attachments: false,
          ...(patch.capabilities ?? {}),
        },
        variants: patch.variants,
      });
      continue;
    }
    const base = out[index];
    if (!base) continue;
    out[index] = {
      ...base,
      ...patch,
      capabilities: { ...base.capabilities, ...(patch.capabilities ?? {}) },
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Message translation (OpenAI chat-completions shape)
// ---------------------------------------------------------------------------

interface ChatContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64-encode bytes without depending on Node/Bun globals. */
function toBase64(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const b0 = data[i]!;
    const b1 = data[i + 1];
    const b2 = data[i + 2];
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : B64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

function dataUrl(mime: string, data: Uint8Array): string {
  return `data:${mime};base64,${toBase64(data)}`;
}

function partToContent(part: Part): ChatContentPart | null {
  switch (part.type) {
    case 'text':
      return part.text.length > 0 ? { type: 'text', text: part.text } : null;
    case 'patch':
      return part.patchText.length > 0 ? { type: 'text', text: part.patchText } : null;
    case 'image':
    case 'file':
      return part.data ? { type: 'image_url', image_url: { url: dataUrl(part.mime, part.data) } } : null;
    default:
      return null;
  }
}

/**
 * Translate Argonaut messages into chat-completions messages.
 *
 * Assistant tool calls become `tool_calls`; tool results become one
 * `role: 'tool'` message per result keyed by `tool_call_id`. Reasoning parts
 * are dropped (not replayable in chat mode).
 */
function buildChatMessages(messages: Message[], thinker: string): ChatMessage[] {
  const out: ChatMessage[] = [];

  for (const message of messages) {
    if (message.role === 'system') {
      const text = message.parts
        .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      if (text.length > 0) out.push({ role: 'system', content: text });
      continue;
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.type !== 'tool_result') continue;
        out.push({ role: 'tool', tool_call_id: part.callId, content: part.output.text });
      }
      continue;
    }

    const toolCalls: NonNullable<ChatMessage['tool_calls']> = [];
    const contentParts: ChatContentPart[] = [];
    let plainText = '';

    for (const part of message.parts) {
      if (part.type === 'tool_call') {
        toolCalls.push({
          id: part.id,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
        continue;
      }
      if (part.type === 'tool_result') {
        // Tolerate tool results attached to a non-tool message.
        out.push({ role: 'tool', tool_call_id: part.callId, content: part.output.text });
        continue;
      }
      if (part.type === 'reasoning') continue;
      const mapped = partToContent(part);
      if (!mapped) continue;
      if (mapped.type === 'text') plainText += mapped.text ?? '';
      else contentParts.push(mapped);
    }

    if (message.role === 'assistant') {
      const entry: ChatMessage = {
        role: 'assistant',
        content: plainText.length > 0 ? plainText : null,
      };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      Object.assign(entry, thoughtsFor(message, thinker, plainText));
      if (entry.content !== null || entry.tool_calls) out.push(entry);
      continue;
    }

    if (contentParts.length > 0) {
      const parts: ChatContentPart[] = [];
      if (plainText.length > 0) parts.push({ type: 'text', text: plainText });
      parts.push(...contentParts);
      out.push({ role: 'user', content: parts });
    } else if (plainText.length > 0) {
      out.push({ role: 'user', content: plainText });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// SSE decoding
// ---------------------------------------------------------------------------

async function* sseLines(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let buf = '';
  const dec = new TextDecoder();
  for await (const chunk of chunks) {
    buf += dec.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.length > 0) yield line;
    }
  }
  buf += dec.decode();
  if (buf.trim().length > 0) yield buf.trim();
}

function normalizeFinish(raw: string): StreamDelta['finishReason'] {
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

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class OpenRouterProvider implements Provider {
  readonly id = 'openrouter';
  private readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody: Record<string, unknown>;
  private readonly customModels?: Record<string, Partial<ModelInfo>>;
  private readonly http?: HttpTransport;
  private readonly ctx?: ProviderCtx;
  private catalog: ModelInfo[] | null = null;

  constructor(cfg: ProviderConfig = {}, ctx?: ProviderCtx) {
    this.baseURL = (cfg.baseURL ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = resolveApiKey(cfg);
    this.extraHeaders = { ...(cfg.headers ?? {}) };
    this.extraBody = { ...(cfg.body ?? {}) };
    this.customModels = cfg.models;
    this.http = ctx?.http;
    this.ctx = ctx;
  }

  /** Keychain first (when available), then config/env. */
  private async apiKeyValue(): Promise<string | undefined> {
    if (this.apiKey) return this.apiKey;
    const keychain = this.ctx?.keychain;
    if (keychain) {
      try {
        const stored = await keychain.get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        if (typeof stored === 'string' && stored.trim().length > 0) return stored.trim();
      } catch {
        // A broken keychain must never block env-based auth.
      }
    }
    return undefined;
  }

  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      ...this.extraHeaders,
    };
    const key = await this.apiKeyValue();
    if (key) h['authorization'] = `Bearer ${key}`;
    return h;
  }

  private async requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseURL}${path}`;
    const headers = await this.headers();
    const sig = signal ?? new AbortController().signal;
    if (this.http) {
      const res = await this.http.get(url, { headers, signal: sig });
      if (res.status === 401 || res.status === 403) {
        throw new ArgoError(Codes.ProviderAuth, `openrouter auth failed (${res.status})`);
      }
      if (res.status >= 400) {
        throw new ArgoError(Codes.ProviderHttp, `openrouter ${path} failed with status ${res.status}`);
      }
      return (await res.json()) as T;
    }
    const res = await fetch(url, { headers, signal: sig });
    if (res.status === 401 || res.status === 403) {
      throw new ArgoError(Codes.ProviderAuth, `openrouter auth failed (${res.status})`);
    }
    if (res.status >= 400) {
      throw new ArgoError(Codes.ProviderHttp, `openrouter ${path} failed with status ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.catalog) return this.catalog;
    let live: ModelInfo[] = [];
    try {
      const body = await this.requestJson<ORModelsResponse>('/models');
      live = (body.data ?? [])
        .map(mapLiveModel)
        .filter((m): m is ModelInfo => m !== null);
    } catch (err) {
      // Live listing is best-effort: fall back to the bundled catalog.
      if (err instanceof ArgoError && err.code === Codes.ProviderAuth) throw err;
      live = [];
    }
    const merged = applyCustomModels(mergeWithCatalog(live), this.customModels);
    this.catalog = merged;
    return merged;
  }

  async countTokens(messages: Message[]): Promise<number> {
    let chars = 0;
    for (const m of messages) {
      for (const p of m.parts) {
        if (p.type === 'text') chars += p.text.length;
        else if (p.type === 'reasoning') chars += p.text.length;
        else if (p.type === 'patch') chars += p.patchText.length;
        else if (p.type === 'tool_call') chars += JSON.stringify(p.input ?? {}).length + p.name.length;
        else if (p.type === 'tool_result') chars += p.output.text.length;
      }
    }
    return Math.ceil(chars / 4);
  }

  private canSee(model: string): boolean {
    const known = this.catalog ?? applyCustomModels(mergeWithCatalog([]), this.customModels);
    return known.some((m) => m.id === model && m.capabilities.vision);
  }

  private buildBody(req: PromptRequest): Record<string, unknown> {
    const messages: ChatMessage[] = [];
    if (req.system.length > 0) {
      messages.push({ role: 'system', content: req.system.join('\n\n') });
    }
    messages.push(...buildChatMessages(liftToolImages(req.messages, this.canSee(req.model)), `${this.id}/${req.model}`));

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      // OpenRouter only reports usage when explicitly asked to.
      stream_options: { include_usage: true },
      ...this.extraBody,
    };
    if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
    if (req.effort) body['reasoning'] = { effort: EFFORT_MAP[req.effort] ?? 'medium' };
    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((t: ToolSchema) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body['tool_choice'] = 'auto';
    }
    return body;
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseURL}/chat/completions`;
    const body = this.buildBody(req);
    const headers = await this.headers();
    let chunks: AsyncIterable<Uint8Array>;

    if (this.http) {
      chunks = this.http.postStream(url, { headers, body, signal: req.signal });
    } else {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: req.signal,
        });
      } catch (err) {
        if (req.signal.aborted) throw new ArgoError(Codes.Abort, 'openrouter stream aborted', err);
        throw new ArgoError(Codes.ProviderHttp, `openrouter request failed: ${(err as Error).message}`, err);
      }
      if (res.status === 401 || res.status === 403) {
        throw new ArgoError(Codes.ProviderAuth, `openrouter auth failed (${res.status})`);
      }
      if (res.status >= 400) {
        throw new ArgoError(Codes.ProviderHttp, `openrouter chat/completions failed with status ${res.status}`);
      }
      if (!res.body) throw new ArgoError(Codes.ProviderStreamCut, 'openrouter returned empty body');
      chunks = res.body as unknown as AsyncIterable<Uint8Array>;
    }

    const calls = new Map<number, { id: string; name: string; started: boolean; args: string }>();
    let finishReason: StreamDelta['finishReason'] | undefined;
    let usage: Usage | undefined;
    let sawTerminal = false;

    try {
      for await (const line of sseLines(chunks)) {
        if (req.signal.aborted) throw new ArgoError(Codes.Abort, 'openrouter stream aborted');
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') break;
        let chunk: ORChunk;
        try {
          chunk = JSON.parse(payload) as ORChunk;
        } catch {
          continue; // tolerate keep-alive / malformed lines
        }
        if (chunk.error) {
          yield { type: 'error', error: chunk.error.message ?? 'openrouter stream error' };
          yield { type: 'done', finishReason: 'error' };
          sawTerminal = true;
          return;
        }
        const choice = chunk.choices?.[0];
        if (choice) {
          const delta = choice.delta ?? {};
          const { thoughts, text } = readDelta(delta);
          if (thoughts) yield { type: 'reasoning', ...thoughts };
          if (text) yield { type: 'text', text };
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = num(tc.index, 0);
              let entry = calls.get(idx);
              if (!entry) {
                entry = { id: tc.id ?? `call_${idx}`, name: tc.function?.name ?? '', started: false, args: '' };
                calls.set(idx, entry);
              }
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name = tc.function.name;
              if (!entry.started) {
                entry.started = true;
                yield { type: 'tool_call_start', callId: entry.id, name: entry.name };
              }
              if (tc.function?.arguments) {
                entry.args += tc.function.arguments;
                yield { type: 'tool_call_delta', callId: entry.id, inputDelta: tc.function.arguments };
              }
            }
          }
          if (choice.finish_reason) {
            finishReason = normalizeFinish(choice.finish_reason);
          }
        }
        if (chunk.usage) {
          usage = {
            input: num(chunk.usage.prompt_tokens),
            output: num(chunk.usage.completion_tokens),
            cacheRead: num(
              chunk.usage.prompt_tokens_details?.cached_tokens ??
                chunk.usage.cache_read_input_tokens,
            ),
            cacheWrite: num(chunk.usage.cache_creation_input_tokens),
            reasoning: num(chunk.usage.completion_tokens_details?.reasoning_tokens),
          };
          yield { type: 'usage', usage };
        }
      }
    } catch (err) {
      if (req.signal.aborted) throw new ArgoError(Codes.Abort, 'openrouter stream aborted', err);
      if (err instanceof ArgoError) throw err;
      throw new ArgoError(Codes.ProviderStreamCut, `openrouter stream cut: ${(err as Error).message}`, err);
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
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export const factory: ProviderFactory = {
  type: 'openrouter',
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider {
    return new OpenRouterProvider(cfg, ctx);
  },
};

export default factory;
