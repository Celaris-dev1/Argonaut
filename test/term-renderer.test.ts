// term-renderer tests: diff minimality, 60fps coalescing, toAnsi snapshots.
import { describe, test, expect } from 'bun:test';
import { Renderer } from '../src/tui/term/renderer.ts';
import type { CellBuffer, Style } from '../src/tui/term/buffer.ts';
import type { RawTerm } from '../src/tui/term/raw.ts';
import type { TermCaps } from '../src/tui/term/caps.ts';

const caps: TermCaps = {
  trueColor: true,
  color256: true,
  images: 'none',
  osc8: true,
  mouse: false,
  screenReader: false,
};

/** Minimal CellBuffer double matching the contract surface. */
class FakeBuffer {
  cols: number;
  rows: number;
  cells: { ch: string; style?: Style; wide?: boolean }[];
  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: cols * rows }, () => ({ ch: ' ' }));
  }
  set(x: number, y: number, ch: string, style?: Style) {
    this.cells[y * this.cols + x] = { ch, style };
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style) {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++)
        if (i < this.cols && j < this.rows) this.cells[j * this.cols + i] = { ch, style };
  }
  text(x: number, y: number, s: string, style?: Style) {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i]!, style);
  }
  clear(style?: Style) {
    this.cells = Array.from({ length: this.cols * this.rows }, () => ({ ch: ' ', style }));
  }
}

class FakeTerm implements Pick<RawTerm, 'write'> {
  output = '';
  write(s: string) {
    this.output += s;
  }
}

/** Strip all ANSI sequences, leaving only printable text. */
function plainAnsi(s: string): string {
  return s
    .replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

/** Display width of a single code point (wide CJK = 2). */
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Tiny ANSI screen interpreter: cursor moves + SGR + text. */
function renderScreen(ansi: string, cols: number, rows: number): string[] {
  const screen: string[][] = Array.from({ length: rows }, () => Array(cols).fill(' '));
  let cx = 0;
  let cy = 0;
  let i = 0;
  while (i < ansi.length) {
    if (ansi[i] === '\x1b') {
      if (ansi[i + 1] === '[') {
        const hEnd = ansi.indexOf('H', i);
        const mEnd = ansi.indexOf('m', i);
        if (hEnd !== -1 && (mEnd === -1 || hEnd < mEnd)) {
          const body = ansi.slice(i + 2, hEnd);
          const [r, c] = body.split(';').map((n) => parseInt(n, 10));
          cy = (r ?? 1) - 1;
          cx = (c ?? 1) - 1;
          i = hEnd + 1;
          continue;
        }
        if (mEnd !== -1) {
          i = mEnd + 1;
          continue;
        }
        i += 2;
        continue;
      }
      if (ansi[i + 1] === ']') {
        const end = ansi.indexOf('\x1b\\', i);
        i = end === -1 ? ansi.length : end + 2;
        continue;
      }
      i += 2;
      continue;
    }
    const ch = ansi[i]!;
    if (ch === '\n') {
      cy++;
      cx = 0;
    } else if (cy >= 0 && cy < rows && cx >= 0 && cx < cols) {
      screen[cy]![cx] = ch;
      cx += charWidth(ch);
    }
    i++;
  }
  return screen.map((r) => r.join(''));
}

/** Renderer with a controllable clock that always allows immediate frames. */
function makeRenderer(term: FakeTerm) {
  let now = 0;
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const r = new Renderer(term as unknown as RawTerm, caps, {
    now: () => now,
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
  });
  return {
    r,
    scheduled,
    advance(ms: number) {
      now += ms;
    },
    setNow(v: number) {
      now = v;
    },
    get now() {
      return now;
    },
  };
}

describe('Renderer.toAnsi', () => {
  test('full frame renders text at correct positions', () => {
    const buf = new FakeBuffer(10, 3);
    buf.text(0, 0, 'hello');
    buf.text(2, 2, 'world');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const screen = renderScreen(r.toAnsi(buf as unknown as CellBuffer), 10, 3);
    expect(screen[0]!.slice(0, 5)).toBe('hello');
    expect(screen[2]!.slice(2, 7)).toBe('world');
  });

  test('applies SGR styles for fg/bg/bold', () => {
    const buf = new FakeBuffer(5, 1);
    buf.text(0, 0, 'abc', { fg: '#ff0000', bold: true });
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const ansi = r.toAnsi(buf as unknown as CellBuffer);
    expect(ansi).toContain('\x1b[1;38;2;255;0;0m');
    expect(ansi).toContain('abc');
  });

  test('256-color fallback when trueColor off', () => {
    const buf = new FakeBuffer(5, 1);
    buf.text(0, 0, 'x', { fg: '#ff0000' });
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, { ...caps, trueColor: false });
    const ansi = r.toAnsi(buf as unknown as CellBuffer);
    expect(ansi).toContain('\x1b[38;5;');
    expect(ansi).not.toContain('38;2;');
  });

  test('ansiN colors map to base SGR codes', () => {
    const buf = new FakeBuffer(5, 1);
    buf.text(0, 0, 'x', { fg: 'ansi1' });
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    expect(r.toAnsi(buf as unknown as CellBuffer)).toContain('\x1b[31m');
  });

  test('wide-char continuation cells are not double-emitted', () => {
    const buf = new FakeBuffer(6, 1);
    buf.cells[0] = { ch: '世', wide: true };
    buf.cells[1] = { ch: ' ' }; // continuation column
    buf.set(2, 0, 'x');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const screen = renderScreen(r.toAnsi(buf as unknown as CellBuffer), 6, 1);
    expect(screen[0]!.slice(0, 3)).toBe('世 x');
  });

  test('OSC8 links wrap linked text', () => {
    const buf = new FakeBuffer(10, 1);
    buf.text(0, 0, 'link', { link: 'https://example.com' });
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const ansi = r.toAnsi(buf as unknown as CellBuffer);
    expect(ansi).toContain('\x1b]8;;https://example.com\x1b\\');
    expect(ansi).toContain('link');
  });
});

