/**
 * Typed, synchronous-fan-out event bus with an async-iterable tap for streaming
 * transports (SSE / stream-json).
 *
 * Design notes
 * ------------
 * - `emit` is synchronous: every listener for the event has been invoked by the
 *   time `emit` returns. Listeners are snapshotted before dispatch, so a listener
 *   may subscribe/unsubscribe (or emit re-entrantly) without disturbing the
 *   in-flight dispatch.
 * - A throwing listener never starves its siblings: all listeners run, then the
 *   first error (or an `AggregateError` when several failed) is re-thrown.
 * - `subscribe()` registers a buffered tap immediately, so events emitted between
 *   `subscribe()` and the first `next()` are not lost. The buffer is bounded; the
 *   oldest events are dropped if a consumer stalls forever.
 * - Every subscription is torn down when its iterator completes, is `return()`ed
 *   (e.g. `break` out of `for await`) or throws — no listener leaks. Once an
 *   iterator has terminated, further `next()` calls report `done` immediately.
 */

import type { Role, Part, Usage, ToolOutput } from './types';
import type { PermissionRequest, PermissionReply } from '../permissions/engine';

export interface EventMap {
  'session.start': { sessionId: string };
  'session.end': { sessionId: string; reason: string };
  'message.start': { sessionId: string; messageId: string; role: Role };
  'message.part': { sessionId: string; messageId: string; part: Part; delta?: string };
  'message.end': { sessionId: string; messageId: string; usage: Usage; costUsd: number };
  'tool.start': { sessionId: string; callId: string; name: string; input: Record<string, unknown> };
  'tool.end': { sessionId: string; callId: string; output: ToolOutput; isError: boolean; durationMs: number };
  /** Short live output of a running tool; replaces the previous one. */
  'tool.progress': { sessionId: string; callId: string; text: string };
  'permission.request': { sessionId: string; req: PermissionRequest };
  'permission.reply': { sessionId: string; requestId: string; reply: PermissionReply };
  'loop.retry': { sessionId: string; attempt: number; error: string; nextDelayMs: number };
  'loop.compact': { sessionId: string; phase: 'pre' | 'post'; keptTokens: number };
  'loop.budget': { sessionId: string; spent: number; limit?: number };
  /** Something the user should know that is not part of the conversation. */
  'loop.notice': { sessionId: string; text: string };
  'snapshot.created': { sessionId: string; snapshotId: string };
  /** A `question` tool question waiting for the user; answered with `answerQuestion(callId)`. */
  'question.request': { sessionId: string; callId: string; req: { header: string; text: string; options?: string[]; multi?: boolean } };
  /** The pending question was abandoned (turn interrupted); the UI should drop it. */
  'question.cancel': { sessionId: string; callId: string };
}

export type EventName = keyof EventMap;

/** Shape yielded by `subscribe()`. */
interface BusEvent {
  name: EventName;
  payload: any;
  ts: number;
}

type AnyListener = (payload: any) => void;

/** Upper bound on buffered events for a stalled subscriber before oldest are dropped. */
const MAX_BUFFERED_EVENTS = 10_000;

interface ListenerEntry {
  fn: AnyListener;
}

/**
 * Single-consumer buffered queue backing one `subscribe()` call.
 * Internal — not exported.
 */
class Subscriber {
  private queue: BusEvent[] = [];
  private waiters: Array<(result: IteratorResult<BusEvent>) => void> = [];
  private closed = false;

  push(event: BusEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
      return;
    }
    this.queue.push(event);
    if (this.queue.length > MAX_BUFFERED_EVENTS) this.queue.shift();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pending) waiter({ value: undefined as unknown as BusEvent, done: true });
  }

  iterator(onClose: () => void): AsyncIterator<BusEvent> {
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.close();
      onClose();
    };

    return {
      next: (): Promise<IteratorResult<BusEvent>> => {
        // A terminated iterator never yields again, even if events were still
        // buffered when it was closed.
        if (finished) {
          return Promise.resolve({ value: undefined as unknown as BusEvent, done: true });
        }
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift() as BusEvent, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as BusEvent, done: true });
        }
        return new Promise<IteratorResult<BusEvent>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: (): Promise<IteratorResult<BusEvent>> => {
        finish();
        return Promise.resolve({ value: undefined as unknown as BusEvent, done: true });
      },
      throw: (err?: unknown): Promise<IteratorResult<BusEvent>> => {
        finish();
        return Promise.reject(err);
      },
    };
  }
}

export class EventBus {
  private readonly listeners = new Map<EventName, Set<ListenerEntry>>();
  private readonly subscribers = new Set<Subscriber>();

  /** Deliver `payload` to every listener and buffered subscriber. Synchronous. */
  emit<K extends EventName>(name: K, payload: EventMap[K]): void {
    // Subscribers are fed first so that events emitted re-entrantly by a
    // listener always land *after* the event that triggered them.
    if (this.subscribers.size > 0) {
      const event: BusEvent = { name, payload, ts: Date.now() };
      for (const subscriber of Array.from(this.subscribers)) subscriber.push(event);
    }

    const entries = this.listeners.get(name);
    const errors: unknown[] = [];

    if (entries && entries.size > 0) {
      // Snapshot so listeners may (un)subscribe re-entrantly.
      for (const entry of Array.from(entries)) {
        try {
          entry.fn(payload);
        } catch (err) {
          errors.push(err);
        }
      }
    }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `event "${String(name)}": ${errors.length} listeners failed`);
    }
  }

  /** Subscribe a listener. Returns an idempotent unsubscribe function. */
  on<K extends EventName>(name: K, fn: (payload: EventMap[K]) => void): () => void {
    let entries = this.listeners.get(name);
    if (!entries) {
      entries = new Set<ListenerEntry>();
      this.listeners.set(name, entries);
    }
    const entry: ListenerEntry = { fn: fn as AnyListener };
    entries.add(entry);

    let active = true;
    return (): void => {
      if (!active) return;
      active = false;
      const current = this.listeners.get(name);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) this.listeners.delete(name);
    };
  }

  /**
   * Buffered async stream of every event, for SSE / stream-json transports.
   * The subscription is released when the iterator finishes or is `return()`ed.
   */
  subscribe(): AsyncIterable<{ name: EventName; payload: any; ts: number }> {
    const subscriber = new Subscriber();
    this.subscribers.add(subscriber);

    return {
      [Symbol.asyncIterator]: (): AsyncIterator<BusEvent> =>
        subscriber.iterator(() => {
          this.subscribers.delete(subscriber);
        }),
    };
  }
}

/** Process-wide bus used by the agent loop and CLI wiring. */
export const bus: EventBus = new EventBus();
