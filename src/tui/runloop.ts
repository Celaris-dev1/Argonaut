/**
 * tui-runloop — the bridge between the input editor and the agent loop.
 *
 * `TuiRunLoop` owns exactly one thing: the lifecycle of a *turn*. A turn starts
 * when the user submits a prompt and ends when `client.prompt()` settles. While
 * a turn is in flight the run loop offers the three steering affordances the
 * contract calls for:
 *
 *   - Enter            → `steer()`   : injected after the current tool batch
 *   - Ctrl+X Enter     → `queue()`   : delivered as the next turn
 *   - Up (empty input) → `retrieveQueued()` : pull the last queued message back
 *                                        into the editor so it can be edited
 *   - Esc              → `cancel()`  : abort the in-flight request, keep partial
 *                                        output, and stop auto-draining the queue
 *
 * Everything the UI needs to render arrives through the client's `EventBus`
 * (`message.start` / `message.part` / `message.end` / `tool.*` /
 * `permission.request` / `loop.*`). The run loop folds those events into
 * render-ready `Message` objects and hands them to the host (the `App`) through
 * a small, entirely optional callback surface. That keeps this module free of
 * any dependency on the concrete `App`, `TuiClient` or component classes — it
 * only needs the structural subset declared below, which is what makes it
 * testable in isolation with a fake provider/client.
 */

import type { EventBus } from '../core/event-bus';
import type { PermissionRequest } from '../permissions/engine';
import type {
  ImagePart,
  Message,
  Part,
  Role,
  SessionMeta,
  ToolOutput,
  Usage,
} from '../core/types';
import { newId } from '../lib/id';

/* ------------------------------------------------------------------ */
/* Structural collaborators                                            */
/* ------------------------------------------------------------------ */

/**
 * The subset of `TuiClient` the run loop depends on. `TuiClient` satisfies it
 * structurally, and so does a fake client in tests.
 */
export interface RunLoopClient {
  prompt(sessionId: string, text: string, images?: ImagePart[]): Promise<void>;
  interrupt(sessionId: string): void;
  steer(sessionId: string, text: string): void;
  /** Optional: the client may own its own end-of-turn queue. */
  queueMessage?(sessionId: string, text: string): void;
  queued?(sessionId: string): string[];
  createSession?(opts: { agent?: string; model?: string; parentId?: string }): Promise<SessionMeta>;
  bus: EventBus;
}

/**
 * The subset of `App` the run loop talks to. Every hook is optional so a test
 * (or a headless host) can implement only what it cares about.
 */
export interface RunLoopHost {
  toast?(msg: string, kind?: 'info' | 'error'): void;
  /** A brand-new message (user prompt or assistant turn) should be appended. */
  appendMessage?(m: Message): void;
  /** An existing message grew (streaming text, tool result, usage, ...). */
  updateMessage?(m: Message): void;
  /** Busy indicator: true while a turn is in flight. */
  setBusy?(busy: boolean): void;
  onToolStart?(e: { callId: string; name: string; input: Record<string, unknown> }): void;
  /** Short live output of a running tool. */
  onToolProgress?(e: { callId: string; text: string }): void;
  onToolEnd?(e: { callId: string; output: ToolOutput; isError: boolean; durationMs: number }): void;
  onPermissionRequest?(req: PermissionRequest): void;
  /** The pending (Ctrl+X Enter) queue changed. */
  onQueued?(texts: string[]): void;
  /** The run went idle after a turn that ended with an answer (no error, not interrupted). */
  onAnswered?(): void;
  /** A steering message was injected mid-turn. */
  onSteer?(text: string): void;
}

export interface TuiRunLoopOptions {
  /** Resume an existing session instead of lazily creating one. */
  sessionId?: string;
}

/* ------------------------------------------------------------------ */
/* Turn accumulator                                                    */
/* ------------------------------------------------------------------ */

/**
 * Folds `message.start` / `message.part` / `message.end` events into a single
 * render-ready `Message`. Kept private: the public `StreamAccumulator` lives in
 * `src/tui/stream.ts` and folds raw provider deltas; this one folds bus events.
 */
class TurnAccumulator {
  private msg: Message | null = null;

  start(sessionId: string, messageId: string, role: Role): Message {
    this.msg = {
      id: messageId,
      sessionId,
      role,
      parts: [],
      createdAt: Date.now(),
    };
    return this.msg;
  }