describe('Renderer buffer interop', () => {
  test('works with a buffer exposing only get(x,y)', () => {
    const cells = Array.from({ length: 12 }, () => ({ ch: ' ' }));
    cells[0] = { ch: 'g' };
    const buf = {
      cols: 4,
      rows: 3,
      get(x: number, y: number) {
        return cells[y * 4 + x];
      },
    };
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const screen = renderScreen(r.toAnsi(buf as unknown as CellBuffer), 4, 3);
    expect(screen[0]!.slice(0, 1)).toBe('g');
  });

  test('works with a buffer whose cell store has an unknown field name', () => {
    const store = Array.from({ length: 6 }, () => ({ ch: ' ' }));
    store[2] = { ch: 'q' };
    const buf = { cols: 3, rows: 2, mysteryStore: store };
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const screen = renderScreen(r.toAnsi(buf as unknown as CellBuffer), 3, 2);
    expect(screen[0]!.slice(0, 3)).toBe('  q');
  });
});

describe('Renderer.frame diff minimality', () => {
  test('unchanged buffer emits nothing', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'stable');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    expect(term.output).toContain('stable');
    term.output = '';
    h.advance(100);
    h.r.frame(buf as unknown as CellBuffer);
    expect(term.output).toBe('');
  });

  test('single cell change emits only that cell', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'stable');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.set(3, 2, 'Z');
    h.r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(plainAnsi(out)).toBe('Z');
    expect(out).toContain('\x1b[3;4H'); // row 3, col 4 (1-based)
    expect(out).not.toContain('stable');
  });

  test('contiguous changed run is emitted as one cursor move + one text run', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'aaaaaaaaaaaaaaaaaaaa');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.text(5, 0, 'bbbbb');
    h.r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(plainAnsi(out)).toBe('bbbbb');
    expect(out.match(/\x1b\[\d+;\d+H/g)).toHaveLength(1);
  });

  test('style change alone re-emits affected cells', () => {
    const buf = new FakeBuffer(10, 1);
    buf.text(0, 0, 'abcde');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.set(2, 0, 'c', { bold: true });
    h.r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(out).toContain('\x1b[1m');
    expect(plainAnsi(out)).toBe('c');
  });

  test('two disjoint changes use two cursor moves', () => {
    const buf = new FakeBuffer(20, 1);
    buf.text(0, 0, 'a'.repeat(20));
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.set(1, 0, 'X');
    buf.set(15, 0, 'Y');
    h.r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(plainAnsi(out)).toBe('XY');
    expect(out.match(/\x1b\[\d+;\d+H/g)).toHaveLength(2);
  });

  test('wide-char change emits the lead cell once', () => {
    const buf = new FakeBuffer(8, 1);
    buf.cells[0] = { ch: 'a', wide: true };
    buf.cells[1] = { ch: ' ' };
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.cells[0] = { ch: '世', wide: true };
    h.r.frame(buf as unknown as CellBuffer);
    expect(plainAnsi(term.output)).toBe('世');
  });

  test('change in a wide-char continuation repaints from the lead cell', () => {
    const buf = new FakeBuffer(8, 1);
    buf.cells[0] = { ch: '世', wide: true };
    buf.cells[1] = { ch: ' ' };
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    // narrow char now occupies the lead column; continuation column becomes 'z'
    buf.cells[0] = { ch: 'a' };
    buf.cells[1] = { ch: 'z' };
    h.r.frame(buf as unknown as CellBuffer);
    expect(plainAnsi(term.output)).toBe('az');
    expect(term.output).toContain('\x1b[1;1H');
  });

  test('link change re-emits the cell with OSC8', () => {
    const buf = new FakeBuffer(10, 1);
    buf.text(0, 0, 'go');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    buf.set(0, 0, 'g', { link: 'https://x.dev' });
    h.r.frame(buf as unknown as CellBuffer);
    expect(term.output).toContain('\x1b]8;;https://x.dev\x1b\\');
    expect(plainAnsi(term.output)).toBe('g');
  });

  test('resize triggers full repaint', () => {
    const buf = new FakeBuffer(10, 2);
    buf.text(0, 0, 'hi');
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    term.output = '';
    h.advance(100);
    const buf2 = new FakeBuffer(8, 2);
    buf2.text(0, 0, 'hi');
    h.r.frame(buf2 as unknown as CellBuffer);
    expect(term.output).toContain('\x1b[2J');
    expect(term.output).toContain('hi');
  });
});

