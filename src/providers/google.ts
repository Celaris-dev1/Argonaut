/**
 * provider-google — Google Gemini `generateContent` streaming adapter.
 *
 * Wire format notes (all verified against the public v1beta REST surface):
 *  - Streaming is `POST /v1beta/models/{model}:streamGenerateContent?alt=sse`.
 *  - The API key travels in the `x-goog-api-key` header (never the query string,
 *    so keys do not leak into logs / proxies).
 *  - Roles are `user` and `model`; consecutive same-role turns must be merged
 *    into a single `contents` entry or the API rejects the request.
 *  - Tool calls arrive as `parts[].functionCall` and are *not* streamed
 *    incrementally, so each one is expanded into a start/delta/end triple to
 *    keep the `StreamDelta` contract uniform with the other adapters. Call IDs
 *    are minted locally (`tool_*` via `lib/id.ts`) because Gemini assigns none.
 *  - Thought summaries arrive as `parts[].text` with `thought: true` and are
 *    surfaced as `reasoning` deltas (§5).
 *
 * Everything here is offline-testable: the only I/O goes through the injected
 * `HttpClient`, so tests can drive the adapter with canned SSE frames.
 */
import { ArgoError, Codes } from '../core/errors.ts';
import { mapEffort } from '../core/effort.ts';
import { newId } from '../lib/id.ts';
import { lookup } from './models.ts';
import type { Message, ModelInfo, Part, Usage } from '../core/types.ts';
import type { Provider, ProviderCtx, ProviderFactory, PromptRequest, StreamDelta, ToolSchema } from './interface.ts';
import type { ProviderConfig } from '../config/schema.ts';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
const API_VERSION = 'v1beta';
const KEYCHAIN_SERVICE = 'google';
const KEYCHAIN_ACCOUNT = 'api-key';

/** Gemini content block. */
interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiCandidate {
  content?: { role?: string; parts?: GeminiPart[] };
  finishReason?: string;
  index?: number;
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}

interface GeminiChunk {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string; status?: string };
}

interface GeminiModelEntry {
  name?: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}

const FINISH_REASONS: Record<string, 'stop' | 'tool_calls' | 'length' | 'error'> = {
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'stop',
  RECITATION: 'stop',
  OTHER: 'stop',
  MALFORMED_FUNCTION_CALL: 'error',
  BLOCKLIST: 'stop',
  PROHIBITED_CONTENT: 'stop',
  SPII: 'stop',
};

/** JSON-schema keywords Gemini's function-declaration parser rejects. */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  'additionalProperties',
  'definitions',
  '$defs',
  'examples',
  'default',
]);

/** Recursively drop keywords Gemini cannot parse out of a tool parameter schema. */
function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (Array.isArray(schema)) {
    return schema.map((entry) => sanitizeSchema(entry)) as unknown as Record<string, unknown>;
  }
  if (typeof schema !== 'object' || schema === null) return schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64-encode bytes without relying on Node/Bun globals. */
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

/** Collect `callId -> tool name` so tool results can be replayed as functionResponse. */
function indexToolNames(messages: Message[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') names.set(part.id, part.name);
    }
  }
  return names;
}

function partToGemini(part: Part, toolNames: Map<string, string>): GeminiPart | null {
  switch (part.type) {
    case 'text':
      return part.text.length > 0 ? { text: part.text } : null;
    case 'reasoning':
      return part.text.length > 0 ? { text: part.text, thought: true } : null;
    case 'tool_call':
      return { functionCall: { name: part.name, args: part.input ?? {} } };
    case 'tool_result': {
      const name = toolNames.get(part.callId) ?? 'tool';
      const response: Record<string, unknown> = { result: part.output.text };
      if (part.isError) response.error = part.output.text;
      return { functionResponse: { name, response } };
    }
    case 'image':
      return part.data ? { inlineData: { mimeType: part.mime, data: toBase64(part.data) } } : null;
    case 'file':
      return part.data ? { inlineData: { mimeType: part.mime, data: toBase64(part.data) } } : null;
    case 'patch':
      return part.patchText.length > 0 ? { text: part.patchText } : null;
    default:
      return null;
  }
}

/**
 * Translate Argonaut messages into Gemini `contents` + `systemInstruction`.
 * Consecutive turns sharing a role are folded together, which the API requires.
 */
function buildContents(messages: Message[]): { contents: GeminiContent[]; system: string[] } {
  const toolNames = indexToolNames(messages);
  const system: string[] = [];
  const contents: GeminiContent[] = [];

  for (const message of messages) {
    if (message.role === 'system') {
      for (const part of message.parts) {
        if (part.type === 'text' && part.text.length > 0) system.push(part.text);
      }
      continue;
    }

    const role: 'user' | 'model' = message.role === 'assistant' ? 'model' : 'user';
    const parts: GeminiPart[] = [];
    for (const part of message.parts) {
      const mapped = partToGemini(part, toolNames);
      if (mapped) parts.push(mapped);
    }
    if (parts.length === 0) continue;

    const previous = contents[contents.length - 1];
    if (previous && previous.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts });
  }

  return { contents, system };
}