  /**
   * Merge one part (optionally with an incremental `delta`) into the message.
   * When `delta` is present and the part is textual, the part's own `text` is
   * treated as the authoritative accumulated text; if it is empty the delta is
   * appended to the previous chunk instead.
   */
  push(part: Part, delta?: string): Message | null {
    const msg = this.msg;
    if (!msg) return null;

    if (delta !== undefined && (part.type === 'text' || part.type === 'reasoning')) {
      const last = msg.parts[msg.parts.length - 1];
      const full = typeof part.text === 'string' ? part.text : '';
      if (last && last.type === part.type) {
        const nextText = full.length > 0 ? full : last.text + delta;
        msg.parts[msg.parts.length - 1] = { ...last, text: nextText } as Part;
      } else {
        msg.parts.push({ ...part, text: full.length > 0 ? full : delta } as Part);
      }
      return msg;
    }

    msg.parts.push({ ...part });
    return msg;
  }

  end(usage?: Usage, costUsd?: number): Message | null {
    const msg = this.msg;
    if (!msg) return null;
    if (usage) msg.usage = usage;
    if (typeof costUsd === 'number') msg.costUsd = costUsd;
    return msg;
  }

  current(): Message | null {
    return this.msg;
  }

  reset(): void {
    this.msg = null;
  }
}

/* ------------------------------------------------------------------ */
/* Run loop                                                            */
/* ------------------------------------------------------------------ */

export class TuiRunLoop {
  private readonly client: RunLoopClient;
  private readonly host: RunLoopHost;
  private readonly accumulator = new TurnAccumulator();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly pending: string[] = [];

  private sessionId: string | null;
  private sessionPromise: Promise<string> | null = null;
  private busy = false;
  private interrupted = false;
  private answered = false;
  private disposed = false;

  constructor(client: RunLoopClient, app: RunLoopHost, opts: TuiRunLoopOptions = {}) {
    this.client = client;
    this.host = app;
    this.sessionId = opts.sessionId ?? null;
    this.subscribe();
  }

  /* ---------------------------------------------------------------- */
  /* Public surface                                                    */
  /* ---------------------------------------------------------------- */

  /** True while a turn is in flight. */
  isBusy(): boolean {
    return this.busy;
  }

  /** The session this loop is driving, or `null` before the first submit. */
  currentSessionId(): string | null {
    return this.sessionId;
  }

  /** Messages waiting in the Ctrl+X Enter queue (oldest first). */
  queued(): string[] {
    return [...this.pending];
  }

  /**
   * Submit a prompt. When idle this starts a turn; when a turn is already in
   * flight it behaves like Enter-during-turn and *steers* the running turn.
   */
  async submit(text: string, images?: ImagePart[]): Promise<void> {
    if (this.disposed) return;
    const value = typeof text === 'string' ? text.trim() : '';
    const hasImages = Array.isArray(images) && images.length > 0;
    if (value.length === 0 && !hasImages) return;

    if (this.busy) {
      this.steer(value);
      return;
    }

    this.interrupted = false;
    await this.runTurn(value, images);
    await this.drain();
  }

  /** Enter during a turn: deliver right after the current tool batch. */
  steer(text: string): void {
    const value = typeof text === 'string' ? text.trim() : '';
    if (value.length === 0) return;
    const sid = this.sessionId;
    if (sid) this.client.steer(sid, value);
    this.host.onSteer?.(value);
  }

  /** Ctrl+X Enter: deliver as the next turn, after the current one ends. */
  queue(text: string): void {
    const value = typeof text === 'string' ? text.trim() : '';
    if (value.length === 0) return;
    this.pending.push(value);
    const sid = this.sessionId;
    if (sid) this.client.queueMessage?.(sid, value);
    this.host.onQueued?.(this.queued());
    // Queuing while idle is just a deferred submit: start draining right away.
    if (!this.busy) void this.drain();
  }

  /**
   * Up on an empty input: pull the most recently queued message back out of the
   * queue so the editor can restore it. Returns `null` when nothing is queued.
   */
  retrieveQueued(): string | null {
    if (this.pending.length === 0) return null;
    const text = this.pending.pop() ?? null;
    this.host.onQueued?.(this.queued());
    return text;
  }

  /** Esc: abort the in-flight request; partial output is preserved. */
  cancel(): void {
    this.interrupted = true;
    const sid = this.sessionId;
    if (sid) this.client.interrupt(sid);
    if (this.busy) this.host.toast?.('interrupted', 'info');
  }

  /** Whether the user interrupted the last turn. */
  get wasInterrupted(): boolean {
    return this.interrupted;
  }

  /** Detach from the bus. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.unsubscribers.splice(0, this.unsubscribers.length)) off();
  }

  /* ---------------------------------------------------------------- */
  /* Turn machinery                                                    */
  /* ---------------------------------------------------------------- */

  private async runTurn(text: string, images?: ImagePart[]): Promise<void> {
    this.busy = true;
    this.answered = false;
    this.host.setBusy?.(true);
    this.accumulator.reset();

    try {
      const sid = await this.ensureSession();
      this.appendUserMessage(sid, text, images);
      await this.client.prompt(sid, text, images);
      const last = this.accumulator.current();
      this.answered = last?.role === 'assistant' && last.parts.some((p) => p.type === 'text' && p.text.trim().length > 0);
    } catch (err) {
      if (this.isAbort(err)) {
        this.host.toast?.('interrupted', 'info');
      } else {
        this.host.toast?.(errorMessage(err), 'error');
      }
    } finally {
      this.busy = false;
      this.host.setBusy?.(false);
    }
  }

