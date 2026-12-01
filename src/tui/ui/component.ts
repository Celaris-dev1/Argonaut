/**
 * ui-core — the component model shared by every TUI widget.
 *
 * Pure: no I/O, no timers, no globals. A component only knows how to paint
 * itself into a `CellBuffer` and (optionally) react to input events. Layout,
 * focus and invalidation are handled by the small helpers below so that the
 * `App` shell can stay a thin dispatcher.
 */

import type { CellBuffer } from '../term/buffer.ts';
import type { Theme } from '../theme.ts';
import type { KeyEvent } from '../term/keys.ts';
import type { MouseEvent } from '../term/mouse.ts';
import type { PasteEvent } from '../term/paste.ts';

/** Axis-aligned box in cell coordinates. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Everything a component needs in order to paint one frame. */
export interface RenderCtx {
  buf: CellBuffer;
  theme: Theme;
  focused: boolean;
  now: number;
}

/** The TUI currently exposes a single screen; kept as a union for wave 3. */
export type ScreenName = 'chat';

/** Result of an input handler: `true` consumes, `'bubble'`/`false` passes on. */
export type Handled = boolean | 'bubble';

/**
 * Base class for every visual element.
 *
 * Subclasses implement `render` and may implement `onKey` / `onMouse` /
 * `onPaste`. Handlers return `true` when they consumed the event; returning
 * `false` or `'bubble'` lets the dispatcher try the next candidate.
 */
export abstract class Component {
  rect: Rect;
  visible = true;

  private _dirty = true;
  private _invalidator: (() => void) | null = null;

  constructor(rect: Rect = { x: 0, y: 0, w: 0, h: 0 }) {
    this.rect = { ...rect };
  }

  abstract render(ctx: RenderCtx): void;

  onKey?(e: KeyEvent): Handled;
  onMouse?(e: MouseEvent): boolean;
  onPaste?(p: PasteEvent): boolean;

  /** Mark this component (and, transitively, the frame) as needing a repaint. */
  invalidate(): void {
    this._dirty = true;
    const fn = this._invalidator;
    if (fn) fn();
  }

  /** True when the component has been invalidated since the last paint. */
  get dirty(): boolean {
    return this._dirty;
  }

  /** Called by the renderer once the component has been drawn. */
  markClean(): void {
    this._dirty = false;
  }

  /**
   * Register the callback fired by `invalidate()`. Pass `null` to detach.
   * `InvalidationBus.attach` is the usual way to wire this up.
   */
  setInvalidator(fn: (() => void) | null): void {
    this._invalidator = fn;
  }

  /** Reposition the component; invalidates only when the box actually moves. */
  setRect(r: Rect): void {
    if (
      this.rect.x === r.x &&
      this.rect.y === r.y &&
      this.rect.w === r.w &&
      this.rect.h === r.h
    ) {
      return;
    }
    this.rect = { ...r };
    this.invalidate();
  }

  /** True when the cell coordinate falls inside the component's box. */
  contains(x: number, y: number): boolean {
    const { x: rx, y: ry, w, h } = this.rect;
    return x >= rx && x < rx + w && y >= ry && y < ry + h;
  }

  /** Render only when visible. Convenience for containers. */
  paint(ctx: RenderCtx): void {
    if (!this.visible) return;
    this.render(ctx);
  }
}

/** A modal component. `result` resolves when the dialog is answered. */
export interface Dialog extends Component {
  dismiss(): void;
  result?: Promise<unknown>;
}

/** Topmost component under a point, or `null`. Searches back-to-front. */
export function hitTest(
  components: readonly Component[],
  x: number,
  y: number,
): Component | null {
  for (let i = components.length - 1; i >= 0; i--) {
    const c = components[i];
    if (!c || !c.visible) continue;
    if (c.contains(x, y)) return c;
  }
  return null;
}

/**
 * Dirty-flag fan-out. Components attach themselves; the frame loop subscribes
 * once and repaints when anything changed.
 */
export class InvalidationBus {
  private listeners = new Set<() => void>();
  private _dirty = false;

