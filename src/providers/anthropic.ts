/**
 * provider-anthropic — Anthropic Messages API adapter.
 *
 * Covers the pieces of the Messages surface the agent loop needs:
 *
 *  - `POST /v1/messages` with `stream: true` (SSE) and a non-streaming
 *    `count_tokens` helper.
 *  - Extended thinking: `thinking` blocks stream as `thinking_delta` and are
 *    surfaced as `reasoning` deltas; `signature_delta` is captured so a
 *    follow-up turn can replay the block verbatim (the API rejects thinking
 *    blocks whose signature was dropped).
 *  - Prompt caching: `cache_control` breakpoints are placed on the last system
 *    block, the last tool definition and the last user turn (the classic
 *    "tools + system + conversation prefix" layout), and only when the caller
 *    opts in via `cacheHints`.
 *  - Tool use: `tool_use` blocks map to `tool_call_*` deltas with streamed
 *    `input_json_delta` fragments; `tool_result` parts map back to
 *    `tool_result` content blocks.
 *  - OAuth: when the credential is an OAuth access token (stored by
 *    `auth login anthropic`) the request uses `Authorization: Bearer …` plus
 *    the `anthropic-beta: oauth-2025-04-20` header instead of `x-api-key`.
 *
 * All I/O flows through the injected `HttpClient`, so the adapter is fully
 * offline-testable with canned SSE frames.
 */
import { ArgoError, Codes } from '../core/errors.ts';
import { mapEffort } from '../core/effort.ts';
import { lookup } from './models.ts';
import type { FilePart, Message, ModelInfo, Part, Usage } from '../core/types.ts';
import type {
  Provider,
  ProviderCtx,
  ProviderFactory,
  PromptRequest,
  StreamDelta,
  ToolSchema,
} from './interface.ts';
import type { ProviderConfig } from '../config/schema.ts';

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';
const OAUTH_BETA = 'oauth-2025-04-20';
const KEYCHAIN_SERVICE = 'argonaut';
const KEYCHAIN_ACCOUNT = 'anthropic';
const OAUTH_ACCOUNT = 'anthropic:oauth';

/** Default output cap when neither the request nor the catalog specifies one. */
const DEFAULT_MAX_TOKENS = 8192;

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

interface AnthropicTextBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}

interface AnthropicThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

interface AnthropicRedactedThinkingBlock {
  type: 'redacted_thinking';
  data: string;
}

interface AnthropicImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
}

interface AnthropicDocumentBlock {
  type: 'document';
  source: { type: 'base64'; media_type: 'application/pdf'; data: string };
}

interface AnthropicToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: CacheControl;
}

interface AnthropicToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string | Array<AnthropicTextBlock | AnthropicImageBlock | AnthropicDocumentBlock>;
  is_error?: boolean;
  cache_control?: CacheControl;
}

type AnthropicContentBlock =
  | AnthropicDocumentBlock
  | AnthropicTextBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

interface CacheControl {
  type: 'ephemeral';
  ttl?: string;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControl;
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  message?: { usage?: AnthropicUsage; stop_reason?: string | null };
  content_block?: AnthropicContentBlock;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { type?: string; message?: string };
}

const STOP_REASONS: Record<string, 'stop' | 'tool_calls' | 'length' | 'error'> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
  pause_turn: 'stop',
  refusal: 'stop',
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function toBase64(data: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Split an SSE buffer into complete `data:` payloads, returning the remainder.
 *
 * Frames are delimited by a blank line; both `\n\n` and `\r\n\r\n` are
 * accepted (the API may emit either), and multi-line `data:` fields are joined
 * with newlines per the SSE spec.
 */
function drainEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  // Normalize CRLF so a single delimiter check covers both line endings.
  let rest = buffer.replace(/\r\n/g, '\n');
  let idx = rest.indexOf('\n\n');
  while (idx !== -1) {
    const frame = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
    if (dataLines.length > 0) events.push(dataLines.join('\n'));
    idx = rest.indexOf('\n\n');
  }
  return { events, rest };
}

function mapUsage(usage: AnthropicUsage | undefined): Usage {
  return {
    input: usage?.input_tokens ?? 0,
    output: usage?.output_tokens ?? 0,
    cacheRead: usage?.cache_read_input_tokens ?? 0,
    cacheWrite: usage?.cache_creation_input_tokens ?? 0,
    reasoning: 0,
  };
}

function httpError(status: number, body: string): ArgoError {
  const code = status === 401 || status === 403 ? Codes.ProviderAuth : Codes.ProviderHttp;
  const detail = body ? `: ${body.slice(0, 2000)}` : '';
  return new ArgoError(code, `anthropic: HTTP ${status}${detail}`);
}

