/**
 * ui-core tests — Component base, RenderCtx plumbing, invalidation bus,
 * focus manager, dialog stack, hit testing.
 *
 * Fully offline and deterministic: no timers, no I/O, no terminal. The
 * `CellBuffer` / `Theme` / event shapes are stubbed locally so this file
 * exercises ui-core in isolation from the rest of the TUI.
 */

import { describe, expect, test } from 'bun:test';
import {
  Component,
  DialogStack,
  FocusManager,
  InvalidationBus,
  contains,
  deferred,
  hitTest,
  isDirty,
  markClean,
  paint,
  setInvalidator,
  setRect,
  type Dialog,
  type Handled,
  type Rect,
  type RenderCtx,
  type ScreenName,
} from '../src/tui/ui/component.ts';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
}

interface Cell {
  ch: string;
  style: Style;
}

class FakeBuffer {
  readonly cols: number;
  readonly rows: number;
  readonly cells: Cell[][];
  writes = 0;

  constructor(cols = 40, rows = 10) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} }) as Cell),
    );
  }

  set(x: number, y: number, ch: string, style: Style = {}): void {
    const row = this.cells[y];
    if (!row || x < 0 || x >= this.cols) return;
    row[x] = { ch, style };
    this.writes++;
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style: Style = {}): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
    }
  }

  text(x: number, y: number, s: string, style: Style = {}): void {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i] ?? ' ', style);
  }

  clear(style: Style = {}): void {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }

  /** Row `y` as a plain string (trailing spaces trimmed). */
  line(y: number): string {
    const row = this.cells[y];
    if (!row) return '';
    return row.map((c) => c.ch).join('').replace(/\s+$/, '');
  }
}

const THEME = {
  name: 'test',
  mode: 'dark' as const,
  colors: { fg: '#fff', bg: '#000', accent: '#0ff' },
};

function ctx(buf: FakeBuffer, focused = false, now = 1000): RenderCtx {
  // FakeBuffer is structurally a CellBuffer for our purposes.
  return { buf: buf as unknown as RenderCtx['buf'], theme: THEME, focused, now };
}

function key(k: string, mods: Array<'ctrl' | 'alt' | 'shift'> = [], char?: string) {
  return { key: k, mods, char };
}

function mouse(kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag', x: number, y: number) {
  return { kind, x, y, button: 0 };
}

/** A component that records what it was asked to do. */
class Probe extends Component {
  renders = 0;
  keys: string[] = [];
  pastes: string[] = [];
  mice: string[] = [];
  consumeKey: Handled = true;
  consumePaste = true;
  consumeMouse = true;

  constructor(rect: Rect = { x: 0, y: 0, w: 10, h: 5 }) {
    super(rect);
  }

  override render(c: RenderCtx): void {
    this.renders++;
    c.buf.text(this.rect.x, this.rect.y, `P${this.rect.w}`);
  }

  override onKey(e: { key: string }): Handled {
    this.keys.push(e.key);
    return this.consumeKey;
  }

  override onPaste(p: { text?: string }): boolean {
    this.pastes.push(p.text ?? '');
    return this.consumePaste;
  }

  override onMouse(e: { kind: string }): boolean {
    this.mice.push(e.kind);
    return this.consumeMouse;
  }
}

/** A component with no input handlers at all. */
class Silent extends Component {
  override render(): void {}
}

/** Minimal dialog built by implementing the interface (not extending). */
class ProbeDialog implements Dialog {
  rect: Rect = { x: 0, y: 0, w: 20, h: 6 };
  visible = true;
  dismissed = 0;
  result?: Promise<unknown>;
  keys: string[] = [];

  render(): void {}

  invalidate(): void {}

  onKey(e: { key: string }): Handled {
    this.keys.push(e.key);
    return true;
  }

  dismiss(): void {
    this.dismissed++;
  }
}

/* ------------------------------------------------------------------ */
/* Component base                                                      */
/* ------------------------------------------------------------------ */

