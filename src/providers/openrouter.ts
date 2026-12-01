/**
 * Argonaut provider adapter: OpenRouter.
 *
 * OpenAI-compatible chat-completions streaming plus live `GET /models`
 * listing merged into the bundled catalog. Self-contained on purpose:
 * cross-module imports are type-only or resolved dynamically so this
 * adapter can be built/tested in isolation from the rest of wave 1.
 */
import type {
  ModelInfo,
  Usage,
} from '../core/types';
import type {
  Provider,
  ProviderFactory,
  ProviderCtx,
  PromptRequest,
  StreamDelta,
} from '../providers/interface';
import type { ProviderConfig } from '../config/schema';
import type { HttpClient } from '../lib/http';

// ---------------------------------------------------------------------------
// Error plumbing (ArgoError when available, local fallback otherwise)
// ---------------------------------------------------------------------------

interface ArgoErrorLike extends Error {
  code: string;
  cause?: unknown;
}

const errorsMod = await import('../core/errors').catch(() => null);
const modelsMod = await import('../providers/models').catch(() => null);

function makeError(code: string, message: string, cause?: unknown): ArgoErrorLike {
  const Ctor = (errorsMod as { ArgoError?: new (code: string, message: string, cause?: unknown) => ArgoErrorLike } | null)?.ArgoError;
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

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

const EFFORT_MAP: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'high', // OpenRouter tops out at 'high'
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

function resolveApiKey(cfg: ProviderConfig): string | undefined {
  if (cfg.apiKey) {
    const m = /^\{env:([^}]+)\}$/.exec(cfg.apiKey.trim());
    if (m) return process.env[m[1]];
    return cfg.apiKey;
  }
  return process.env.OPENROUTER_API_KEY ?? process.env.OPENROUTER_KEY;
}

function mapLiveModel(m: ORModel): ModelInfo | null {
  const id = m.id;
  if (!id) return null;
  const inputs = m.architecture?.input_modalities ?? [];
  const params = m.supported_parameters ?? [];
  const vision = inputs.includes('image');
  return {
    id,
    provider: 'openrouter',
    context: num(m.context_length, 8192),
    maxOutput: num(m.top_provider?.max_completion_tokens, 4096),
    // OpenRouter pricing is USD per token (strings like "0.0000015")
    inputCost: num(m.pricing?.prompt, 0),
    outputCost: num(m.pricing?.completion, 0),
    capabilities: {
      tools: params.includes('tools') || params.includes('tool_choice'),
      vision,
      reasoning: params.includes('reasoning') || params.includes('include_reasoning'),
      attachments: vision,
    },
  };
}

function bundledOpenrouterModels(): ModelInfo[] {
  // Test seam: lets offline tests inject a bundled catalog without the
  // models-registry module being present yet (module namespace objects
  // cannot be re-bound at runtime).
  const seam = (globalThis as { __ARGO_BUNDLED_OPENROUTER__?: ModelInfo[] }).__ARGO_BUNDLED_OPENROUTER__;
  if (Array.isArray(seam)) return seam;
  const bundled = (modelsMod as { BUNDLED_MODELS?: ModelInfo[] } | null)?.BUNDLED_MODELS;
  if (!Array.isArray(bundled)) return [];
  return bundled.filter((m) => m.provider === 'openrouter');
}

function mergeWithCatalog(live: ModelInfo[]): ModelInfo[] {
  const byId = new Map<string, ModelInfo>();
  for (const m of bundledOpenrouterModels()) byId.set(m.id, m);
  for (const m of live) byId.set(m.id, m); // live listing wins
  return [...byId.values()];
}