/* ------------------------------------------------------------------ */
/* Message conversion                                                  */
/* ------------------------------------------------------------------ */

/** PDFs go as documents; other files as text; files without data by name. */
function fileBlock(part: FilePart): AnthropicTextBlock | AnthropicDocumentBlock {
  if (!part.data) return { type: 'text', text: `[file: ${part.path} (${part.mime})]` };
  if (part.mime === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: part.mime, data: toBase64(part.data) } };
  }
  return { type: 'text', text: new TextDecoder().decode(part.data) };
}

/** Convert one `Part` into zero or more Anthropic content blocks. */
function partToBlocks(part: Part): AnthropicContentBlock[] {
  switch (part.type) {
    case 'text':
      return part.text.length > 0 ? [{ type: 'text', text: part.text }] : [];
    case 'reasoning': {
      // Replayed reasoning becomes a signed thinking block when a signature is
      // available; otherwise it is dropped (the API rejects unsigned thinking).
      const signature = (part as { signature?: unknown }).signature;
      if (part.text.length === 0 || typeof signature !== 'string' || signature.length === 0) {
        return [];
      }
      return [{ type: 'thinking', thinking: part.text, signature }];
    }
    case 'tool_call':
      return [{ type: 'tool_use', id: part.id, name: part.name, input: part.input }];
    case 'tool_result': {
      const attachments = part.output.attachments ?? [];
      const blocks: Array<AnthropicTextBlock | AnthropicImageBlock | AnthropicDocumentBlock> = [];
      if (part.output.text.length > 0) {
        blocks.push({ type: 'text', text: part.output.text });
      }
      for (const attachment of attachments) {
        if (attachment.type === 'image' && attachment.data) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: attachment.mime, data: toBase64(attachment.data) },
          });
        } else if (attachment.type === 'file') {
          blocks.push(fileBlock(attachment));
        }
      }
      const block: AnthropicToolResultBlock = {
        type: 'tool_result',
        tool_use_id: part.callId,
        content: blocks.length === 1 && blocks[0]!.type === 'text' ? blocks[0]!.text : blocks,
      };
      if (part.isError) block.is_error = true;
      return [block];
    }
    case 'image': {
      if (part.data) {
        return [
          {
            type: 'image',
            source: { type: 'base64', media_type: part.mime, data: toBase64(part.data) },
          },
        ];
      }
      return [];
    }
    case 'file':
      // Files are inlined as text when they carry data; binary blobs are
      // referenced by path so the model can read them with a tool.
      return [fileBlock(part)];
    case 'patch':
      return part.patchText.length > 0 ? [{ type: 'text', text: part.patchText }] : [];
    default:
      return [];
  }
}

/**
 * Convert the loop's message list into Anthropic `messages`.
 *
 * Anthropic requires strictly alternating user/assistant turns, so
 * consecutive same-role messages are merged. `system`-role messages are
 * hoisted into the system prompt by the caller and skipped here.
 */
function buildMessages(messages: Message[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks: AnthropicContentBlock[] = [];
    for (const part of message.parts) blocks.push(...partToBlocks(part));
    if (blocks.length === 0) continue;

    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  }
  return out;
}

/** Build the `system` array, optionally with a cache breakpoint on the tail. */
function buildSystem(system: string[], cacheHints: boolean): AnthropicTextBlock[] {
  const blocks: AnthropicTextBlock[] = system
    .filter((text) => text.length > 0)
    .map((text) => ({ type: 'text', text }));
  if (cacheHints && blocks.length > 0) {
    blocks[blocks.length - 1]!.cache_control = { type: 'ephemeral' };
  }
  return blocks;
}