function mapUsage(meta: GeminiUsageMetadata): Usage {
  return {
    input: meta.promptTokenCount ?? 0,
    output: meta.candidatesTokenCount ?? 0,
    cacheRead: meta.cachedContentTokenCount ?? 0,
    cacheWrite: 0,
    reasoning: meta.thoughtsTokenCount ?? 0,
  };
}

function httpError(status: number, detail: string): ArgoError {
  const code = status === 401 || status === 403 ? Codes.ProviderAuth : Codes.ProviderHttp;
  const trimmed = detail.trim().slice(0, 500);
  return new ArgoError(code, `google: HTTP ${status}${trimmed ? `: ${trimmed}` : ''}`);
}

/** SSE event boundary: LF LF or CRLF CRLF (spec allows both). */
const EVENT_BOUNDARY = /\r?\n\r?\n/;

/** Split a raw SSE buffer into complete events, returning the unconsumed tail. */
function drainEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  let start = 0;
  for (;;) {
    const match = EVENT_BOUNDARY.exec(buffer.slice(start));
    if (!match) break;
    const boundaryStart = start + match.index;
    events.push(buffer.slice(start, boundaryStart));
    start = boundaryStart + match[0].length;
  }
  return { events, rest: buffer.slice(start) };
}

/** Pull the concatenated `data:` payload out of one SSE event block. */
function eventData(block: string): string | null {
  const data: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) continue;
    data.push(line.slice(5).replace(/^ /, ''));
  }
  return data.length > 0 ? data.join('\n') : null;
}

