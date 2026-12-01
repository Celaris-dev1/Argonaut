import { describe, expect, test } from 'bun:test';
import {
  TranscriptView,
  FindOverlay,
  flattenMessages,
  transcriptText,
  wrapLine,
  displayWidth,
  expandTabs,
  charWidth,
} from '../src/tui/transcript';
import type { TranscriptBuffer, TranscriptStyle, TranscriptTheme } from '../src/tui/transcript';
import type { Message } from '../src/core/types';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

class FakeBuffer implements TranscriptBuffer {
  cols: number;
  rows: number;
  cells: Array<Array<{ ch: string; style: TranscriptStyle }>>;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} as TranscriptStyle })),
    );
  }

  set(x: number, y: number, ch: string, style: TranscriptStyle = {}): void {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return;
    const row = this.cells[y];
    if (!row) return;
    row[x] = { ch, style };
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style: TranscriptStyle = {}): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
    }
  }

  text(x: number, y: number, s: string, style: TranscriptStyle = {}): void {
    let cx = x;
    for (const ch of s) {
      const w = charWidth(ch.codePointAt(0) ?? 0);
      if (w === 0) continue;
      this.set(cx, y, ch, style);
      if (w === 2) this.set(cx + 1, y, '', style);
      cx += w;
    }
  }

  line(y: number): string {
    const row = this.cells[y];
    if (!row) return '';
    return row.map((c) => c.ch).join('');
  }

  screen(): string {
    return this.cells.map((_, i) => this.line(i)).join('\n');
  }
}

const theme: TranscriptTheme = {
  colors: {
    bg: 'ansi0',
    fg: 'ansi7',
    muted: 'ansi8',
    accent: 'ansi6',
    warn: 'ansi3',
    tool: 'ansi5',
    thinking: 'ansi4',
    diffAdd: 'ansi2',
    sel: 'ansi4',
  },
};

function ctx(buf: FakeBuffer, focused = true) {
  return { buf, theme, focused, now: 0 };
}

function msg(
  id: string,
  role: Message['role'],
  parts: Message['parts'],
  extra: Partial<Message> = {},
): Message {
  return { id, sessionId: 'ses_1', role, parts, createdAt: 1, ...extra };
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

describe('text helpers', () => {
  test('displayWidth counts wide chars as two', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('日本')).toBe(4);
    expect(displayWidth('a日b')).toBe(4);
  });

  test('charWidth handles control and wide code points', () => {
    expect(charWidth(0x41)).toBe(1);
    expect(charWidth(0x4e00)).toBe(2);
    expect(charWidth(0x09)).toBe(0);
  });

  test('wrapLine hard-wraps at width', () => {
    expect(wrapLine('abcdef', 3)).toEqual(['abc', 'def']);
    expect(wrapLine('abc', 10)).toEqual(['abc']);
    expect(wrapLine('', 5)).toEqual(['']);
  });

  test('wrapLine respects wide characters', () => {
    // Each CJK char is 2 wide, so width 4 fits exactly two per line.
    expect(wrapLine('日本語', 4)).toEqual(['日本', '語']);
  });

  test('expandTabs aligns to tab stops', () => {
    expect(expandTabs('a\tb')).toBe('a   b');
    expect(expandTabs('\tx')).toBe('    x');
    expect(expandTabs('no tabs')).toBe('no tabs');
  });
});

/* ------------------------------------------------------------------ */
/* Flattening                                                          */
/* ------------------------------------------------------------------ */