function applyCustomModels(models: ModelInfo[], custom?: Record<string, Partial<ModelInfo>>): ModelInfo[] {
  if (!custom) return models;
  return models.map((m) => {
    const over = custom[m.id];
    return over ? { ...m, ...over, capabilities: { ...m.capabilities, ...(over.capabilities ?? {}) } } : m;
  });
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
  private readonly http?: HttpClient;
  private catalog: ModelInfo[] | null = null;

  constructor(cfg: ProviderConfig = {}, ctx?: ProviderCtx) {
    this.baseURL = (cfg.baseURL ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = resolveApiKey(cfg);
    this.extraHeaders = { ...(cfg.headers ?? {}) };
    this.extraBody = { ...(cfg.body ?? {}) };
    this.customModels = cfg.models;
    this.http = ctx?.http;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      ...this.extraHeaders,
    };
    if (this.apiKey) h['authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  private async requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseURL}${path}`;
    if (this.http) {
      const res = await this.http.get(url, { headers: this.headers(), signal: signal ?? new AbortController().signal });
      if (res.status === 401 || res.status === 403) {
        throw makeError(CODES.ProviderAuth, `openrouter auth failed (${res.status})`);
      }
      if (res.status >= 400) {
        throw makeError(CODES.ProviderHttp, `openrouter ${path} failed with status ${res.status}`);
      }
      return (await res.json()) as T;
    }
    const res = await fetch(url, { headers: this.headers(), signal: signal ?? null });
    if (res.status === 401 || res.status === 403) {
      throw makeError(CODES.ProviderAuth, `openrouter auth failed (${res.status})`);
    }
    if (res.status >= 400) {
      throw makeError(CODES.ProviderHttp, `openrouter ${path} failed with status ${res.status}`);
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
      if ((err as ArgoErrorLike).code === CODES.ProviderAuth) throw err;
      live = [];
    }
    const merged = applyCustomModels(mergeWithCatalog(live), this.customModels);
    this.catalog = merged;
    return merged;
  }

  async countTokens(messages: { parts: Array<{ type: string; text?: string }> }[]): Promise<number> {
    let chars = 0;
    for (const m of messages) {
      for (const p of m.parts) {
        if (typeof p.text === 'string') chars += p.text.length;
      }
    }
    return Math.ceil(chars / 4);
  }

  private buildBody(req: PromptRequest): Record<string, unknown> {
    const messages: Array<Record<string, unknown>> = [];
    for (const s of req.system) messages.push({ role: 'system', content: s });
    for (const m of req.messages) {
      const text = m.parts
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      messages.push({ role: m.role === 'tool' ? 'assistant' : m.role, content: text });
    }

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      ...this.extraBody,
    };
    if (req.maxTokens) body['max_tokens'] = req.maxTokens;
    if (req.effort) body['reasoning'] = { effort: EFFORT_MAP[req.effort] ?? 'medium' };
    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    return body;
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseURL}/chat/completions`;
    const body = this.buildBody(req);
    let chunks: AsyncIterable<Uint8Array>;

    if (this.http) {
      chunks = this.http.postStream(url, { headers: this.headers(), body, signal: req.signal });
    } else {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: req.signal,
        });
      } catch (err) {
        if (req.signal.aborted) throw makeError(CODES.Abort, 'openrouter stream aborted', err);
        throw makeError(CODES.ProviderHttp, `openrouter request failed: ${(err as Error).message}`, err);
      }
      if (res.status === 401 || res.status === 403) {
        throw makeError(CODES.ProviderAuth, `openrouter auth failed (${res.status})`);
      }
      if (res.status >= 400) {
        throw makeError(CODES.ProviderHttp, `openrouter chat/completions failed with status ${res.status}`);
      }
      if (!res.body) throw makeError(CODES.ProviderStreamCut, 'openrouter returned empty body');
      chunks = res.body as unknown as AsyncIterable<Uint8Array>;
    }

    const calls = new Map<number, { id: string; name: string; started: boolean; args: string }>();
    let finishReason: StreamDelta['finishReason'] | undefined;
    let usage: Usage | undefined;
    let sawTerminal = false;

    try {
      for await (const line of sseLines(chunks)) {
        if (req.signal.aborted) throw makeError(CODES.Abort, 'openrouter stream aborted');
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
          if (delta.reasoning || delta.reasoning_content) {
            yield { type: 'reasoning', text: delta.reasoning ?? delta.reasoning_content ?? '' };
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield { type: 'text', text: delta.content };
          }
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
            cacheRead: num(chunk.usage.cache_read_input_tokens),
            cacheWrite: num(chunk.usage.cache_creation_input_tokens),
            reasoning: num(chunk.usage.completion_tokens_details?.reasoning_tokens),
          };
          yield { type: 'usage', usage };
        }
      }
    } catch (err) {
      if (req.signal.aborted) throw makeError(CODES.Abort, 'openrouter stream aborted', err);
      throw makeError(CODES.ProviderStreamCut, `openrouter stream cut: ${(err as Error).message}`, err);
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
// Factory
// ---------------------------------------------------------------------------

export const factory: ProviderFactory = {
  type: 'openrouter',
  create(cfg: ProviderConfig, ctx?: ProviderCtx): Provider {
    return new OpenRouterProvider(cfg, ctx);
  },
};

export default factory;
