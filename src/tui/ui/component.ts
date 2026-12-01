/**
 * ui-core — the component model shared by every TUI widget.
 *
 * Pure: no I/O, no timers, no globals beyond module-level WeakMaps used for
 * bookkeeping. A component only knows how to paint itself into a `CellBuffer`
 * and (optionally) react to input events.
 *
 * Design note — why the base class is so small:
 * several wave-2 modules declare `class Foo implements Dialog` rather than
 * `extends Component`. TypeScript's `implements` checks the *entire* instance
 * shape, so every public member added to `Component` becomes a member those
 * classes must also declare. Keeping `Component` to exactly the contract
 * surface (rect / visible / render / invalidate / optional handlers) lets
 * structural implementers stay valid. Everything else — dirty tracking,
 * invalidation fan-out, focus, hit testing, dialog stacking — lives in free
 * functions and small helper classes below.
 */

import type { CellBuffer } from '../term/buffer.ts';
import type { Theme } from '../theme.ts';
import type { KeyEvent } from '../term/keys.ts';
import type { MouseEvent } from '../term/mouse.ts';
import type { PasteEvent } from '../term/paste.ts';

/** Axis-aligned box in cell coordinates (0-based, top-left origin). */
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

/**
 * Result of an input handler.
 * `true` consumes the event; `false` / `'bubble'` lets the dispatcher try the
 * next candidate.
 */
export type Handled = boolean | 'bubble';

/**
 * Base class for every visual element.
 *
 * Subclasses implement `render` and may implement `onKey` / `onMouse` /
 * `onPaste`. Handlers return `true` when they consumed the event.
 */
export abstract class Component {
  rect: Rect;
  visible = true;

  constructor(rect: Rect = { x: 0, y: 0, w: 0, h: 0 }) {
    this.rect = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  }

  abstract render(ctx: RenderCtx): void;

  onKey?(e: KeyEvent): Handled;
  onMouse?(e: MouseEvent): boolean;
  onPaste?(p: PasteEvent): boolean;

  /**
   * Mark this component as needing a repaint and notify the registered
   * invalidator (usually an `InvalidationBus`). Cheap and idempotent.
   */
  invalidate(): void {
    dirtySet.add(this);
    const fn = invalidators.get(this);
    if (fn) fn();
  }
}

/** A modal component. `result` resolves when the dialog is answered. */
export interface Dialog extends Component {
  dismiss(): void;
  result?: Promise<unknown>;
}

/* ------------------------------------------------------------------ */
/* Dirty tracking (kept out of the class to preserve structural typing) */
/* ------------------------------------------------------------------ */

const dirtySet = new WeakSet<Component>();
const invalidators = new WeakMap<Component, () => void>();

/** True when the component has been invalidated since the last `markClean`. */
export function isDirty(c: Component): boolean {
  return dirtySet.has(c);
}

/** Clear the dirty flag after a successful paint. */
export function markClean(c: Component): void {
  dirtySet.delete(c);
}

/**
 * Register the callback fired by `c.invalidate()`. Pass `null` to detach.
 * `InvalidationBus.attach` is the usual way to wire this up.
 */
export function setInvalidator(c: Component, fn: (() => void) | null): void {
  if (fn) invalidators.set(c, fn);
  else invalidators.delete(c);
}

/** Reposition a component; invalidates only when the box actually changes. */
export function setRect(c: Component, r: Rect): void {
  const cur = c.rect;
  if (cur.x === r.x && cur.y === r.y && cur.w === r.w && cur.h === r.h) return;
  c.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
  c.invalidate();
}

/** True when the cell coordinate falls inside the component's box. */
export function contains(c: Component, x: number, y: number): boolean {
  const { x: rx, y: ry, w, h } = c.rect;
  return x >= rx && x < rx + w && y >= ry && y < ry + h;
}

/** Render only when visible. Convenience for containers. */
export function paint(c: Component, ctx: RenderCtx): void {
  if (!c.visible) return;
  c.render(ctx);
}

/** Topmost visible component under a point, or `null`. Searches back-to-front. */
export function hitTest(
  components: readonly Component[],
  x: number,
  y: number,
): Component | null {
  for (let i = components.length - 1; i >= 0; i--) {
    const c = components[i];
    if (!c || !c.visible) continue;
    if (contains(c, x, y)) return c;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Invalidation fan-out                                                */
/* ------------------------------------------------------------------ */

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
    setInvalidator(c, () => this.notify());
    return () => setInvalidator(c, null);
  }
}

/* ------------------------------------------------------------------ */
/* Focus + input dispatch                                              */
/* ------------------------------------------------------------------ */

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
      if (handler.call(c, e) === true) return true;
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

/* ------------------------------------------------------------------ */
/* Dialog stack                                                        */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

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