describe('flattenMessages', () => {
  test('emits a header per message and one line per text line', () => {
    const lines = flattenMessages([
      msg('m1', 'user', [{ type: 'text', text: 'hello\nworld' }]),
    ]);
    expect(lines[0]?.kind).toBe('header');
    expect(lines[0]?.text).toBe('user');
    expect(lines[1]?.text).toBe('hello');
    expect(lines[2]?.text).toBe('world');
    expect(lines[lines.length - 1]?.kind).toBe('blank');
  });

  test('renders tool calls with a compact input summary', () => {
    const lines = flattenMessages([
      msg('m1', 'assistant', [
        { type: 'tool_call', id: 'c1', name: 'edit', input: { path: 'a.ts', old: 'x' } },
      ]),
    ]);
    const call = lines.find((l) => l.kind === 'tool-call');
    expect(call?.text).toBe('edit(path=a.ts old=x)');
  });

  test('marks tool result errors', () => {
    const lines = flattenMessages([
      msg('m1', 'tool', [
        {
          type: 'tool_result',
          callId: 'c1',
          output: { text: 'boom' },
          isError: true,
        },
      ]),
    ]);
    const res = lines.find((l) => l.kind === 'tool-result');
    expect(res?.text).toBe('error: boom');
  });

  test('renders reasoning, patch, file and image parts', () => {
    const lines = flattenMessages([
      msg('m1', 'assistant', [
        { type: 'reasoning', text: 'thinking' },
        { type: 'patch', patchText: '+a\n-b' },
        { type: 'file', path: 'x.ts', mime: 'text/plain' },
        { type: 'image', mime: 'image/png' },
      ]),
    ]);
    expect(lines.some((l) => l.kind === 'reasoning' && l.text === 'thinking')).toBe(true);
    expect(lines.filter((l) => l.kind === 'patch').map((l) => l.text)).toEqual(['+a', '-b']);
    expect(lines.some((l) => l.kind === 'file' && l.text.includes('x.ts'))).toBe(true);
    expect(lines.some((l) => l.kind === 'image' && l.text.includes('image/png'))).toBe(true);
  });

  test('transcriptText joins wrapped lines', () => {
    const text = transcriptText([msg('m1', 'user', [{ type: 'text', text: 'abcdef' }])], 3);
    expect(text).toContain('abc');
    expect(text).toContain('def');
  });
});

/* ------------------------------------------------------------------ */
/* FindOverlay                                                         */
/* ------------------------------------------------------------------ */