  /** Subscribe to invalidations. Returns an unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Flag the frame dirty and notify every subscriber. */
  notify(): void {
    this._dirty = true;
    // Copy so listeners may unsubscribe during notification.
    for (const fn of [...this.listeners]) fn();
  }

  get dirty(): boolean {
    return this._dirty;
  }

  /** Clear the dirty flag after a successful paint. */
  clear(): void {
    this._dirty = false;
  }

  /** Wire a component's `invalidate()` to this bus. Returns a detach function. */
  attach(c: Component): () => void {
    c.setInvalidator(() => this.notify());
    return () => c.setInvalidator(null);
  }
}

/**
 * Focus stack + input dispatch.
 *
 * The stack is ordered bottom → top; the last entry is the focused component.
 * Key and paste events walk the stack from the top down until something
 * consumes them. Mouse events are routed by hit-testing, top down.
 */
export class FocusManager {
  private stack: Component[] = [];

  constructor(private readonly bus?: InvalidationBus) {}

  /** Focus a component, moving it to the top of the stack. */
  focus(c: Component): void {
    if (this.current() === c) return;
    const idx = this.stack.indexOf(c);
    if (idx !== -1) this.stack.splice(idx, 1);
    this.stack.push(c);
    this.bus?.notify();
  }

  /** Blur a specific component, or the focused one when omitted. */
  blur(c?: Component): void {
    const target = c ?? this.current();
    if (!target) return;
    const idx = this.stack.indexOf(target);
    if (idx === -1) return;
    this.stack.splice(idx, 1);
    this.bus?.notify();
  }

  /** The focused component, if any. */
  current(): Component | null {
    return this.stack.length ? (this.stack[this.stack.length - 1] ?? null) : null;
  }

  isFocused(c: Component): boolean {
    return this.current() === c;
  }

  /** Snapshot of the stack, bottom → top. */
  entries(): readonly Component[] {
    return [...this.stack];
  }

  clear(): void {
    if (!this.stack.length) return;
    this.stack = [];
    this.bus?.notify();
  }

  /** Dispatch a key event. Returns true when consumed. */
  dispatchKey(e: KeyEvent): boolean {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const c = this.stack[i];
      if (!c || !c.visible) continue;
      const handler = c.onKey;
      if (!handler) continue;
      const res = handler.call(c, e);
      if (res === true) return true;
    }
    return false;
  }

  /** Dispatch a paste event. Returns true when consumed. */
  dispatchPaste(p: PasteEvent): boolean {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const c = this.stack[i];
      if (!c || !c.visible) continue;
      const handler = c.onPaste;
      if (!handler) continue;
      if (handler.call(c, p) === true) return true;
    }
    return false;
  }

  /**
   * Dispatch a mouse event to the topmost visible component containing the
   * pointer. Returns true when consumed.
   */
  dispatchMouse(e: MouseEvent): boolean {
    const target = hitTest(this.stack, e.x, e.y);
    if (!target) return false;
    const handler = target.onMouse;
    if (!handler) return false;
    return handler.call(target, e) === true;
  }
}

/** A LIFO stack of open dialogs. */
export class DialogStack {
  private items: Dialog[] = [];

  constructor(private readonly bus?: InvalidationBus) {}

  open(d: Dialog): void {
    this.items.push(d);
    this.bus?.notify();
  }

  /** Pop the top dialog without dismissing it. */
  close(): Dialog | null {
    const d = this.items.pop() ?? null;
    if (d) this.bus?.notify();
    return d;
  }

  /** Pop and dismiss the top dialog. */
  dismissTop(): Dialog | null {
    const d = this.close();
    if (d) d.dismiss();
    return d;
  }

  current(): Dialog | null {
    return this.items.length ? (this.items[this.items.length - 1] ?? null) : null;
  }

  all(): readonly Dialog[] {
    return [...this.items];
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** Dismiss every open dialog, top first. */
  dismissAll(): void {
    while (this.items.length) {
      const d = this.items.pop();
      if (d) d.dismiss();
    }
    this.bus?.notify();
  }
}

/** A promise plus its resolver — handy for `Dialog.result`. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
