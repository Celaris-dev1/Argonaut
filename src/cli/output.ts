import type { EventBus, EventName } from '../core/event-bus';
import type { Part, Usage } from '../core/types';
import type { PermissionRequest } from '../permissions/engine';

/**
 * A single line of `--output-format stream-json` output.
 * One JSON object per line (NDJSON), never pretty-printed.
 */
export interface StreamJsonEvent {
  type:
    | 'system'
    | 'assistant'
    | 'user'
    | 'tool_use'
    | 'tool_result'
    | 'stream_event'
    | 'api_retry'
    | 'permission_denied'
    | 'result';
  subtype?: string;
  [k: string]: unknown;
}

type OutputFormat = 'text' | 'json' | 'stream-json';

interface FinalResult {
  result: string;
  session_id: string;
  cost: number;
  usage: Usage;
  permission_denials: PermissionRequest[];
}

interface PendingMessage {
  role: string;
  parts: Part[];
}

const MAX_TOOL_LABEL = 200;

function shortJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? {});
  } catch {
    text = '{}';
  }
  if (typeof text !== 'string') text = String(text);
  return text.length > MAX_TOOL_LABEL ? `${text.slice(0, MAX_TOOL_LABEL)}…` : text;
}

/**
 * Work out the *incremental* text for a `message.part` event.
 *
 * Providers differ: some emit cumulative snapshots (`part.text` grows, `delta`
 * is the new suffix), others emit bare chunks (`part.text` is just the chunk).
 * We treat `part.text` as authoritative when it extends what we have already
 * seen, and fall back to `delta` otherwise. This keeps text output free of
 * duplicated fragments regardless of provider style.
 */
function advance(prev: string, full: string, delta?: string): { chunk: string; next: string } {
  if (full.length >= prev.length && full.startsWith(prev)) {
    return { chunk: full.slice(prev.length), next: full };
  }
  if (typeof delta === 'string' && delta.length > 0) {
    return { chunk: delta, next: prev + delta };
  }
  if (full.length > 0) {
    return { chunk: full, next: prev + full };
  }
  return { chunk: '', next: prev };
}

/**
 * Append a part to a message's part list, collapsing consecutive text /
 * reasoning snapshots so a cumulative stream does not produce duplicate parts.
 */
function mergePart(parts: Part[], part: Part): void {
  const last = parts[parts.length - 1];
  if (last && last.type === 'text' && part.type === 'text' && part.text.startsWith(last.text)) {
    parts[parts.length - 1] = part;
    return;
  }
  if (
    last &&
    last.type === 'reasoning' &&
    part.type === 'reasoning' &&
    part.text.startsWith(last.text)
  ) {
    parts[parts.length - 1] = part;
    return;
  }
  parts.push(part);
}

/**
 * Renders the event stream produced by the agent loop in one of the three
 * headless output formats.
 *
 * - `text`        : assistant text is streamed to stdout, tool activity goes to
 *                   stderr, and `final()` prints the result if it was not
 *                   already streamed.
 * - `json`        : nothing is written until `final()`, which prints a single
 *                   JSON object.
 * - `stream-json` : every lifecycle event is written to stdout as one JSON
 *                   object per line (NDJSON).
 */
export class OutputWriter {
  private readonly format: OutputFormat;
  private readonly includePartial: boolean;

  private unsubs: Array<() => void> = [];
  private sessionId: string | null = null;
  private finished = false;

  /** Text streamed for the *current* assistant message (used to de-dupe final()). */
  private lastAssistantText = '';
  private assistantTurns = 0;
  private readonly toolNames = new Map<string, string>();
  private readonly pendingMessages = new Map<string, PendingMessage>();
  private readonly permissionRequests = new Map<string, PermissionRequest>();
  private readonly textByMessage = new Map<string, string>();
  private readonly reasoningByMessage = new Map<string, string>();

  constructor(format: OutputFormat, includePartial: boolean) {
    this.format = format;
    this.includePartial = includePartial;
  }