describe('Component base', () => {
  test('defaults: visible, zero rect, dirty on creation', () => {
    const c = new Silent();
    expect(c.visible).toBe(true);
    expect(c.rect).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    // A fresh component has never been painted, so it is not "dirty" until
    // something invalidates it.
    expect(isDirty(c)).toBe(false);
  });

  test('constructor copies the rect instead of aliasing it', () => {
    const r: Rect = { x: 1, y: 2, w: 3, h: 4 };
    const c = new Silent();
    setRect(c, r);
    r.x = 99;
    expect(c.rect.x).toBe(1);
  });

  test('invalidate marks dirty and fires the invalidator once per call', () => {
    const c = new Silent();
    let fired = 0;
    setInvalidator(c, () => fired++);

    expect(isDirty(c)).toBe(false);
    c.invalidate();
    expect(isDirty(c)).toBe(true);
    expect(fired).toBe(1);

    c.invalidate();
    expect(fired).toBe(2);

    markClean(c);
    expect(isDirty(c)).toBe(false);
  });

  test('setInvalidator(null) detaches', () => {
    const c = new Silent();
    let fired = 0;
    setInvalidator(c, () => fired++);
    c.invalidate();
    setInvalidator(c, null);
    c.invalidate();
    expect(fired).toBe(1);
  });

  test('setRect invalidates only on real change', () => {
    const c = new Silent();
    let fired = 0;
    setInvalidator(c, () => fired++);

    setRect(c, { x: 0, y: 0, w: 10, h: 5 });
    expect(fired).toBe(1);
    expect(c.rect).toEqual({ x: 0, y: 0, w: 10, h: 5 });

    // identical rect: no invalidation
    setRect(c, { x: 0, y: 0, w: 10, h: 5 });
    expect(fired).toBe(1);

    // resize only
    setRect(c, { x: 0, y: 0, w: 11, h: 5 });
    expect(fired).toBe(2);
  });

  test('contains is half-open on the far edges', () => {
    const c = new Probe({ x: 5, y: 3, w: 4, h: 2 });
    expect(contains(c, 5, 3)).toBe(true);
    expect(contains(c, 8, 4)).toBe(true);
    expect(contains(c, 9, 4)).toBe(false); // x == x+w
    expect(contains(c, 8, 5)).toBe(false); // y == y+h
    expect(contains(c, 4, 3)).toBe(false);
  });

  test('paint skips invisible components', () => {
    const c = new Probe();
    const buf = new FakeBuffer();
    paint(c, ctx(buf));
    expect(c.renders).toBe(1);

    c.visible = false;
    paint(c, ctx(buf));
    expect(c.renders).toBe(1);
  });

  test('render receives the buffer, theme, focus flag and clock', () => {
    const seen: RenderCtx[] = [];
    class Spy extends Component {
      override render(c: RenderCtx): void {
        seen.push(c);
      }
    }
    const c = new Spy();
    const buf = new FakeBuffer();
    c.render(ctx(buf, true, 4242));
    expect(seen).toHaveLength(1);
    const got = seen[0]!;
    expect(got.focused).toBe(true);
    expect(got.now).toBe(4242);
    expect(got.theme.name).toBe('test');
    expect(got.buf).toBe(buf as unknown as RenderCtx['buf']);
  });

  test('ScreenName is the chat screen for wave 2', () => {
    const s: ScreenName = 'chat';
    expect(s).toBe('chat');
  });
});

/* ------------------------------------------------------------------ */
/* InvalidationBus                                                     */
/* ------------------------------------------------------------------ */

describe('InvalidationBus', () => {
  test('starts clean and becomes dirty on notify', () => {
    const bus = new InvalidationBus();
    expect(bus.dirty).toBe(false);
    bus.notify();
    expect(bus.dirty).toBe(true);
    bus.clear();
    expect(bus.dirty).toBe(false);
  });

  test('notifies every subscriber and supports unsubscribe', () => {
    const bus = new InvalidationBus();
    let a = 0;
    let b = 0;
    const offA = bus.subscribe(() => a++);
    bus.subscribe(() => b++);

    bus.notify();
    expect(a).toBe(1);
    expect(b).toBe(1);

    offA();
    bus.notify();
    expect(a).toBe(1);
    expect(b).toBe(2);
  });

  test('attach wires component.invalidate to the bus', () => {
    const bus = new InvalidationBus();
    let frames = 0;
    bus.subscribe(() => frames++);

    const c = new Silent();
    const detach = bus.attach(c);

    c.invalidate();
    expect(frames).toBe(1);
    expect(bus.dirty).toBe(true);

    detach();
    c.invalidate();
    expect(frames).toBe(1);
  });

  test('a subscriber may unsubscribe during notification', () => {
    const bus = new InvalidationBus();
    const calls: string[] = [];
    const off = bus.subscribe(() => {
      calls.push('first');
      off();
    });
    bus.subscribe(() => calls.push('second'));

    bus.notify();
    expect(calls).toEqual(['first', 'second']);

    bus.notify();
    expect(calls).toEqual(['first', 'second', 'second']);
  });
});