describe('Renderer 60fps coalescing', () => {
  test('frames within 16ms are coalesced into one write', () => {
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const h = makeRenderer(term);
    buf.text(0, 0, 'one');
    h.r.frame(buf as unknown as CellBuffer);
    const firstLen = term.output.length;
    expect(firstLen).toBeGreaterThan(0);
    // second frame 5ms later -> coalesced
    h.advance(5);
    buf.text(0, 0, 'two');
    h.r.frame(buf as unknown as CellBuffer);
    expect(term.output.length).toBe(firstLen); // nothing written yet
    expect(h.scheduled).toHaveLength(1);
    expect(h.scheduled[0]!.ms).toBeGreaterThan(0);
    expect(h.scheduled[0]!.ms).toBeLessThanOrEqual(1000 / 60);
    // fire timer
    h.advance(20);
    h.scheduled[0]!.fn();
    const diff = term.output.slice(firstLen);
    expect(diff).toContain('two');
    expect(diff).not.toContain('one');
  });

  test('multiple coalesced frames only schedule one timer', () => {
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    const firstLen = term.output.length;
    h.advance(2);
    buf.text(0, 0, 'a');
    h.r.frame(buf as unknown as CellBuffer);
    h.advance(2);
    buf.text(0, 0, 'b');
    h.r.frame(buf as unknown as CellBuffer);
    h.advance(2);
    buf.text(0, 0, 'c');
    h.r.frame(buf as unknown as CellBuffer);
    expect(h.scheduled).toHaveLength(1);
    h.advance(20);
    h.scheduled[0]!.fn();
    const diff = term.output.slice(firstLen);
    expect(diff).toContain('c');
    expect(diff).not.toContain('a');
  });

  test('flush() emits pending frame immediately', () => {
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    h.advance(1);
    buf.text(0, 0, 'later');
    h.r.frame(buf as unknown as CellBuffer);
    h.r.flush();
    expect(term.output).toContain('later');
  });

  test('frame after interval elapses is emitted immediately', () => {
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const h = makeRenderer(term);
    h.r.frame(buf as unknown as CellBuffer);
    const firstLen = term.output.length;
    h.advance(20);
    buf.text(0, 0, 'now');
    h.r.frame(buf as unknown as CellBuffer);
    expect(term.output.length).toBeGreaterThan(firstLen);
    expect(term.output).toContain('now');
    expect(h.scheduled).toHaveLength(0);
  });
});