describe('FindOverlay', () => {
  test('finds case-insensitive matches with display columns', () => {
    const f = new FindOverlay();
    f.setLines(['hello world', 'HELLO again']);
    const matches = f.search('hello');
    expect(matches.length).toBe(2);
    expect(matches[0]).toEqual({ line: 0, col: 0, len: 5 });
    expect(matches[1]).toEqual({ line: 1, col: 0, len: 5 });
  });

  test('finds multiple matches on one line', () => {
    const f = new FindOverlay();
    f.setLines(['aXaXa']);
    const matches = f.search('a');
    expect(matches.map((m) => m.col)).toEqual([0, 2, 4]);
  });

  test('navigation wraps around', () => {
    const f = new FindOverlay();
    f.setLines(['x', 'x', 'x']);
    f.open('x');
    expect(f.currentIndex()).toBe(0);
    expect(f.next()?.line).toBe(1);
    expect(f.next()?.line).toBe(2);
    expect(f.next()?.line).toBe(0);
    expect(f.prev()?.line).toBe(2);
  });

  test('status reports position and empty states', () => {
    const f = new FindOverlay();
    f.setLines(['abc']);
    f.open('b');
    expect(f.status()).toBe('find: b  1/1');
    f.search('zzz');
    expect(f.status()).toContain('no matches');
    f.close();
    expect(f.status()).toBe('');
  });

  test('onKey edits the query and navigates', () => {
    const f = new FindOverlay();
    f.setLines(['foo bar', 'foo baz']);
    f.open();
    f.onKey({ key: 'char', char: 'f', mods: [] });
    f.onKey({ key: 'char', char: 'o', mods: [] });
    expect(f.query()).toBe('fo');
    expect(f.matches().length).toBe(2);
    f.onKey({ key: 'enter', mods: [] });
    expect(f.currentIndex()).toBe(1);
    f.onKey({ key: 'p', mods: ['ctrl'] });
    expect(f.currentIndex()).toBe(0);
    f.onKey({ key: 'backspace', mods: [] });
    expect(f.query()).toBe('f');
    f.onKey({ key: 'esc', mods: [] });
    expect(f.isOpen()).toBe(false);
  });

  test('n is a query character until Enter commits the search', () => {
    const f = new FindOverlay();
    f.setLines(['needle', 'n']);
    f.open();
    f.onKey({ key: 'char', char: 'n', mods: [] });
    expect(f.query()).toBe('n');
    expect(f.isCommitted()).toBe(false);
    f.onKey({ key: 'enter', mods: [] });
    expect(f.isCommitted()).toBe(true);
    f.onKey({ key: 'n', mods: [] });
    expect(f.query()).toBe('n');
  });

  test('setLines re-runs an active search', () => {
    const f = new FindOverlay();
    f.setLines(['aaa']);
    f.open('a');
    expect(f.matches().length).toBe(3);
    f.setLines(['a']);
    expect(f.matches().length).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* TranscriptView                                                      */
/* ------------------------------------------------------------------ */

describe('TranscriptView', () => {
  function makeView() {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 20, h: 5 };
    view.setMessages([
      msg('m1', 'user', [{ type: 'text', text: 'hello there' }]),
      msg('m2', 'assistant', [{ type: 'text', text: 'hi back' }]),
    ]);
    return view;
  }

  test('toggle flips visibility and scrolls to bottom', () => {
    const view = makeView();
    expect(view.visible).toBe(false);
    expect(view.toggle()).toBe(true);
    expect(view.visible).toBe(true);
    expect(view.toggle()).toBe(false);
  });

  test('lines() wraps to the rect width', () => {
    const view = makeView();
    view.rect = { x: 0, y: 0, w: 5, h: 5 };
    const lines = view.lines();
    // Hard-wrapped at width 5: "hello there" becomes "hello" + " ther" + "e".
    expect(lines).toContain('hello');
    expect(lines.join('')).toContain('there');
  });

  test('renders headers and text into the buffer', () => {
    const view = makeView();
    view.rect = { x: 0, y: 0, w: 20, h: 10 };
    view.show();
    const buf = new FakeBuffer(20, 10);
    view.render(ctx(buf));
    const screen = buf.screen();
    expect(screen).toContain('user');
    expect(screen).toContain('assistant');
  });

  test('does not render when hidden', () => {
    const view = makeView();
    const buf = new FakeBuffer(20, 5);
    view.render(ctx(buf));
    expect(buf.screen().trim()).toBe('');
  });

  test('scrolls with keys and clamps at bounds', () => {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 10, h: 3 };
    const many: Message[] = [];
    for (let i = 0; i < 20; i++) {
      many.push(msg(`m${i}`, 'user', [{ type: 'text', text: `line ${i}` }]));
    }
    view.setMessages(many);
    view.show();
    view.scrollToTop();
    expect(view.scrollTopValue()).toBe(0);
    view.onKey({ key: 'down', mods: [] });
    expect(view.scrollTopValue()).toBe(1);
    view.onKey({ key: 'pageup', mods: [] });
    expect(view.scrollTopValue()).toBe(0);
    view.onKey({ key: 'end', mods: [] });
    expect(view.scrollTopValue()).toBeGreaterThan(0);
    view.onKey({ key: 'home', mods: [] });
    expect(view.scrollTopValue()).toBe(0);
  });

  test('esc hides the view', () => {
    const view = makeView();
    view.show();
    expect(view.onKey({ key: 'esc', mods: [] })).toBe(true);
    expect(view.visible).toBe(false);
  });

  test('ctrl+f opens find and typing filters', () => {
    const view = makeView();
    view.show();
    expect(view.onKey({ key: 'f', mods: ['ctrl'] })).toBe(true);
    expect(view.findOverlay().isOpen()).toBe(true);
    view.onKey({ key: 'char', char: 'h', mods: [] });
    expect(view.findOverlay().query()).toBe('h');
    expect(view.findOverlay().matches().length).toBeGreaterThan(0);
  });

  test('find navigation scrolls to the match', () => {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 10, h: 2 };
    const many: Message[] = [];
    for (let i = 0; i < 30; i++) {
      many.push(msg(`m${i}`, 'user', [{ type: 'text', text: i === 25 ? 'needle' : `filler ${i}` }]));
    }
    view.setMessages(many);
    view.show();
    view.scrollToTop();
    view.openFind('needle');
    const m = view.findOverlay().currentMatch();
    expect(m).not.toBeNull();
    expect(view.scrollTopValue()).toBeGreaterThan(0);
  });

  test('shift+n steps to the previous match', () => {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 20, h: 5 };
    view.setMessages([msg('m1', 'user', [{ type: 'text', text: 'x x x' }])]);
    view.show();
    view.openFind('x');
    expect(view.findOverlay().currentIndex()).toBe(0);
    // Commit the query with Enter; only then do n/N navigate matches.
    view.onKey({ key: 'enter', mods: [] });
    expect(view.findOverlay().currentIndex()).toBe(1);
    view.onKey({ key: 'n', mods: [] });
    expect(view.findOverlay().currentIndex()).toBe(2);
    view.onKey({ key: 'N', mods: ['shift'] });
    expect(view.findOverlay().currentIndex()).toBe(1);
  });

  test('find highlights matches in the buffer', () => {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 20, h: 5 };
    view.setMessages([msg('m1', 'user', [{ type: 'text', text: 'find me here' }])]);
    view.show();
    view.openFind('me');
    const buf = new FakeBuffer(20, 5);
    view.render(ctx(buf));
    // The matched cells should carry a highlight background.
    let highlighted = 0;
    for (const row of buf.cells) {
      for (const cell of row) {
        if (cell.style.bg === 'ansi6' || cell.style.bg === 'ansi3') highlighted++;
      }
    }
    expect(highlighted).toBeGreaterThanOrEqual(2);
  });

  test('find bar renders on the last row', () => {
    const view = makeView();
    view.show();
    view.openFind('hi');
    const buf = new FakeBuffer(20, 5);
    view.render(ctx(buf));
    expect(buf.line(4)).toContain('find:');
  });

  test('hides reasoning and tools when configured', () => {
    const view = new TranscriptView({ showReasoning: false, showTools: false });
    view.rect = { x: 0, y: 0, w: 40, h: 10 };
    view.setMessages([
      msg('m1', 'assistant', [
        { type: 'reasoning', text: 'secret thoughts' },
        { type: 'tool_call', id: 'c1', name: 'read', input: { path: 'a' } },
        { type: 'text', text: 'visible' },
      ]),
    ]);
    const lines = view.lines();
    expect(lines.some((l) => l.includes('secret thoughts'))).toBe(false);
    expect(lines.some((l) => l.includes('read('))).toBe(false);
    expect(lines.some((l) => l.includes('visible'))).toBe(true);
  });

  test('append and update keep messages in sync', () => {
    const view = makeView();
    view.append(msg('m3', 'user', [{ type: 'text', text: 'third' }]));
    expect(view.messages().length).toBe(3);
    view.update(msg('m3', 'user', [{ type: 'text', text: 'third edited' }]));
    expect(view.messages().length).toBe(3);
    expect(view.lines().some((l) => l.includes('third edited'))).toBe(true);
  });

  test('scrollbar appears when content overflows', () => {
    const view = new TranscriptView();
    view.rect = { x: 0, y: 0, w: 10, h: 3 };
    const many: Message[] = [];
    for (let i = 0; i < 20; i++) {
      many.push(msg(`m${i}`, 'user', [{ type: 'text', text: `line ${i}` }]));
    }
    view.setMessages(many);
    view.show();
    const buf = new FakeBuffer(10, 3);
    view.render(ctx(buf));
    const col = buf.cells.map((row) => row[9]?.ch).join('');
    expect(col.includes('█') || col.includes('│')).toBe(true);
  });
});