  attach(bus: EventBus, sessionId: string): void {
    this.detach();
    this.resetState();
    this.sessionId = sessionId;

    if (this.format === 'json') {
      // JSON mode is a single buffered document emitted by final().
      return;
    }

    if (this.format === 'stream-json') {
      this.emitJson({ type: 'system', subtype: 'init', session_id: sessionId });
    }

    const sub = <K extends EventName>(name: K, fn: (p: any) => void): void => {
      const off = bus.on(name, (payload: any) => {
        if (
          payload &&
          typeof payload === 'object' &&
          'sessionId' in payload &&
          payload.sessionId !== this.sessionId
        ) {
          return;
        }
        fn(payload);
      });
      this.unsubs.push(off);
    };

    sub('message.start', (p) => {
      this.pendingMessages.set(p.messageId, { role: p.role, parts: [] });
      this.textByMessage.delete(p.messageId);
      this.reasoningByMessage.delete(p.messageId);
      if (p.role === 'assistant') this.lastAssistantText = '';
    });

    sub('message.part', (p) => {
      const rec = this.pendingMessages.get(p.messageId);
      if (rec) mergePart(rec.parts, p.part);
      this.onPart(p.messageId, p.part, p.delta);
    });

    sub('message.end', (p) => {
      const rec = this.pendingMessages.get(p.messageId);
      this.pendingMessages.delete(p.messageId);
      this.textByMessage.delete(p.messageId);
      this.reasoningByMessage.delete(p.messageId);
      const role = rec?.role ?? 'assistant';
      const parts = rec?.parts ?? [];
      if (role === 'assistant') this.assistantTurns += 1;
      if (this.format === 'stream-json') {
        if (role === 'assistant') {
          this.emitJson({
            type: 'assistant',
            session_id: this.sessionId,
            message: { id: p.messageId, role, parts },
            usage: p.usage,
            cost_usd: p.costUsd,
          });
        } else if (role === 'user') {
          this.emitJson({
            type: 'user',
            session_id: this.sessionId,
            message: { id: p.messageId, role, parts },
          });
        }
      }
    });

    sub('tool.start', (p) => {
      this.toolNames.set(p.callId, p.name);
      if (this.format === 'text') {
        this.writeErr(`\n[tool] ${p.name} ${shortJson(p.input)}\n`);
      } else {
        this.emitJson({
          type: 'tool_use',
          session_id: this.sessionId,
          id: p.callId,
          name: p.name,
          input: p.input,
        });
      }
    });

    sub('tool.end', (p) => {
      const name = this.toolNames.get(p.callId) ?? 'tool';
      this.toolNames.delete(p.callId);
      if (this.format === 'text') {
        if (p.isError) {
          this.writeErr(`[tool error] ${name}: ${p.output?.text ?? ''}\n`);
        }
      } else {
        this.emitJson({
          type: 'tool_result',
          session_id: this.sessionId,
          tool_use_id: p.callId,
          name,
          content: p.output?.text ?? '',
          is_error: Boolean(p.isError),
          duration_ms: p.durationMs,
        });
      }
    });

    sub('permission.request', (p) => {
      this.permissionRequests.set(p.req.id, p.req);
    });

    sub('permission.reply', (p) => {
      const req = this.permissionRequests.get(p.requestId);
      this.permissionRequests.delete(p.requestId);
      if (p.reply !== 'reject') return;
      if (this.format === 'text') {
        this.writeErr(`[permission denied] ${req ? `${req.action}(${req.pattern})` : p.requestId}\n`);
        return;
      }
      this.emitJson({
        type: 'permission_denied',
        session_id: this.sessionId,
        request_id: p.requestId,
        action: req?.action,
        pattern: req?.pattern,
        detail: req?.detail,
        reply: p.reply,
      });
    });

    sub('loop.retry', (p) => {
      if (this.format === 'text') {
        this.writeErr(`[retry] attempt ${p.attempt}: ${p.error}\n`);
        return;
      }
      this.emitJson({
        type: 'api_retry',
        session_id: this.sessionId,
        attempt: p.attempt,
        error: p.error,
        delay_ms: p.nextDelayMs,
      });
    });
  }

  final(r: FinalResult): void {
    if (this.finished) return;
    this.finished = true;

    if (this.format === 'text') {
      this.finishText(r);
    } else if (this.format === 'json') {
      this.write(
        `${JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: r.result,
          session_id: r.session_id,
          cost: r.cost,
          usage: r.usage,
          permission_denials: r.permission_denials,
          is_error: false,
        })}\n`,
      );
    } else {
      this.emitJson({
        type: 'result',
        subtype: 'success',
        result: r.result,
        session_id: r.session_id,
        cost: r.cost,
        usage: r.usage,
        permission_denials: r.permission_denials,
        is_error: false,
        num_turns: this.assistantTurns,
      });
    }

    this.detach();
  }

  private finishText(r: FinalResult): void {
    const result = typeof r.result === 'string' ? r.result : '';
    // Compare against the *last* assistant message only: `result` is the final
    // assistant text, so earlier turns must not make it look un-streamed.
    const streamed = this.lastAssistantText;

    if (result.length > 0 && result.trim() !== streamed.trim()) {
      if (streamed.length > 0 && !streamed.endsWith('\n')) this.write('\n');
      this.write(result.endsWith('\n') ? result : `${result}\n`);
      return;
    }

    if (streamed.length > 0 && !streamed.endsWith('\n')) this.write('\n');
  }

  private onPart(messageId: string, part: Part, delta?: string): void {
    if (!part || typeof part !== 'object') return;
    const role = this.pendingMessages.get(messageId)?.role;

    if (part.type === 'text') {
      if (role !== undefined && role !== 'assistant') return;
      const full = typeof part.text === 'string' ? part.text : '';
      const prev = this.textByMessage.get(messageId) ?? '';
      const { chunk, next } = advance(prev, full, delta);
      this.textByMessage.set(messageId, next);
      if (chunk.length === 0) return;

      if (this.format === 'text') {
        this.lastAssistantText += chunk;
        this.write(chunk);
        return;
      }
      if (this.format === 'stream-json' && this.includePartial) {
        this.emitJson({
          type: 'stream_event',
          session_id: this.sessionId,
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: chunk },
          },
        });
      }
      return;
    }

    if (part.type === 'reasoning') {
      const full = typeof part.text === 'string' ? part.text : '';
      const prev = this.reasoningByMessage.get(messageId) ?? '';
      const { chunk, next } = advance(prev, full, delta);
      this.reasoningByMessage.set(messageId, next);
      if (this.format === 'stream-json' && this.includePartial && chunk.length > 0) {
        this.emitJson({
          type: 'stream_event',
          session_id: this.sessionId,
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: chunk },
          },
        });
      }
    }
  }

  private resetState(): void {
    this.finished = false;
    this.lastAssistantText = '';
    this.assistantTurns = 0;
    this.toolNames.clear();
    this.pendingMessages.clear();
    this.permissionRequests.clear();
    this.textByMessage.clear();
    this.reasoningByMessage.clear();
  }

  private emitJson(ev: StreamJsonEvent): void {
    this.write(`${JSON.stringify(ev)}\n`);
  }

  private detach(): void {
    for (const off of this.unsubs) {
      try {
        off();
      } catch {
        // listeners are best-effort; a throwing unsubscribe must not break output
      }
    }
    this.unsubs = [];
  }

  private write(s: string): void {
    process.stdout.write(s);
  }

  private writeErr(s: string): void {
    process.stderr.write(s);
  }
}
