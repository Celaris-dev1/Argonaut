/**
 * Steering queue — user messages that arrive while a turn is in flight.
 *
 * Two delivery lanes:
 *  - `inject(text)`  (Enter during a turn): delivered right after the current
 *    tool batch finishes, so the model can react to the new instruction without
 *    waiting for the whole turn to end.
 *  - `queue(text)`   (Ctrl+X Enter): delivered at the end of the turn.
 *
 * `pop()` is the single drain point used by the agent loop. It yields injected
 * messages first (the after-tool-batch lane) and falls back to queued messages
 * (the end-of-turn lane). `peek()` exposes everything still pending in delivery
 * order and `retrieve(index)` pulls one item back out (the Up-arrow affordance).
 *
 * `interrupt()` aborts the in-flight request via the shared `AbortSignal` while
 * leaving any partial assistant output untouched — the loop owns that output and
 * simply stops consuming the stream.
 */
export class SteeringQueue {
  private readonly injected: string[] = [];
  private readonly queued: string[] = [];
  private readonly controller = new AbortController();

  /** Aborted by `interrupt()`; passed into provider/tool calls. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Enter during a turn — delivered after the current tool batch. */
  inject(text: string): void {
    const value = normalize(text);
    if (value.length > 0) this.injected.push(value);
  }

  /** Ctrl+X Enter — delivered at the end of the turn. */
  queue(text: string): void {
    const value = normalize(text);
    if (value.length > 0) this.queued.push(value);
  }

  /**
   * Next pending message, or `null` when nothing is waiting.
   * Injected messages take priority over queued ones.
   */
  pop(): string | null {
    if (this.injected.length > 0) return this.injected.shift() as string;
    if (this.queued.length > 0) return this.queued.shift() as string;
    return null;
  }

  /**
   * Next injected message only, or `null`. Queued (end-of-turn) messages are
   * left in place; the loop drains them after a tool batch with this method.
   */
  popInjected(): string | null {
    return this.injected.shift() ?? null;
  }

  /** All pending messages in delivery order (injected first, then queued). */
  peek(): string[] {
    return [...this.injected, ...this.queued];
  }

  /**
   * Remove and return the pending message at `index` (as ordered by `peek`),
   * or `null` when the index is out of range. Used by the Up-arrow affordance
   * to pull a queued message back into the editor.
   */
  retrieve(index: number): string | null {
    if (!Number.isInteger(index) || index < 0) return null;
    if (index < this.injected.length) {
      return this.injected.splice(index, 1)[0] ?? null;
    }
    const queuedIndex = index - this.injected.length;
    if (queuedIndex < this.queued.length) {
      return this.queued.splice(queuedIndex, 1)[0] ?? null;
    }
    return null;
  }

  /** Cancel the in-flight request; partial output is preserved by the caller. */
  interrupt(): void {
    if (!this.controller.signal.aborted) this.controller.abort();
  }
}

function normalize(text: string): string {
  return typeof text === 'string' ? text.trim() : '';
}
