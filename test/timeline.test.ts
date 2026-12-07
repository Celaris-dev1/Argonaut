import { describe, expect, test } from 'bun:test';
import {
  Timeline,
  PlainMessageRenderer,
  type BufferLike,
  type MessageRenderer,
  type RenderedLine,
  type Style,
  type Theme,
} from '../src/tui/components/timeline.ts';
import type { Message } from '../src/core/types.ts';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

class TestBuffer implements BufferLike {
  readonly cols: number;
  readonly rows: number;
  cells: Array<{ ch: string; style: Style }>;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = new Array(cols * rows);
    this.clear();
  }

  clear(style?: Style): void {
    for (let i = 0; i < this.cells.length; i++) this.cells[i] = { ch: ' ', style: style ?? {} };
  }

  set(x: number, y: number, ch: string, style?: Style): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.cells[y * this.cols + x] = { ch, style: style ?? {} };
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) this.set(xx, yy, ch, style);
    }
  }

  text(x: number, y: number, s: string, style?: Style): void {
    let cx = x;
    for (const ch of s) {
      if (cx >= this.cols) break;
      this.set(cx, y, ch, style);
      cx += 1;
    }
  }

  row(y: number): string {
    let s = '';
    for (let x = 0; x < this.cols; x++) s += this.cells[y * this.cols + x]!.ch;
    return s;
  }

  snapshot(): string {
    const rows: string[] = [];
    for (let y = 0; y < this.rows; y++) rows.push(this.row(y));
    return rows.join('\n');
  }
}

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    accent: '#00ff00',
    border: '#333333',
    user: '#00aaff',
    assistant: '#ffffff',
    tool: '#ffaa00',
  },
};

let seq = 0;
function msg(role: Message['role'], text: string, id?: string): Message {
  return {
    id: id ?? `m${seq++}`,
    sessionId: 's1',
    role,
    parts: [{ type: 'text', text }],
    createdAt: 0,
  };
}

function ctx(buf: TestBuffer, now = 0) {
  return { buf, theme, focused: true, now };
}

