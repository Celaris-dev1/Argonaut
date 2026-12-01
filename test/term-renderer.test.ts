// term-renderer tests: diff minimality, 60fps coalescing, toAnsi snapshots.
import { describe, test, expect } from 'bun:test';
import { Renderer } from '../src/tui/term/renderer.ts';
import type { CellBuffer, Style } from '../src/tui/term/buffer.ts';
import type { RawTerm } from '../src/tui/term/raw.ts';
import type { TermCaps } from '../src/tui/term/caps.ts';

const caps: TermCaps = { trueColor: true, color256: true, images: 'none', osc8: true, mouse: false, screenReader: false };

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

function plainAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '');
}

describe('Renderer.toAnsi', () => {
  test('full frame renders text at correct positions', () => {
    const buf = new FakeBuffer(10, 3);
    buf.text(0, 0, 'hello');
    buf.text(2, 2, 'world');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const ansi = r.toAnsi(buf as unknown as CellBuffer);
    const lines = plainAnsi(ansi).split('\x1b');
    // reconstruct by simulating cursor moves
    const screen: string[][] = Array.from({ length: 3 }, () => Array(10).fill(' '));
    const re = /\x1b\[(\d+);(\d+)H/g;
    let last = 0;
    let m: RegExpExecArray | null;
    const flat = ansi;
    while ((m = re.exec(flat))) {
      const y = parseInt(m[1]!) - 1;
      const x = parseInt(m[2]!) - 1;
      // text until next escape
      let end = flat.indexOf('\x1b', m.index + m[0].length);
      if (end === -1) end = flat.length;
      const text = flat.slice(m.index + m[0].length, end).replace(/\x1b\[[0-9;]*m/g, '');
      for (let i = 0; i < text.length; i++) screen[y]![x + i] = text[i]!;
      last = end;
    }
    void last;
    expect(screen[0]!.slice(0, 5).join('')).toBe('hello');
    expect(screen[2]!.slice(2, 7).join('')).toBe('world');
  });

  test('applies SGR styles for fg/bg/bold', () => {
    const buf = new FakeBuffer(5, 1);
    buf.text(0, 0, 'abc', { fg: '#ff0000', bold: true });
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    const ansi = r.toAnsi(buf as unknown as CellBuffer);
    expect(ansi).toContain('\x1b[1m');
    expect(ansi).toContain('\x1b[38;2;255;0;0m');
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
});

describe('Renderer.frame diff minimality', () => {
  test('unchanged buffer emits nothing', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'stable');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    r.frame(buf as unknown as CellBuffer);
    const first = term.output;
    expect(first).toContain('stable');
    term.output = '';
    r.frame(buf as unknown as CellBuffer);
    expect(term.output).toBe('');
  });

  test('single cell change emits only that cell', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'stable');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    r.frame(buf as unknown as CellBuffer);
    term.output = '';
    buf.set(3, 2, 'Z');
    r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(plainAnsi(out)).toBe('Z');
    expect(out).toContain('\x1b[3;4H'); // row 3, col 4 (1-based)
    expect(out).not.toContain('stable');
  });

  test('contiguous changed run is emitted as one cursor move + one text run', () => {
    const buf = new FakeBuffer(20, 5);
    buf.text(0, 0, 'aaaaaaaaaaaaaaaaaaaa');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    r.frame(buf as unknown as CellBuffer);
    term.output = '';
    buf.text(5, 0, 'bbbbb');
    r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(plainAnsi(out)).toBe('bbbbb');
    expect(out.match(/\x1b\[\d+;\d+H/g)).toHaveLength(1);
  });

  test('style change alone re-emits affected cells', () => {
    const buf = new FakeBuffer(10, 1);
    buf.text(0, 0, 'abcde');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    r.frame(buf as unknown as CellBuffer);
    term.output = '';
    buf.set(2, 0, 'c', { bold: true });
    r.frame(buf as unknown as CellBuffer);
    const out = term.output;
    expect(out).toContain('\x1b[1m');
    expect(plainAnsi(out)).toBe('c');
  });

  test('resize triggers full repaint', () => {
    const buf = new FakeBuffer(10, 2);
    buf.text(0, 0, 'hi');
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps);
    r.frame(buf as unknown as CellBuffer);
    term.output = '';
    const buf2 = new FakeBuffer(8, 2);
    buf2.text(0, 0, 'hi');
    r.frame(buf2 as unknown as CellBuffer);
    expect(term.output).toContain('\x1b[2J');
    expect(term.output).toContain('hi');
  });
});

describe('Renderer 60fps coalescing', () => {
  test('frames within 16ms are coalesced into one write', () => {
    let now = 0;
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps, {
      now: () => now,
      schedule: (fn, ms) => scheduled.push({ fn, ms }),
    });
    buf.text(0, 0, 'one');
    r.frame(buf as unknown as CellBuffer);
    const firstLen = term.output.length;
    expect(firstLen).toBeGreaterThan(0);
    // second frame 5ms later -> coalesced
    now = 5;
    buf.text(0, 0, 'two');
    r.frame(buf as unknown as CellBuffer);
    expect(term.output.length).toBe(firstLen); // nothing written yet
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.ms).toBeCloseTo(16 - 5, 0);
    // fire timer
    now = 20;
    scheduled[0]!.fn();
    expect(term.output).toContain('two');
    expect(term.output).not.toContain('one');
  });

  test('flush() emits pending frame immediately', () => {
    let now = 0;
    const scheduled: Array<{ fn: () => void }> = [];
    const buf = new FakeBuffer(10, 2);
    const term = new FakeTerm();
    const r = new Renderer(term as unknown as RawTerm, caps, {
      now: () => now,
      schedule: (fn) => scheduled.push({ fn }),
    });
    r.frame(buf as unknown as CellBuffer);
    now = 1;
    buf.text(0, 0, 'later');
    r.frame(buf as unknown as CellBuffer);
    r.flush();
    expect(term.output).toContain('later');
  });
});
