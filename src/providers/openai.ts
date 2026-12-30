/**
 * provider-openai — OpenAI-compatible adapter.
 *
 * Supports two wire formats behind one `Provider`:
 *
 *  1. `chat` (default) — `POST /chat/completions` with `stream: true`.
 *     Tool calls arrive as incremental `choices[].delta.tool_calls[]` entries
 *     keyed by `index`, so they are re-assembled and replayed as
 *     start/delta/end triples.
 *
 *  2. `responses` — `POST /responses` with `stream: true`. The Responses API
 *     emits typed events (`response.output_text.delta`,
 *     `response.function_call_arguments.delta`, …) which map almost 1:1 onto
 *     `StreamDelta`.
 *
 * Both formats share:
 *  - reasoning effort mapping via `core/effort.ts` (`reasoning_effort` for
 *    chat, `reasoning: { effort }` for responses),
 *  - prompt-cache hints (`prompt_cache_key` + `prompt_cache_retention` on
 *    chat; `prompt_cache_key` on responses) gated by `req.cacheHints`,
 *  - usage normalization into the shared `Usage` shape.
 *
 * The adapter is offline-testable: all I/O flows through the injected
 * `HttpClient`, so tests feed canned SSE frames.
 */
import { liftToolImages } from './tool-images.ts';
import { acceptsThoughts, readDelta, refusesThoughts, thoughtsFor } from './thoughts.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { mapEffort } from '../core/effort.ts';
import { lookup } from './models.ts';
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

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const KEYCHAIN_SERVICE = 'openai';
const KEYCHAIN_ACCOUNT = 'api-key';

/** Which wire format the adapter speaks. */
export type OpenAIApiMode = 'chat' | 'responses';

/* ------------------------------------------------------------------ */
/* Wire types (only the fields we read)                                */
/* ------------------------------------------------------------------ */

interface ChatToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatDelta {
  role?: string;
  content?: string | Array<Record<string, unknown>> | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ChatToolCallDelta[];
}

interface ChatChoice {
  index?: number;
  delta?: ChatDelta;
  message?: ChatDelta;
  finish_reason?: string | null;
}

interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface ChatChunk {
  id?: string;
  object?: string;
  choices?: ChatChoice[];
  usage?: ChatUsage;
  error?: { message?: string; type?: string; code?: string };
}

interface ResponsesEvent {
  type?: string;
  delta?: string;
  item_id?: string;
  output_index?: number;
  name?: string;
  arguments?: string;
  call_id?: string;
  response?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
      output_tokens_details?: { reasoning_tokens?: number };
    };
    status?: string;
    error?: { message?: string } | null;
  };
  error?: { message?: string; code?: string };
  message?: string;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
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

/** Split an SSE buffer into complete event blocks, returning the tail. */
function drainEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  let rest = buffer;
  for (;;) {
    const boundary = rest.indexOf('\n\n');
    if (boundary === -1) break;
    events.push(rest.slice(0, boundary));
    rest = rest.slice(boundary + 2);
  }
  return { events, rest };
}

/** Concatenate the `data:` payload lines of one SSE event block. */
function eventData(block: string): string | null {
  const data: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) continue;
    data.push(line.slice(5).replace(/^ /, ''));
  }
  return data.length > 0 ? data.join('\n') : null;
}

function normalizeFinish(raw: string | null | undefined): StreamDelta['finishReason'] {
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'content_filter':
      return 'stop';
    case 'error':
      return 'error';
    default:
      return 'stop';
  }
}

function mapChatUsage(usage: ChatUsage): Usage {
  return {
    input: num(usage.prompt_tokens),
    output: num(usage.completion_tokens),
    cacheRead: num(usage.prompt_tokens_details?.cached_tokens),
    cacheWrite: 0,
    reasoning: num(usage.completion_tokens_details?.reasoning_tokens),
  };
}

function mapResponsesUsage(usage: NonNullable<NonNullable<ResponsesEvent['response']>['usage']>): Usage {
  return {
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.input_tokens_details?.cached_tokens),
    cacheWrite: 0,
    reasoning: num(usage.output_tokens_details?.reasoning_tokens),
  };
}