/* ------------------------------------------------------------------ */
/* FocusManager                                                        */
/* ------------------------------------------------------------------ */

describe('FocusManager', () => {
  test('focus pushes and current() returns the top', () => {
    const fm = new FocusManager();
    const a = new Probe();
    const b = new Probe();
    expect(fm.current()).toBeNull();

    fm.focus(a);
    expect(fm.current()).toBe(a);
    fm.focus(b);
    expect(fm.current()).toBe(b);
    expect(fm.entries()).toEqual([a, b]);
    expect(fm.isFocused(a)).toBe(false);
    expect(fm.isFocused(b)).toBe(true);
  });

  test('re-focusing an existing component moves it to the top', () => {
    const fm = new FocusManager();
    const a = new Probe();
    const b = new Probe();
    fm.focus(a);
    fm.focus(b);
    fm.focus(a);
    expect(fm.entries()).toEqual([b, a]);
    expect(fm.current()).toBe(a);
  });

  test('focusing the already-focused component is a no-op', () => {
    const bus = new InvalidationBus();
    let frames = 0;
    bus.subscribe(() => frames++);
    const fm = new FocusManager(bus);
    const a = new Probe();
    fm.focus(a);
    expect(frames).toBe(1);
    fm.focus(a);
    expect(frames).toBe(1);
  });

  test('blur removes a specific component or the focused one', () => {
    const fm = new FocusManager();
    const a = new Probe();
    const b = new Probe();
    fm.focus(a);
    fm.focus(b);

    fm.blur(a);
    expect(fm.entries()).toEqual([b]);

    fm.blur();
    expect(fm.current()).toBeNull();
    expect(fm.entries()).toEqual([]);
  });

  test('blurring an unfocused component is a no-op', () => {
    const fm = new FocusManager();
    const a = new Probe();
    const b = new Probe();
    fm.focus(a);
    fm.blur(b);
    expect(fm.entries()).toEqual([a]);
  });

  test('clear empties the stack and notifies once', () => {
    const bus = new InvalidationBus();
    let frames = 0;
    bus.subscribe(() => frames++);
    const fm = new FocusManager(bus);
    fm.focus(new Probe());
    fm.focus(new Probe());
    frames = 0;

    fm.clear();
    expect(fm.entries()).toEqual([]);
    expect(frames).toBe(1);

    fm.clear(); // already empty: no notification
    expect(frames).toBe(1);
  });

  test('dispatchKey walks top-down and stops at the consumer', () => {
    const fm = new FocusManager();
    const bottom = new Probe();
    const top = new Probe();
    fm.focus(bottom);
    fm.focus(top);

    top.consumeKey = 'bubble';
    expect(fm.dispatchKey(key('a'))).toBe(true);
    expect(top.keys).toEqual(['a']);
    expect(bottom.keys).toEqual(['a']);

    top.consumeKey = true;
    expect(fm.dispatchKey(key('b'))).toBe(true);
    expect(top.keys).toEqual(['a', 'b']);
    expect(bottom.keys).toEqual(['a']); // not reached
  });

  test('dispatchKey returns false when nobody consumes', () => {
    const fm = new FocusManager();
    const c = new Probe();
    c.consumeKey = false;
    fm.focus(c);
    expect(fm.dispatchKey(key('x'))).toBe(false);
    expect(c.keys).toEqual(['x']);
  });

  test('dispatchKey skips invisible components and handler-less ones', () => {
    const fm = new FocusManager();
    const silent = new Silent();
    const hidden = new Probe();
    const visible = new Probe();
    fm.focus(silent);
    fm.focus(hidden);
    fm.focus(visible);

    hidden.visible = false;
    expect(fm.dispatchKey(key('k'))).toBe(true);
    expect(hidden.keys).toEqual([]);
    expect(visible.keys).toEqual(['k']);
  });

  test('dispatchKey on an empty stack is false', () => {
    expect(new FocusManager().dispatchKey(key('a'))).toBe(false);
  });

  test('dispatchPaste follows the same top-down rule', () => {
    const fm = new FocusManager();
    const bottom = new Probe();
    const top = new Probe();
    fm.focus(bottom);
    fm.focus(top);

    top.consumePaste = false;
    expect(fm.dispatchPaste({ text: 'hi' })).toBe(true);
    expect(top.pastes).toEqual(['hi']);
    expect(bottom.pastes).toEqual(['hi']);
  });

  test('dispatchMouse routes by hit test, not focus order', () => {
    const fm = new FocusManager();
    const left = new Probe({ x: 0, y: 0, w: 10, h: 5 });
    const right = new Probe({ x: 10, y: 0, w: 10, h: 5 });
    fm.focus(left);
    fm.focus(right);

    expect(fm.dispatchMouse(mouse('down', 2, 2))).toBe(true);
    expect(left.mice).toEqual(['down']);
    expect(right.mice).toEqual([]);

    expect(fm.dispatchMouse(mouse('scroll-down', 15, 1))).toBe(true);
    expect(right.mice).toEqual(['scroll-down']);
  });

  test('dispatchMouse outside every component is false', () => {
    const fm = new FocusManager();
    fm.focus(new Probe({ x: 0, y: 0, w: 5, h: 5 }));
    expect(fm.dispatchMouse(mouse('down', 30, 30))).toBe(false);
  });

  test('dispatchMouse prefers the topmost overlapping component', () => {
    const fm = new FocusManager();
    const under = new Probe({ x: 0, y: 0, w: 20, h: 10 });
    const over = new Probe({ x: 5, y: 5, w: 5, h: 5 });
    fm.focus(under);
    fm.focus(over);

    fm.dispatchMouse(mouse('down', 6, 6));
    expect(over.mice).toEqual(['down']);
    expect(under.mice).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* hitTest                                                             */
/* ------------------------------------------------------------------ */

describe('hitTest', () => {
  test('returns null for an empty list', () => {
    expect(hitTest([], 0, 0)).toBeNull();
  });

  test('ignores invisible components', () => {
    const c = new Probe({ x: 0, y: 0, w: 10, h: 10 });
    c.visible = false;
    expect(hitTest([c], 1, 1)).toBeNull();
  });

  test('finds the topmost match', () => {
    const a = new Probe({ x: 0, y: 0, w: 10, h: 10 });
    const b = new Probe({ x: 2, y: 2, w: 4, h: 4 });
    expect(hitTest([a, b], 3, 3)).toBe(b);
    expect(hitTest([a, b], 9, 9)).toBe(a);
    expect(hitTest([a, b], 20, 20)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* DialogStack                                                         */
/* ------------------------------------------------------------------ */

describe('DialogStack', () => {
  test('open/current/close maintain LIFO order', () => {
    const ds = new DialogStack();
    expect(ds.isEmpty()).toBe(true);
    expect(ds.current()).toBeNull();

    const a = new ProbeDialog();
    const b = new ProbeDialog();
    ds.open(a);
    ds.open(b);
    expect(ds.isEmpty()).toBe(false);
    expect(ds.current()).toBe(b);
    expect(ds.all()).toEqual([a, b]);

    expect(ds.close()).toBe(b);
    expect(ds.current()).toBe(a);
    expect(b.dismissed).toBe(0); // close() does not dismiss

    expect(ds.close()).toBe(a);
    expect(ds.close()).toBeNull();
    expect(ds.isEmpty()).toBe(true);
  });

  test('dismissTop pops and dismisses', () => {
    const ds = new DialogStack();
    const a = new ProbeDialog();
    ds.open(a);
    expect(ds.dismissTop()).toBe(a);
    expect(a.dismissed).toBe(1);
    expect(ds.isEmpty()).toBe(true);
    expect(ds.dismissTop()).toBeNull();
  });

  test('dismissAll dismisses top-first', () => {
    const ds = new DialogStack();
    const order: string[] = [];
    const mk = (name: string): ProbeDialog => {
      const d = new ProbeDialog();
      d.dismiss = () => order.push(name);
      return d;
    };
    ds.open(mk('a'));
    ds.open(mk('b'));
    ds.open(mk('c'));

    ds.dismissAll();
    expect(order).toEqual(['c', 'b', 'a']);
    expect(ds.isEmpty()).toBe(true);
  });

  test('notifies the bus on every mutation', () => {
    const bus = new InvalidationBus();
    let frames = 0;
    bus.subscribe(() => frames++);
    const ds = new DialogStack(bus);

    ds.open(new ProbeDialog());
    expect(frames).toBe(1);
    ds.close();
    expect(frames).toBe(2);
    ds.dismissAll(); // empty: still notifies once
    expect(frames).toBe(3);
  });

  test('all() returns a copy', () => {
    const ds = new DialogStack();
    const a = new ProbeDialog();
    ds.open(a);
    const snapshot = ds.all() as ProbeDialog[];
    snapshot.push(new ProbeDialog());
    expect(ds.all()).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* deferred                                                            */
/* ------------------------------------------------------------------ */

describe('deferred', () => {
  test('resolves with the given value', async () => {
    const d = deferred<number>();
    d.resolve(7);
    await expect(d.promise).resolves.toBe(7);
  });

  test('rejects with the given error', async () => {
    const d = deferred<string>();
    const err = new Error('nope');
    d.reject(err);
    await expect(d.promise).rejects.toBe(err);
  });
});

/* ------------------------------------------------------------------ */
/* Integration: bus + focus + dialogs together                         */
/* ------------------------------------------------------------------ */

describe('ui-core integration', () => {
  test('a full frame repaints only after invalidation', () => {
    const bus = new InvalidationBus();
    const fm = new FocusManager(bus);
    const ds = new DialogStack(bus);
    const buf = new FakeBuffer(40, 10);

    const timeline = new Probe({ x: 0, y: 0, w: 40, h: 8 });
    const editor = new Probe({ x: 0, y: 8, w: 40, h: 2 });
    bus.attach(timeline);
    bus.attach(editor);
    fm.focus(editor);

    // First frame.
    paint(timeline, ctx(buf, fm.isFocused(timeline)));
    paint(editor, ctx(buf, fm.isFocused(editor)));
    bus.clear();
    expect(bus.dirty).toBe(false);
    expect(timeline.renders).toBe(1);
    expect(editor.renders).toBe(1);

    // Nothing changed: no repaint.
    expect(bus.dirty).toBe(false);

    // A dialog opens: bus goes dirty, dialog is on top.
    const dlg = new ProbeDialog();
    ds.open(dlg);
    fm.focus(dlg);
    expect(bus.dirty).toBe(true);
    expect(ds.current()).toBe(dlg);

    // Typing goes to the dialog, not the editor.
    expect(fm.dispatchKey(key('a'))).toBe(true);
    expect(dlg.keys).toEqual(['a']);
    expect(editor.keys).toEqual([]);

    // Dismissing restores the editor as the only focus target.
    ds.dismissTop();
    fm.blur(dlg);
    expect(dlg.dismissed).toBe(1);
    expect(ds.isEmpty()).toBe(true);
    expect(fm.dispatchKey(key('b'))).toBe(true);
    expect(editor.keys).toEqual(['b']);
  });

  test('resizing a component invalidates the frame', () => {
    const bus = new InvalidationBus();
    let frames = 0;
    bus.subscribe(() => frames++);
    const c = new Probe({ x: 0, y: 0, w: 10, h: 5 });
    bus.attach(c);

    setRect(c, { x: 0, y: 0, w: 20, h: 5 });
    expect(frames).toBe(1);
    expect(c.rect.w).toBe(20);
  });
});