  /** Deliver queued messages one turn at a time until the queue is empty. */
  private async drain(): Promise<void> {
    while (!this.disposed && !this.interrupted && this.pending.length > 0) {
      const next = this.pending.shift() as string;
      this.host.onQueued?.(this.queued());
      await this.runTurn(next);
    }
    if (this.answered && !this.interrupted && !this.disposed) this.host.onAnswered?.();
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    if (this.sessionPromise) return this.sessionPromise;

    const create = this.client.createSession;
    if (!create) {
      throw new Error('runloop: no session id and client cannot create sessions');
    }

    this.sessionPromise = (async () => {
      const meta = await create.call(this.client, {});
      this.sessionId = meta.id;
      return meta.id;
    })();

    try {
      return await this.sessionPromise;
    } finally {
      this.sessionPromise = null;
    }
  }

  private appendUserMessage(sessionId: string, text: string, images?: ImagePart[]): void {
    const parts: Part[] = [];
    if (text.length > 0) parts.push({ type: 'text', text });
    if (images) for (const img of images) parts.push({ ...img });

    const message: Message = {
      id: newId('msg'),
      sessionId,
      role: 'user',
      parts,
      createdAt: Date.now(),
    };
    this.host.appendMessage?.(message);
  }

  /* ---------------------------------------------------------------- */
  /* Bus wiring                                                        */
  /* ---------------------------------------------------------------- */

  private subscribe(): void {
    const bus = this.client.bus;
    const mine = (sessionId: string): boolean =>
      this.sessionId === null || this.sessionId === sessionId;

    this.unsubscribers.push(
      bus.on('message.start', (e) => {
        if (!mine(e.sessionId)) return;
        const msg = this.accumulator.start(e.sessionId, e.messageId, e.role);
        this.host.appendMessage?.(msg);
      }),
    );

    this.unsubscribers.push(
      bus.on('message.part', (e) => {
        if (!mine(e.sessionId)) return;
        const msg = this.accumulator.push(e.part, e.delta);
        if (msg) this.host.updateMessage?.(msg);
      }),
    );

    this.unsubscribers.push(
      bus.on('message.end', (e) => {
        if (!mine(e.sessionId)) return;
        const msg = this.accumulator.end(e.usage, e.costUsd);
        if (msg) this.host.updateMessage?.(msg);
      }),
    );

    this.unsubscribers.push(
      bus.on('tool.start', (e) => {
        if (!mine(e.sessionId)) return;
        this.host.onToolStart?.({ callId: e.callId, name: e.name, input: e.input });
      }),
    );

    this.unsubscribers.push(
      bus.on('tool.progress', (e) => {
        if (mine(e.sessionId)) this.host.onToolProgress?.({ callId: e.callId, text: e.text });
      }),
      bus.on('loop.notice', (e) => {
        if (mine(e.sessionId)) this.host.toast?.(e.text, 'info');
      }),
    );

    this.unsubscribers.push(
      bus.on('tool.end', (e) => {
        if (!mine(e.sessionId)) return;
        this.host.onToolEnd?.({
          callId: e.callId,
          output: e.output,
          isError: e.isError,
          durationMs: e.durationMs,
        });
      }),
    );

    this.unsubscribers.push(
      bus.on('permission.request', (e) => {
        if (!mine(e.sessionId)) return;
        this.host.onPermissionRequest?.(e.req);
      }),
    );

    this.unsubscribers.push(
      bus.on('loop.retry', (e) => {
        if (!mine(e.sessionId)) return;
        this.host.toast?.(
          `retrying (attempt ${e.attempt}) in ${Math.round(e.nextDelayMs / 100) / 10}s: ${e.error}`,
          'info',
        );
      }),
    );

    this.unsubscribers.push(
      bus.on('loop.compact', (e) => {
        if (!mine(e.sessionId)) return;
        this.host.toast?.(`compacted context (${e.phase})`, 'info');
      }),
    );

    this.unsubscribers.push(
      bus.on('loop.budget', (e) => {
        // Only worth a toast when a budget is set; otherwise every step would announce spend.
        if (!mine(e.sessionId) || typeof e.limit !== 'number') return;
        this.host.toast?.(`budget: ${e.spent} of ${e.limit}`, 'info');
      }),
    );
  }

  private isAbort(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const name = (err as { name?: unknown }).name;
    const code = (err as { code?: unknown }).code;
    return name === 'AbortError' || code === 'abort';
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'turn failed';
}