/** Collect `callId -> tool name` so tool results can be replayed. */
function indexToolNames(messages: Message[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') names.set(part.id, part.name);
    }
  }
  return names;
}

/* ------------------------------------------------------------------ */
/* Message translation — chat completions                              */
/* ------------------------------------------------------------------ */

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

function partToChatContent(part: Part): ChatContentPart | null {
  switch (part.type) {
    case 'text':
      return part.text.length > 0 ? { type: 'text', text: part.text } : null;
    case 'image':
      return part.data ? { type: 'image_url', image_url: { url: dataUrl(part.mime, part.data) } } : null;
    case 'file':
      return part.data ? { type: 'image_url', image_url: { url: dataUrl(part.mime, part.data) } } : null;
    case 'patch':
      return part.patchText.length > 0 ? { type: 'text', text: part.patchText } : null;
    default:
      return null;
  }
}

/**
 * Translate Argonaut messages into chat-completions messages.
 *
 * Tool calls and their results are split into the OpenAI shape: an assistant
 * message carrying `tool_calls`, followed by one `role: 'tool'` message per
 * result. Thinking goes back to `thinker`, the model it came from.
 */
function buildChatMessages(messages: Message[], thinker?: string): ChatMessage[] {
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
        out.push({
          role: 'tool',
          tool_call_id: part.callId,
          content: part.output.text,
        });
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
      const mapped = partToChatContent(part);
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
      if (thinker !== undefined) Object.assign(entry, thoughtsFor(message, thinker, plainText));
      if (entry.content !== null || entry.tool_calls) out.push(entry);
      continue;
    }

    // user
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

/* ------------------------------------------------------------------ */
/* Message translation — responses API                                 */
/* ------------------------------------------------------------------ */

interface ResponsesInputItem {
  type: 'message' | 'function_call' | 'function_call_output';
  role?: 'user' | 'assistant' | 'system';
  content?: Array<{ type: 'input_text' | 'output_text' | 'input_image'; text?: string; image_url?: string }>;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
}

function buildResponsesInput(messages: Message[]): {
  instructions: string[];
  input: ResponsesInputItem[];
} {
  const instructions: string[] = [];
  const input: ResponsesInputItem[] = [];

  for (const message of messages) {
    if (message.role === 'system') {
      for (const part of message.parts) {
        if (part.type === 'text' && part.text.length > 0) instructions.push(part.text);
      }
      continue;
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.type !== 'tool_result') continue;
        input.push({
          type: 'function_call_output',
          call_id: part.callId,
          output: part.output.text,
        });
      }
      continue;
    }

    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
    const content: NonNullable<ResponsesInputItem['content']> = [];

    for (const part of message.parts) {
      if (part.type === 'tool_call') {
        input.push({
          type: 'function_call',
          call_id: part.id,
          name: part.name,
          arguments: JSON.stringify(part.input ?? {}),
        });
        continue;
      }
      if (part.type === 'reasoning') continue;
      if (part.type === 'text' && part.text.length > 0) {
        content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text });
        continue;
      }
      if (part.type === 'patch' && part.patchText.length > 0) {
        content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: part.patchText });
        continue;
      }
      if ((part.type === 'image' || part.type === 'file') && part.data) {
        content.push({ type: 'input_image', image_url: dataUrl(part.mime, part.data) });
      }
    }

    if (content.length > 0) input.push({ type: 'message', role, content });
  }

  return { instructions, input };
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

/** Per-stream bookkeeping for chat-completions tool-call reassembly. */
interface ChatStreamState {
  calls: Map<number, string>;
  finishReason: StreamDelta['finishReason'] | undefined;
}