class GoogleProvider implements Provider {
  readonly id = 'google';

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly ctx: ProviderCtx,
  ) {}

  private get baseUrl(): string {
    const raw = this.cfg.baseURL?.trim();
    return (raw && raw.length > 0 ? raw : DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  private async apiKey(): Promise<string> {
    const direct = this.cfg.apiKey?.trim();
    if (direct) return direct;
    const stored = await this.ctx.keychain.get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    if (stored) return stored;
    throw new ArgoError(
      Codes.ProviderAuth,
      'google: no API key (set providers.google.apiKey or run `argonaut auth login google`)',
    );
  }

  private async headers(signal: AbortSignal): Promise<Record<string, string>> {
    void signal;
    const key = await this.apiKey();
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-goog-api-key': key,
      ...(this.cfg.headers ?? {}),
    };
  }

  private buildBody(req: PromptRequest): Record<string, unknown> {
    const { contents, system } = buildContents(req.messages);
    const model = lookup(this.id, req.model);

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: req.maxTokens ?? model?.maxOutput ?? 8192,
    };
    if (req.effort) {
      const effort = mapEffort(this.id, req.effort) as {
        generationConfig?: Record<string, unknown>;
      };
      Object.assign(generationConfig, effort.generationConfig ?? {});
    }

    const body: Record<string, unknown> = { contents, generationConfig };

    // `req.system` blocks come from the context builder (instructions, agent
    // prompt, …); `system`-role messages in the transcript are appended after
    // them so both channels reach the model.
    const allSystem = [...req.system, ...system];
    if (allSystem.length > 0) {
      body.systemInstruction = { parts: allSystem.map((text) => ({ text })) };
    }

    if (req.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((tool: ToolSchema) => ({
            name: tool.name,
            description: tool.description,
            parameters: sanitizeSchema(tool.parameters),
          })),
        },
      ];
    }

    const variant = req.variant ? model?.variants?.[req.variant] : undefined;
    const extra = { ...(this.cfg.body ?? {}), ...(variant ?? {}) } as Record<string, unknown>;
    for (const [key, value] of Object.entries(extra)) {
      if (key === 'generationConfig' && typeof value === 'object' && value !== null) {
        Object.assign(generationConfig, value as Record<string, unknown>);
      } else {
        body[key] = value;
      }
    }

    return body;
  }

  async listModels(): Promise<ModelInfo[]> {
    const signal = new AbortController().signal;
    const headers = await this.headers(signal);
    const response = await this.ctx.http.get(
      `${this.baseUrl}/${API_VERSION}/models?pageSize=1000`,
      { headers, signal },
    );
    if (!response.ok) throw httpError(response.status, await response.text());

    const payload = (await response.json()) as { models?: GeminiModelEntry[] };
    const out: ModelInfo[] = [];
    for (const entry of payload.models ?? []) {
      const id = entry.name?.replace(/^models\//, '');
      if (!id) continue;
      if (!(entry.supportedGenerationMethods ?? []).includes('generateContent')) continue;
      const known = lookup(this.id, id);
      out.push({
        id,
        provider: this.id,
        context: entry.inputTokenLimit ?? known?.context ?? 1_048_576,
        maxOutput: entry.outputTokenLimit ?? known?.maxOutput ?? 8192,
        inputCost: known?.inputCost ?? 0,
        outputCost: known?.outputCost ?? 0,
        capabilities: known?.capabilities ?? {
          tools: true,
          vision: true,
          reasoning: false,
          attachments: true,
        },
      });
    }
    return out;
  }

  async countTokens(messages: Message[]): Promise<number> {
    const signal = new AbortController().signal;
    const headers = await this.headers(signal);
    const { contents, system } = buildContents(messages);
    const body: Record<string, unknown> = { contents };
    if (system.length > 0) body.systemInstruction = { parts: system.map((text) => ({ text })) };

    const payload = await this.ctx.http.postJson<{ totalTokens?: number }>(
      `${this.baseUrl}/${API_VERSION}/models/gemini-2.5-flash:countTokens`,
      { headers, body, signal },
    );
    return payload.totalTokens ?? 0;
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseUrl}/${API_VERSION}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;

    let headers: Record<string, string>;
    try {
      headers = await this.headers(req.signal);
    } catch (err) {
      yield { type: 'error', error: (err as Error).message, finishReason: 'error' };
      return;
    }

    const body = this.buildBody(req);
    const decoder = new TextDecoder();
    let buffer = '';
    let sawFinish = false;
    let sawToolCall = false;
    let sawContent = false;

    try {
      for await (const chunk of this.ctx.http.postStream(url, {
        headers,
        body,
        signal: req.signal,
      })) {
        buffer += decoder.decode(chunk, { stream: true });
        const { events, rest } = drainEvents(buffer);
        buffer = rest;

        for (const block of events) {
          const data = eventData(block);
          if (data === null) continue;
          if (data === '[DONE]') continue;

          let parsed: GeminiChunk;
          try {
            parsed = JSON.parse(data) as GeminiChunk;
          } catch {
            continue;
          }

          if (parsed.error) {
            yield {
              type: 'error',
              error: `google: ${parsed.error.message ?? 'stream error'}`,
              finishReason: 'error',
            };
            return;
          }

          if (parsed.promptFeedback?.blockReason) {
            yield {
              type: 'error',
              error: `google: blocked (${parsed.promptFeedback.blockReason})`,
              finishReason: 'error',
            };
            return;
          }

          if (parsed.usageMetadata) {
            yield { type: 'usage', usage: mapUsage(parsed.usageMetadata) };
          }

          for (const candidate of parsed.candidates ?? []) {
            for (const part of candidate.content?.parts ?? []) {
              if (part.functionCall) {
                sawToolCall = true;
                sawContent = true;
                const callId = newId('tool');
                const name = part.functionCall.name;
                yield { type: 'tool_call_start', callId, name };
                yield {
                  type: 'tool_call_delta',
                  callId,
                  inputDelta: JSON.stringify(part.functionCall.args ?? {}),
                };
                yield { type: 'tool_call_end', callId, name };
                continue;
              }
              if (typeof part.text === 'string' && part.text.length > 0) {
                sawContent = true;
                if (part.thought) yield { type: 'reasoning', text: part.text };
                else yield { type: 'text', text: part.text };
              }
            }

            if (candidate.finishReason) {
              sawFinish = true;
              const mapped = FINISH_REASONS[candidate.finishReason] ?? 'stop';
              yield {
                type: 'done',
                finishReason: sawToolCall ? 'tool_calls' : mapped,
              };
              return;
            }
          }
        }
      }
    } catch (err) {
      if (req.signal.aborted) {
        yield { type: 'error', error: 'aborted', finishReason: 'error' };
        return;
      }
      if (err instanceof ArgoError) {
        yield { type: 'error', error: err.message, finishReason: 'error' };
        return;
      }
      yield {
        type: 'error',
        error: `google: ${(err as Error)?.message ?? 'stream failed'}`,
        finishReason: 'error',
      };
      return;
    }

    if (sawFinish) return;

    if (sawContent) {
      yield { type: 'done', finishReason: sawToolCall ? 'tool_calls' : 'stop' };
      return;
    }

    yield {
      type: 'error',
      error: 'google: stream ended without a terminal event',
      finishReason: 'error',
    };
  }
}

export const factory: ProviderFactory = {
  type: 'google',
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider {
    return new GoogleProvider(cfg, ctx);
  },
};