/** Renderer that emits exactly `n` fixed lines per message, for layout tests. */
class FixedRenderer implements MessageRenderer {
  constructor(private n: number) {}
  render(m: Message, _width: number, _theme: Theme): RenderedLine[] {
    const out: RenderedLine[] = [];
    for (let i = 0; i < this.n; i++) out.push({ text: `${m.id}#${i}` });
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('Timeline: content management', () => {
  test('append adds messages in order and messages() reflects them', () => {
    const tl = new Timeline(theme);
    tl.append(msg('user', 'hello'));
    tl.append(msg('assistant', 'hi there'));
    expect(tl.size()).toBe(2);
    expect(tl.messages().map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  test('append with duplicate id updates instead of duplicating', () => {
    const tl = new Timeline(theme);
    tl.append(msg('assistant', 'partial', 'dup'));
    tl.append(msg('assistant', 'partial more', 'dup'));
    expect(tl.size()).toBe(1);
    expect(tl.get('dup')!.parts[0]).toEqual({ type: 'text', text: 'partial more' });
  });

  test('update replaces an existing message and ignores unknown ids by appending', () => {
    const tl = new Timeline(theme);
    tl.append(msg('assistant', 'a', 'x'));
    tl.update(msg('assistant', 'b', 'x'));
    expect(tl.get('x')!.parts[0]).toEqual({ type: 'text', text: 'b' });
    tl.update(msg('user', 'new', 'y'));
    expect(tl.size()).toBe(2);
  });

  test('remove and clear', () => {
    const tl = new Timeline(theme);
    tl.append(msg('user', 'a', 'a'));
    tl.append(msg('user', 'b', 'b'));
    tl.remove('a');
    expect(tl.size()).toBe(1);
    expect(tl.get('a')).toBeUndefined();
    tl.clear();
    expect(tl.size()).toBe(0);
    expect(tl.messages()).toEqual([]);
  });
});

describe('Timeline: rendering', () => {
  test('renders message text into the buffer', () => {
    const tl = new Timeline(theme);
    tl.rect = { x: 0, y: 0, w: 40, h: 10 };
    tl.append(msg('user', 'hello world'));
    const buf = new TestBuffer(40, 10);
    tl.render(ctx(buf));
    expect(buf.snapshot()).toContain('user> hello world');
  });

  test('delegates to the injected renderer', () => {
    const tl = new Timeline(theme, new FixedRenderer(2));
    tl.rect = { x: 0, y: 0, w: 20, h: 10 };
    tl.append(msg('assistant', 'x', 'A'));
    const buf = new TestBuffer(20, 10);
    tl.render(ctx(buf));
    expect(buf.row(0).startsWith('A#0')).toBe(true);
    expect(buf.row(1).startsWith('A#1')).toBe(true);
  });

  test('virtualizes: only viewport-intersecting messages are rendered', () => {
    let rendered = 0;
    const counting: MessageRenderer = {
      render(m, _w, _t) {
        rendered++;
        return [{ text: m.id }];
      },
    };
    const tl = new Timeline(theme, counting);
    tl.rect = { x: 0, y: 0, w: 20, h: 3 };
    for (let i = 0; i < 100; i++) tl.append(msg('user', `m${i}`, `id${i}`));
    rendered = 0;
    const buf = new TestBuffer(20, 3);
    tl.render(ctx(buf));
    // Layout renders all once (cached); the render pass itself must not
    // re-render every message — only the visible window is drawn.
    expect(rendered).toBe(0); // cache hit: nothing re-rendered on draw
    // The visible window shows the last 3 messages (stuck to bottom).
    expect(buf.snapshot()).toContain('id99');
    expect(buf.snapshot()).toContain('id98');
    expect(buf.snapshot()).toContain('id97');
    expect(buf.snapshot()).not.toContain('id0\n');
  });

  test('wide content is clipped to the content width', () => {
    const tl = new Timeline(theme, new FixedRenderer(1));
    tl.rect = { x: 0, y: 0, w: 6, h: 2 };
    tl.append(msg('user', 'x', 'ABCDEFGHIJ'));
    const buf = new TestBuffer(6, 2);
    tl.render(ctx(buf));
    // content width = w - scrollbar(1) = 5
    expect(buf.row(0).slice(0, 5)).toBe('ABCDE');
  });
});

describe('Timeline: scrolling', () => {
  function tallTimeline(rows: number, messages: number): { tl: Timeline; buf: TestBuffer } {
    const tl = new Timeline(theme, new FixedRenderer(1));
    tl.rect = { x: 0, y: 0, w: 20, h: rows };
    for (let i = 0; i < messages; i++) tl.append(msg('user', `m${i}`, `id${i}`));
    return { tl, buf: new TestBuffer(20, rows) };
  }

  test('sticks to bottom on append', () => {
    const { tl, buf } = tallTimeline(5, 20);
    tl.render(ctx(buf));
    expect(tl.isStuck()).toBe(true);
    expect(tl.atBottom()).toBe(true);
    expect(buf.snapshot()).toContain('id19');
  });

  test('scroll up breaks stickiness; new appends do not jump to bottom', () => {
    const { tl, buf } = tallTimeline(5, 20);
    tl.render(ctx(buf));
    tl.scrollBy(-3);
    expect(tl.isStuck()).toBe(false);
    const before = tl.scrollOffset();
    tl.append(msg('user', 'new', 'new'));
    expect(tl.scrollOffset()).toBe(before); // stayed put
    expect(tl.isStuck()).toBe(false);
  });

  test('scrollToBottom restores stickiness', () => {
    const { tl, buf } = tallTimeline(5, 20);
    tl.render(ctx(buf));
    tl.scrollToTop();
    expect(tl.isStuck()).toBe(false);
    tl.scrollToBottom();
    expect(tl.isStuck()).toBe(true);
    expect(tl.atBottom()).toBe(true);
  });

  test('scroll offset is clamped to content bounds', () => {
    const { tl, buf } = tallTimeline(5, 10);
    tl.render(ctx(buf));
    tl.scrollTo(-100);
    expect(tl.scrollOffset()).toBe(0);
    tl.scrollTo(1e9);
    expect(tl.atBottom()).toBe(true);
  });

  test('mouse wheel scrolls up and down', () => {
    const { tl, buf } = tallTimeline(5, 20);
    tl.render(ctx(buf));
    const bottom = tl.scrollOffset();
    expect(tl.onMouse({ kind: 'scroll-up', x: 2, y: 2, button: 0 })).toBe(true);
    expect(tl.scrollOffset()).toBeLessThan(bottom);
    const up = tl.scrollOffset();
    expect(tl.onMouse({ kind: 'scroll-down', x: 2, y: 2, button: 0 })).toBe(true);
    expect(tl.scrollOffset()).toBeGreaterThan(up);
  });

  test('mouse events outside the rect are ignored', () => {
    const { tl, buf } = tallTimeline(5, 20);
    tl.render(ctx(buf));
    expect(tl.onMouse({ kind: 'scroll-up', x: 100, y: 100, button: 0 })).toBe(false);
  });

  test('clicking the scrollbar track jumps proportionally', () => {
    const { tl, buf } = tallTimeline(10, 100);
    tl.render(ctx(buf));
    // click near the top of the track
    tl.onMouse({ kind: 'down', x: 19, y: 0, button: 0 });
    expect(tl.scrollOffset()).toBeLessThan(10);
    // click near the bottom
    tl.onMouse({ kind: 'down', x: 19, y: 9, button: 0 });
    expect(tl.atBottom()).toBe(true);
  });

  test('keyboard page/line scrolling', () => {
    const { tl, buf } = tallTimeline(10, 100);
    tl.render(ctx(buf));
    const bottom = tl.scrollOffset();
    expect(tl.onKey({ key: 'pageup', mods: [] })).toBe(true);
    expect(tl.scrollOffset()).toBeLessThan(bottom);
    expect(tl.onKey({ key: 'pagedown', mods: [] })).toBe(true);
    expect(tl.onKey({ key: 'up', mods: ['ctrl'] })).toBe(true);
    expect(tl.onKey({ key: 'down', mods: ['alt'] })).toBe(true);
    expect(tl.onKey({ key: 'home', mods: ['ctrl'] })).toBe(true);
    expect(tl.scrollOffset()).toBe(0);
    expect(tl.onKey({ key: 'end', mods: ['ctrl'] })).toBe(true);
    expect(tl.atBottom()).toBe(true);
  });

  test('plain up/down bubbles to the editor', () => {
    const tl = new Timeline(theme);
    expect(tl.onKey({ key: 'up', mods: [] })).toBe('bubble');
    expect(tl.onKey({ key: 'a', mods: [] })).toBe('bubble');
  });

  test('scrollbar is drawn only when content overflows', () => {
    const tl = new Timeline(theme, new FixedRenderer(1));
    tl.rect = { x: 0, y: 0, w: 10, h: 5 };
    tl.append(msg('user', 'a', 'a'));
    const buf = new TestBuffer(10, 5);
    tl.render(ctx(buf));
    // fits: no thumb glyph
    expect(buf.snapshot()).not.toContain('\u2503');

    for (let i = 0; i < 20; i++) tl.append(msg('user', `m${i}`, `x${i}`));
    const buf2 = new TestBuffer(10, 5);
    tl.render(ctx(buf2));
    expect(buf2.snapshot()).toContain('\u2503');
  });
});

describe('Timeline: layout & helpers', () => {
  test('totalHeight sums rendered line counts', () => {
    const tl = new Timeline(theme, new FixedRenderer(3));
    tl.rect = { x: 0, y: 0, w: 20, h: 5 };
    tl.append(msg('user', 'a', 'a'));
    tl.append(msg('user', 'b', 'b'));
    expect(tl.totalHeight()).toBe(6);
  });

  test('visibleLines returns the viewport window', () => {
    const tl = new Timeline(theme, new FixedRenderer(1));
    tl.rect = { x: 0, y: 0, w: 20, h: 3 };
    for (let i = 0; i < 10; i++) tl.append(msg('user', `m${i}`, `id${i}`));
    const lines = tl.visibleLines();
    expect(lines).toEqual(['id7#0', 'id8#0', 'id9#0']);
  });

  test('width change re-lays out messages', () => {
    const tl = new Timeline(theme);
    tl.rect = { x: 0, y: 0, w: 40, h: 10 };
    tl.append(msg('user', 'the quick brown fox jumps over the lazy dog'));
    const h1 = tl.totalHeight();
    tl.rect = { x: 0, y: 0, w: 12, h: 10 };
    const h2 = tl.totalHeight();
    expect(h2).toBeGreaterThan(h1);
  });

  test('PlainMessageRenderer wraps long text and prefixes role', () => {
    const r = new PlainMessageRenderer();
    const lines = r.render(msg('user', 'aaaa bbbb cccc dddd'), 10, theme);
    expect(lines[0]!.text.startsWith('user> ')).toBe(true);
    for (const l of lines) expect(l.text.length).toBeLessThanOrEqual(10);
  });

  test('PlainMessageRenderer handles tool parts', () => {
    const r = new PlainMessageRenderer();
    const m: Message = {
      id: 't',
      sessionId: 's',
      role: 'tool',
      parts: [
        { type: 'tool_call', id: 'c1', name: 'edit', input: {} },
        { type: 'tool_result', callId: 'c1', output: { text: 'ok' } },
      ],
      createdAt: 0,
    };
    const lines = r.render(m, 40, theme);
    const joined = lines.map((l) => l.text).join('\n');
    expect(joined).toContain('[tool edit]');
    expect(joined).toContain('[result] ok');
  });

  test('invalidate marks the timeline dirty', () => {
    const tl = new Timeline(theme);
    tl.rect = { x: 0, y: 0, w: 20, h: 5 };
    tl.append(msg('user', 'a'));
    const buf = new TestBuffer(20, 5);
    tl.render(ctx(buf));
    expect(tl.needsRender()).toBe(false);
    tl.invalidate();
    expect(tl.needsRender()).toBe(true);
  });

  test('onStickChange fires when stickiness flips', () => {
    const tl = new Timeline(theme, new FixedRenderer(1));
    tl.rect = { x: 0, y: 0, w: 20, h: 3 };
    for (let i = 0; i < 10; i++) tl.append(msg('user', `m${i}`, `id${i}`));
    const events: boolean[] = [];
    tl.onStickChange = (v) => events.push(v);
    tl.scrollBy(-2);
    tl.scrollToBottom();
    expect(events).toEqual([false, true]);
  });
});
