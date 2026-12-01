/**
 * tui-stream — folds provider StreamDelta / message.part bus events into
 * render-ready Message objects for the timeline.
 *
 * The runloop feeds every streaming event into a StreamAccumulator; the
 * timeline polls `current()` each frame and renders the in-flight assistant
 * message. Interleaved text / reasoning / tool_call deltas are folded into
 * ordered parts:
 *
 *   - consecutive text deltas append to the trailing text part (or open one),
 *   - consecutive reasoning deltas append to the trailing reasoning part,
 *   - tool_call_start opens a tool_call part keyed by callId,
 *   - tool_call_delta appends raw JSON input fragments to that part,
 *   - tool_call_end parses the accumulated JSON into the part's `input`
 *     (falling back to `{}` on malformed JSON — never throws mid-stream),
 *   - `usage` updates the message's usage/cost fields,
 *   - `done` finalizes the message; `error` records the error text as a
 *     trailing text part and finalizes.
 *
 * `{part, delta}` events (message.part bus shape) are handled symmetrically:
 * a `delta` string appends to an existing matching part, otherwise the part is
 * upserted by identity (tool_call by id, tool_result by callId, text/reasoning
 * appended in order).
 */

import type { StreamDelta } from '../providers/interface.ts';
import type {
  Message,
  Part,
  ReasoningPart,
  Role,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  Usage,
} from '../core/types.ts';
import { newId } from '../lib/id.ts';

/** A bus `message.part` event: a complete part, optionally with a text delta. */
export interface PartEvent {
  part: Part;
  delta?: string;
}

export type StreamEvent = StreamDelta | PartEvent;

function isPartEvent(e: StreamEvent): e is PartEvent {
  return (e as PartEvent).part !== undefined;
}

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
};

/** Trailing part of the given type, if any. */
function lastPart<T extends Part>(parts: Part[], type: T['type']): T | undefined {
  const last = parts[parts.length - 1];
  return last !== undefined && last.type === type ? (last as T) : undefined;
}

function safeJsonParse(s: string): Record<string, unknown> | undefined {
  if (s.trim() === '') return {};
  try {
    const v = JSON.parse(s) as unknown;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export class StreamAccumulator {
  private msg: Message | null = null;
  private calls = new Map<string, { index: number; input: string }>();

  /** Start (or restart) accumulation for a new assistant message. */
  begin(sessionId: string, opts?: { id?: string; model?: string; agent?: string }): void {
    this.msg = {
      id: opts?.id ?? newId('msg'),
      sessionId,
      role: 'assistant' satisfies Role,
      parts: [],
      createdAt: Date.now(),
      model: opts?.model,
      agent: opts?.agent,
    };
    this.calls.clear();
  }

  /** Fold one streaming event into the current message. */
  push(event: StreamEvent): void {
    if (isPartEvent(event)) {
      this.pushPart(event.part, event.delta);
      return;
    }
    const d = event;
    const msg = this.msg;
    if (msg === null) return;

    switch (d.type) {
      case 'text': {
        if (d.text === undefined || d.text === '') return;
        const tail = lastPart<TextPart>(msg.parts, 'text');
        if (tail) tail.text += d.text;
        else msg.parts.push({ type: 'text', text: d.text });
        return;
      }
      case 'reasoning': {
        if (d.text === undefined || d.text === '') return;
        const tail = lastPart<ReasoningPart>(msg.parts, 'reasoning');
        if (tail) tail.text += d.text;
        else msg.parts.push({ type: 'reasoning', text: d.text });
        return;
      }
      case 'tool_call_start': {
        if (d.callId === undefined) return;
        const part: ToolCallPart = {
          type: 'tool_call',
          id: d.callId,
          name: d.name ?? '',
          input: {},
        };
        this.calls.set(d.callId, { index: msg.parts.length, input: '' });
        msg.parts.push(part);
        return;
      }
      case 'tool_call_delta': {
        if (d.callId === undefined || d.inputDelta === undefined) return;
        const call = this.calls.get(d.callId);
        if (call === undefined) return;
        call.input += d.inputDelta;
        return;
      }
      case 'tool_call_end': {
        if (d.callId === undefined) return;
        const call = this.calls.get(d.callId);
        if (call === undefined) return;
        const part = msg.parts[call.index];
        if (part !== undefined && part.type === 'tool_call') {
          const parsed = safeJsonParse(call.input);
          if (parsed !== undefined) part.input = parsed;
        }
        this.calls.delete(d.callId);
        return;
      }
      case 'usage': {
        if (d.usage) {
          msg.usage = d.usage;
          if (d.finishReason !== undefined) this.finish = d.finishReason;
        }
        return;
      }
      case 'error': {
        const text = d.error ?? 'unknown error';
        msg.parts.push({ type: 'text', text });
        this.finish = 'error';
        return;
      }
      case 'done':
        this.finish = d.finishReason ?? 'stop';
        return;
    }
  }

  /** Upsert a complete part (message.part bus shape), optionally appending a delta. */
  private pushPart(part: Part, delta?: string): void {
    const msg = this.msg;
    if (msg === null) return;

    if (delta !== undefined && delta !== '') {
      if (part.type === 'text') {
        const tail = lastPart<TextPart>(msg.parts, 'text');
        if (tail) {
          tail.text += delta;
          return;
        }
        msg.parts.push({ type: 'text', text: delta });
        return;
      }
      if (part.type === 'reasoning') {
        const tail = lastPart<ReasoningPart>(msg.parts, 'reasoning');
        if (tail) {
          tail.text += delta;
          return;
        }
        msg.parts.push({ type: 'reasoning', text: delta });
        return;
      }
    }

    if (part.type === 'tool_call') {
      const existing = msg.parts.find(
        (p) => p.type === 'tool_call' && p.id === part.id,
      );
      if (existing) {
        Object.assign(existing, part);
        return;
      }
    } else if (part.type === 'tool_result') {
      const existing = msg.parts.find(
        (p) => p.type === 'tool_result' && p.callId === part.callId,
      );
      if (existing) {
        Object.assign(existing, part);
        return;
      }
    }
    msg.parts.push(part);
  }

  /** The in-flight message, or null before the first `begin()`. */
  current(): Message | null {
    return this.msg;
  }

  /** Detach the current message (timeline takes ownership) and reset state. */
  take(): Message | null {
    const m = this.msg;
    this.msg = null;
    this.calls.clear();
    this.finish = undefined;
    return m;
  }

  private finish: StreamDelta['finishReason'] | undefined;

  /** Finish reason observed so far, if any. */
  get finishReason(): StreamDelta['finishReason'] | undefined {
    return this.finish;
  }
}