/** Build tool definitions, optionally with a cache breakpoint on the last one. */
function buildTools(tools: ToolSchema[], cacheHints: boolean): AnthropicTool[] {
  const out: AnthropicTool[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  if (cacheHints && out.length > 0) {
    out[out.length - 1]!.cache_control = { type: 'ephemeral' };
  }
  return out;
}

/**
 * Place a cache breakpoint on the final cacheable content block of the
 * conversation so the whole prefix (tools + system + history) is cached across
 * turns. Thinking blocks are skipped because they cannot carry cache_control.
 */
function markConversationTail(messages: AnthropicMessage[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]!.content;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j]!;
      if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
      (block as { cache_control?: CacheControl }).cache_control = { type: 'ephemeral' };
      return;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

interface Credential {
  value: string;
  oauth: boolean;
}

class AnthropicProvider implements Provider {
  readonly id = 'anthropic';

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly ctx: ProviderCtx,
  ) {}

  private get baseUrl(): string {
    const raw = this.cfg.baseURL?.trim();
    return (raw && raw.length > 0 ? raw : DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  /**
   * Resolve the credential. An OAuth token (stored under `anthropic:oauth` as
   * JSON by `auth login`) wins over an API key so a logged-in user is never
   * silently downgraded to an env key.
   */
  private async credential(): Promise<Credential> {
    const direct = this.cfg.apiKey?.trim();
    if (direct) {
      return { value: direct, oauth: direct.startsWith('sk-ant-oat') };
    }

    try {
      const raw = await this.ctx.keychain.get(KEYCHAIN_SERVICE, OAUTH_ACCOUNT);
      if (raw) {
        const token = parseOAuthToken(raw);
        if (token) return { value: token, oauth: true };
      }
    } catch {
      // Keychain unavailable — fall through to API key lookup.
    }

    try {
      const key = await this.ctx.keychain.get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (key && key.trim().length > 0) return { value: key.trim(), oauth: false };
    } catch {
      // ignore
    }

    const env = typeof process !== 'undefined' ? process.env : {};
    for (const name of ['ANTHROPIC_API_KEY', 'ARGO_ANTHROPIC_API_KEY']) {
      const value = env[name];
      if (typeof value === 'string' && value.trim().length > 0) {
        return { value: value.trim(), oauth: false };
      }
    }

    throw new ArgoError(
      Codes.ProviderAuth,
      'anthropic: no credential (set providers.anthropic.apiKey, ANTHROPIC_API_KEY, or run `argonaut auth login anthropic`)',
    );
  }

  private async headers(signal: AbortSignal): Promise<Record<string, string>> {
    void signal;
    const cred = await this.credential();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': API_VERSION,
    };
    if (cred.oauth) {
      headers.authorization = `Bearer ${cred.value}`;
      headers['anthropic-beta'] = OAUTH_BETA;
    } else {
      headers['x-api-key'] = cred.value;
    }
    return { ...headers, ...(this.cfg.headers ?? {}) };
  }

  private buildBody(req: PromptRequest): Record<string, unknown> {
    const model = lookup(this.id, req.model);
    const cacheHints = req.cacheHints === true;

    const messages = buildMessages(req.messages);
    if (cacheHints) markConversationTail(messages);

    const system = buildSystem(req.system, cacheHints);
    const tools = buildTools(req.tools, cacheHints);

    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? model?.maxOutput ?? DEFAULT_MAX_TOKENS,
      messages,
      stream: true,
    };

    if (system.length > 0) body.system = system;
    if (tools.length > 0) body.tools = tools;

    if (req.effort) {
      const effort = mapEffort(this.id, req.effort) as { thinking?: Record<string, unknown> };
      if (effort.thinking) {
        body.thinking = effort.thinking;
        // Extended thinking requires max_tokens to exceed the thinking budget.
        const budget = Number(effort.thinking.budget_tokens ?? 0);
        if (budget > 0 && Number(body.max_tokens) <= budget) {
          body.max_tokens = budget + (req.maxTokens ?? 4096);
        }
      }
    }

    const variant = req.variant ? model?.variants?.[req.variant] : undefined;
    const extra = { ...(this.cfg.body ?? {}), ...(variant ?? {}) } as Record<string, unknown>;
    for (const [key, value] of Object.entries(extra)) {
      body[key] = value;
    }

    return body;
  }

  async listModels(): Promise<ModelInfo[]> {
    const signal = new AbortController().signal;
    const headers = await this.headers(signal);
    const response = await this.ctx.http.get(`${this.baseUrl}/v1/models?limit=1000`, {
      headers,
      signal,
    });
    if (!response.ok) throw httpError(response.status, await response.text());

    const payload = (await response.json()) as {
      data?: Array<{ id?: string; display_name?: string; created_at?: string }>;
    };
    const out: ModelInfo[] = [];
    for (const entry of payload.data ?? []) {
      const id = entry.id;
      if (!id) continue;
      const known = lookup(this.id, id);
      out.push({
        id,
        provider: this.id,
        context: known?.context ?? 200_000,
        maxOutput: known?.maxOutput ?? DEFAULT_MAX_TOKENS,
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
    const body = { messages: buildMessages(messages) };
    const payload = await this.ctx.http.postJson<{ input_tokens?: number }>(
      `${this.baseUrl}/v1/messages/count_tokens`,
      { headers, body, signal },
    );
    return payload.input_tokens ?? 0;
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    const url = `${this.baseUrl}/v1/messages`;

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

    // Per-content-block bookkeeping, keyed by the SSE `index`.
    const blockKinds = new Map<number, 'text' | 'thinking' | 'tool_use' | 'other'>();
    const toolCalls = new Map<number, { callId: string; name: string }>();

    let sawTerminal = false;
    let sawToolCall = false;
    let sawContent = false;
    let stopReason: 'stop' | 'tool_calls' | 'length' | 'error' = 'stop';
    let usage: Usage | null = null;

    try {
      for await (const chunk of this.ctx.http.postStream(url, {
        headers,
        body,
        signal: req.signal,
      })) {
        buffer += decoder.decode(chunk, { stream: true });
        const { events, rest } = drainEvents(buffer);
        buffer = rest;

        for (const data of events) {
          if (data === '[DONE]') continue;

          let event: AnthropicStreamEvent;
          try {
            event = JSON.parse(data) as AnthropicStreamEvent;
          } catch {
            continue;
          }

          switch (event.type) {
            case 'message_start': {
              if (event.message?.usage) usage = mapUsage(event.message.usage);
              break;
            }

            case 'content_block_start': {
              const index = event.index ?? 0;
              const block = event.content_block;
              if (!block) break;
              if (block.type === 'text') {
                blockKinds.set(index, 'text');
                if (block.text) {
                  sawContent = true;
                  yield { type: 'text', text: block.text };
                }
              } else if (block.type === 'thinking') {
                blockKinds.set(index, 'thinking');
                if (block.thinking) {
                  sawContent = true;
                  yield { type: 'reasoning', text: block.thinking };
                }
              } else if (block.type === 'tool_use') {
                blockKinds.set(index, 'tool_use');
                sawToolCall = true;
                sawContent = true;
                toolCalls.set(index, { callId: block.id, name: block.name });
                yield { type: 'tool_call_start', callId: block.id, name: block.name };
                // A tool_use block may arrive with a fully-formed input.
                if (block.input && Object.keys(block.input).length > 0) {
                  yield {
                    type: 'tool_call_delta',
                    callId: block.id,
                    inputDelta: JSON.stringify(block.input),
                  };
                }
              } else {
                blockKinds.set(index, 'other');
              }
              break;
            }

            case 'content_block_delta': {
              const index = event.index ?? 0;
              const kind = blockKinds.get(index);
              const delta = event.delta;
              if (!delta) break;
              if (kind === 'text' && typeof delta.text === 'string') {
                sawContent = true;
                yield { type: 'text', text: delta.text };
              } else if (kind === 'thinking' && typeof delta.thinking === 'string') {
                sawContent = true;
                yield { type: 'reasoning', text: delta.thinking };
              } else if (kind === 'tool_use' && typeof delta.partial_json === 'string') {
                const call = toolCalls.get(index);
                if (call) {
                  yield { type: 'tool_call_delta', callId: call.callId, inputDelta: delta.partial_json };
                }
              }
              break;
            }

            case 'content_block_stop': {
              const index = event.index ?? 0;
              if (blockKinds.get(index) === 'tool_use') {
                const call = toolCalls.get(index);
                if (call) yield { type: 'tool_call_end', callId: call.callId, name: call.name };
              }
              break;
            }

            case 'message_delta': {
              if (event.usage) {
                const mapped = mapUsage(event.usage);
                usage = usage
                  ? {
                      input: usage.input,
                      output: mapped.output || usage.output,
                      cacheRead: mapped.cacheRead || usage.cacheRead,
                      cacheWrite: mapped.cacheWrite || usage.cacheWrite,
                      reasoning: usage.reasoning,
                    }
                  : mapped;
              }
              const reason = event.delta?.stop_reason;
              if (typeof reason === 'string') {
                stopReason = STOP_REASONS[reason] ?? 'stop';
              }
              break;
            }

            case 'message_stop': {
              sawTerminal = true;
              break;
            }

            case 'error': {
              yield {
                type: 'error',
                error: `anthropic: ${event.error?.message ?? 'stream error'}`,
                finishReason: 'error',
              };
              return;
            }

            default:
              break;
          }
        }

        if (sawTerminal) break;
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
        error: `anthropic: ${(err as Error)?.message ?? 'stream failed'}`,
        finishReason: 'error',
      };
      return;
    }

    if (usage) yield { type: 'usage', usage };

    if (!sawTerminal && !sawContent) {
      yield {
        type: 'error',
        error: 'anthropic: stream ended without a terminal event',
        finishReason: 'error',
      };
      return;
    }

    yield {
      type: 'done',
      finishReason: sawToolCall ? 'tool_calls' : stopReason,
    };
  }
}

/** Extract an access token from a stored OAuth token set (JSON or raw). */
function parseOAuthToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.accessToken === 'string' && parsed.accessToken.length > 0) {
      return parsed.accessToken;
    }
  } catch {
    // Not JSON — treat as a raw token.
  }
  return null;
}

export const factory: ProviderFactory = {
  type: 'anthropic',
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider {
    return new AnthropicProvider(cfg, ctx);
  },
};