class OpenAIProvider implements Provider {
  readonly id: string;

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly ctx: ProviderCtx,
    id = 'openai',
  ) {
    this.id = id;
  }

  /* -------------------------------------------------- configuration */

  private get baseUrl(): string {
    const raw = this.cfg.baseURL?.trim();
    return (raw && raw.length > 0 ? raw : OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  /** `chat` unless explicitly configured otherwise. */
  private get apiMode(): OpenAIApiMode {
    const raw = this.cfg.body?.['api'];
    if (raw === 'responses') return 'responses';
    if (raw === 'chat' || raw === 'chat_completions') return 'chat';
    return 'chat';
  }

  private async apiKey(): Promise<string> {
    const direct = this.cfg.apiKey?.trim();
    if (direct) return direct;
    const stored = await this.ctx.keychain.get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    if (stored) return stored;
    throw new ArgoError(
      Codes.ProviderAuth,
      `${this.id}: no API key (set providers.${this.id}.apiKey or run \`argonaut auth login ${this.id}\`)`,
    );
  }

  private async headers(): Promise<Record<string, string>> {
    const key = await this.apiKey();
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${key}`,
      ...(this.cfg.headers ?? {}),
    };
  }

  /* -------------------------------------------------- request bodies */

  /** Body extras from config + the selected model variant. */
  private extraBody(req: PromptRequest): Record<string, unknown> {
    const model = lookup(this.id, req.model);
    const variant = req.variant ? model?.variants?.[req.variant] : undefined;
    const merged: Record<string, unknown> = {
      ...(this.cfg.body ?? {}),
      ...(variant ?? {}),
    };
    // `api` is adapter-local configuration, never sent on the wire.
    delete merged['api'];
    return merged;
  }

  private cacheHints(req: PromptRequest): Record<string, unknown> {
    if (!req.cacheHints) return {};
    // A stable key derived from the model + system prompt lets the backend
    // reuse the prefix cache across turns of the same session.
    const seed = `${this.id}:${req.model}:${req.system.join('\u0000')}`;
    return { prompt_cache_key: hashKey(seed) };
  }

  buildChatBody(req: PromptRequest): Record<string, unknown> {
    const model = lookup(this.id, req.model);
    const body: Record<string, unknown> = {
      model: req.model,
      messages: buildChatMessages(
        liftToolImages(req.messages, model?.capabilities.vision === true),
        acceptsThoughts(`${this.id}/${req.model}`) ? `${this.id}/${req.model}` : undefined,
      ),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (req.system.length > 0) {
      body['messages'] = [
        { role: 'system', content: req.system.join('\n\n') },
        ...(body['messages'] as ChatMessage[]),
      ];
    }

    if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
    else if (model?.maxOutput) body['max_tokens'] = model.maxOutput;

    if (req.effort) {
      Object.assign(body, mapEffort(this.id, req.effort));
    }

    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((tool: ToolSchema) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body['tool_choice'] = 'auto';
    }

    Object.assign(body, this.cacheHints(req), this.extraBody(req));
    return body;
  }

  buildResponsesBody(req: PromptRequest): Record<string, unknown> {
    const model = lookup(this.id, req.model);
    const { instructions, input } = buildResponsesInput(liftToolImages(req.messages, model?.capabilities.vision === true));
    const allInstructions = [...req.system, ...instructions];

    const body: Record<string, unknown> = {
      model: req.model,
      input,
      stream: true,
    };

    if (allInstructions.length > 0) body['instructions'] = allInstructions.join('\n\n');
    if (req.maxTokens !== undefined) body['max_output_tokens'] = req.maxTokens;
    else if (model?.maxOutput) body['max_output_tokens'] = model.maxOutput;

    if (req.effort) {
      const mapped = mapEffort(this.id, req.effort);
      const effort = mapped['reasoning_effort'];
      if (typeof effort === 'string') body['reasoning'] = { effort };
    }

    if (req.tools.length > 0) {
      body['tools'] = req.tools.map((tool: ToolSchema) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    }

    Object.assign(body, this.cacheHints(req), this.extraBody(req));
    return body;
  }

  /* -------------------------------------------------- listModels */

  async listModels(): Promise<ModelInfo[]> {
    const signal = new AbortController().signal;
    const headers = await this.headers();
    const response = await this.ctx.http.get(`${this.baseUrl}/models`, { headers, signal });
    if (!response.ok) {
      throw httpError(response.status, await safeText(response));
    }

    const payload = (await response.json()) as { data?: Array<{ id?: string }> };
    const out: ModelInfo[] = [];
    for (const entry of payload.data ?? []) {
      const id = entry.id;
      if (typeof id !== 'string' || id.length === 0) continue;
      const known = lookup(this.id, id);
      out.push({
        id,
        provider: this.id,
        context: known?.context ?? 128_000,
        maxOutput: known?.maxOutput ?? 16_384,
        inputCost: known?.inputCost ?? 0,
        outputCost: known?.outputCost ?? 0,
        capabilities: known?.capabilities ?? {
          tools: true,
          vision: false,
          reasoning: false,
          attachments: false,
        },
      });
    }
    return out;
  }

  /* -------------------------------------------------- streaming */

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    let headers: Record<string, string>;
    try {
      headers = await this.headers();
    } catch (err) {
      yield { type: 'error', error: (err as Error).message, finishReason: 'error' };
      return;
    }

    const mode = this.apiMode;
    const url = mode === 'responses' ? `${this.baseUrl}/responses` : `${this.baseUrl}/chat/completions`;
    const body = mode === 'responses' ? this.buildResponsesBody(req) : this.buildChatBody(req);

    let chunks: AsyncIterable<Uint8Array>;
    try {
      chunks = this.ctx.http.postStream(url, { headers, body, signal: req.signal });
    } catch (err) {
      yield { type: 'error', error: (err as Error).message, finishReason: 'error' };
      return;
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let sawTerminal = false;
    let started = false;
    const state: ChatStreamState = { calls: new Map(), finishReason: undefined };

    try {
      for await (const chunk of chunks) {
        buffer += decoder.decode(chunk, { stream: true });
        const { events, rest } = drainEvents(buffer);
        buffer = rest;

        for (const block of events) {
          const data = eventData(block);
          if (data === null) continue;
          if (data === '[DONE]') {
            sawTerminal = true;
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue; // tolerate keep-alives / malformed frames
          }
          if (!isRecord(parsed)) continue;

          const deltas =
            mode === 'responses'
              ? this.translateResponsesEvent(parsed as ResponsesEvent)
              : this.translateChatChunk(state, parsed as ChatChunk);

          for (const delta of deltas) {
            if (delta.type === 'done' || delta.type === 'error') sawTerminal = true;
            started = true;
            yield delta;
            // An error delta is terminal: stop consuming the stream.
            if (delta.type === 'error') return;
          }
        }
      }
    } catch (err) {
      if (req.signal.aborted) {
        yield { type: 'error', error: 'aborted', finishReason: 'error' };
        return;
      }
      if (mode === 'chat' && !started && refusesThoughts(`${this.id}/${req.model}`, err)) {
        yield* this.stream(req);
        return;
      }
      if (err instanceof ArgoError) {
        yield { type: 'error', error: err.message, finishReason: 'error' };
        return;
      }
      yield {
        type: 'error',
        error: `${this.id}: ${(err as Error)?.message ?? 'stream failed'}`,
        finishReason: 'error',
      };
      return;
    }

    if (mode === 'chat') {
      // Chat completions report `finish_reason` before the trailing usage
      // frame, so the terminal `done` is deferred until the stream closes.
      if (state.finishReason !== undefined || sawTerminal) {
        yield {
          type: 'done',
          finishReason: state.finishReason ?? (state.calls.size > 0 ? 'tool_calls' : 'stop'),
        };
        return;
      }
      yield {
        type: 'error',
        error: `${this.id}: stream ended without a terminal event`,
        finishReason: 'error',
      };
      return;
    }

    if (!sawTerminal) {
      // The stream ended without a terminal frame: surface it as a cut so the
      // fallback layer can retry rather than silently truncating the answer.
      yield {
        type: 'error',
        error: `${this.id}: stream ended without a terminal event`,
        finishReason: 'error',
      };
    }
  }

  /* -------------------------------------------------- chat translation */

  private translateChatChunk(state: ChatStreamState, chunk: ChatChunk): StreamDelta[] {
    const out: StreamDelta[] = [];

    if (chunk.error) {
      out.push({ type: 'error', error: chunk.error.message ?? 'openai stream error', finishReason: 'error' });
      return out;
    }

    const choice = chunk.choices?.[0];
    if (choice) {
      const delta = choice.delta ?? choice.message ?? {};

      const { thoughts, text } = readDelta(delta);
      if (thoughts) out.push({ type: 'reasoning', ...thoughts });
      if (text) out.push({ type: 'text', text });

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === 'number' ? tc.index : 0;
          // The id only appears on the first fragment of a call; later
          // fragments are keyed by `index` alone, so remember the mapping.
          let callId = state.calls.get(index);
          if (tc.id) {
            callId = tc.id;
            state.calls.set(index, tc.id);
          }
          if (callId === undefined) {
            callId = `call_${index}`;
            state.calls.set(index, callId);
          }
          if (tc.function?.name) {
            out.push({ type: 'tool_call_start', callId, name: tc.function.name });
          }
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
            out.push({ type: 'tool_call_delta', callId, inputDelta: tc.function.arguments });
          }
        }
      }

      if (choice.finish_reason) {
        state.finishReason = normalizeFinish(choice.finish_reason);
      }
    }

    if (chunk.usage) {
      out.push({ type: 'usage', usage: mapChatUsage(chunk.usage) });
    }

    return out;
  }

  /* -------------------------------------------------- responses translation */

  private translateResponsesEvent(event: ResponsesEvent): StreamDelta[] {
    const out: StreamDelta[] = [];
    const type = event.type ?? '';

    switch (type) {
      case 'response.output_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          out.push({ type: 'text', text: event.delta });
        }
        break;

      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          out.push({ type: 'reasoning', text: event.delta });
        }
        break;

      case 'response.output_item.added': {
        const item = (event as unknown as { item?: { type?: string; name?: string; call_id?: string; id?: string } }).item;
        if (item?.type === 'function_call') {
          const callId = item.call_id ?? item.id ?? `call_${event.output_index ?? 0}`;
          out.push({ type: 'tool_call_start', callId, name: item.name ?? '' });
        }
        break;
      }

      case 'response.function_call_arguments.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          out.push({
            type: 'tool_call_delta',
            callId: event.call_id ?? event.item_id ?? `call_${event.output_index ?? 0}`,
            inputDelta: event.delta,
          });
        }
        break;

      case 'response.function_call_arguments.done':
        out.push({
          type: 'tool_call_end',
          callId: event.call_id ?? event.item_id ?? `call_${event.output_index ?? 0}`,
          name: event.name,
        });
        break;

      case 'response.completed': {
        const usage = event.response?.usage;
        if (usage) out.push({ type: 'usage', usage: mapResponsesUsage(usage) });
        out.push({ type: 'done', finishReason: 'stop' });
        break;
      }

      case 'response.incomplete':
        out.push({ type: 'done', finishReason: 'length' });
        break;

      case 'response.failed':
      case 'error':
        out.push({
          type: 'error',
          error:
            event.error?.message ??
            event.response?.error?.message ??
            event.message ??
            'openai responses error',
          finishReason: 'error',
        });
        break;

      default:
        break;
    }

    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

/** Deterministic 32-bit FNV-1a hash, hex-encoded — stable cache keys. */
function hashKey(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return '';
  }
}

function httpError(status: number, detail: string): ArgoError {
  const code = status === 401 || status === 403 ? Codes.ProviderAuth : Codes.ProviderHttp;
  const trimmed = detail.trim();
  return new ArgoError(code, `openai: HTTP ${status}${trimmed ? `: ${trimmed}` : ''}`);
}

/* ------------------------------------------------------------------ */
/* Factory                                                             */
/* ------------------------------------------------------------------ */

/**
 * The OpenAI-compatible adapter under another provider id. Other adapters (Argo)
 * wrap it with their own transport and sign-in; the wire format stays here.
 */
export function openAICompatible(cfg: ProviderConfig, ctx: ProviderCtx, id: string): Provider {
  return new OpenAIProvider(cfg, ctx, id);
}

export const factory: ProviderFactory = {
  type: 'openai',
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider {
    return new OpenAIProvider(cfg, ctx);
  },
};

export default factory;
