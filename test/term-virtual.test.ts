// term-virtual: in-memory terminal used to drive the TUI in tests.
import { describe, test, expect } from 'bun:test';
import { VirtualTerm } from '../src/tui/term/virtual.ts';
import { CellBuffer } from '../src/tui/term/buffer.ts';
import { Renderer } from '../src/tui/term/renderer.ts';
import { KeyParser, keyId } from '../src/tui/term/keys.ts';
import type { TermCaps } from '../src/tui/term/caps.ts';

/** Capture the bytes the app would receive from the tty. */
function capture(t: VirtualTerm): string[] {
  const got: string[] = [];
  t.onData((d) => got.push(new TextDecoder().decode(d)));
  return got;
}

const caps: TermCaps = {
  trueColor: true,
  color256: true,
  images: 'none',
  osc8: true,
  mouse: false,
  screenReader: false,
};

describe('VirtualTerm input', () => {
  test('feedKey sends the bytes a tty would for named and control keys', () => {
    const t = new VirtualTerm();
    const got = capture(t);
    t.feedKey('enter');
    t.feedKey('ctrl+x');
    t.feedKey('alt+t');
    t.feedKey('shift+tab');
    t.feedKey('up');
    expect(got).toEqual(['\r', '\x18', '\x1bt', '\x1b[Z', '\x1b[A']);
  });

  test('feedKey output decodes back to the same key id through KeyParser', () => {
    const t = new VirtualTerm();
    const parser = new KeyParser();
    const ids: string[] = [];
    t.onData((d) => {
      for (const e of parser.push(d)) ids.push(keyId(e));
    });
    t.feedKey('ctrl+x');
    t.feedKey('alt+t');
    t.feedKey('shift+tab');
    expect(ids).toEqual(['ctrl+x', 'alt+t', 'shift+tab']);
  });

  test('feedText sends typed characters', () => {
    const t = new VirtualTerm();
    const got = capture(t);
    t.feedText('héllo');
    expect(got).toEqual(['héllo']);
  });

  test('paste wraps text in bracketed-paste markers', () => {
    const t = new VirtualTerm();
    const got = capture(t);
    t.paste('a\nb');
    expect(got).toEqual(['\x1b[200~a\nb\x1b[201~']);
  });

  test('an unknown key id is rejected', () => {
    const t = new VirtualTerm();
    expect(() => t.feedKey('hyper+nonsense')).toThrow(/unknown key/);
  });

  test('unsubscribe stops delivery', () => {
    const t = new VirtualTerm();
    let calls = 0;
    const off = t.onData(() => calls++);
    off();
    t.feedText('x');
    expect(calls).toBe(0);
  });

  test('reports a tty and its size', () => {
    const t = new VirtualTerm(40, 12);
    expect(t.isTty()).toBe(true);
    expect(t.size()).toEqual({ cols: 40, rows: 12 });
  });
});

describe('VirtualTerm screen', () => {
  test('plain text and newlines land on the screen', () => {
    const t = new VirtualTerm(10, 3);
    t.write('hello\r\nworld');
    expect(t.text()).toBe('hello\nworld\n');
  });

  test('cursor positioning and erase-line update the right cells', () => {
    const t = new VirtualTerm(6, 2);
    t.write('aaaaaa\x1b[2;3Hxy\x1b[2K');
    expect(t.text()).toBe('aaaaaa\n');
    t.write('\x1b[1;1HZ');
    expect(t.text()).toBe('Zaaaaa\n');
  });

  test('clear screen erases everything', () => {
    const t = new VirtualTerm(4, 2);
    t.write('abcd');
    t.write('\x1b[2J');
    expect(t.text()).toBe('\n');
  });

  test('SGR, OSC hyperlinks and unknown sequences do not appear as text', () => {
    const t = new VirtualTerm(20, 1);
    t.write('\x1b[1;31mred\x1b[0m \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ \x1b[?25l');
    expect(t.text()).toBe('red link');
  });

  test('wide characters take two columns on screen', () => {
    const t = new VirtualTerm(6, 1);
    t.write('日本');
    expect(t.text()).toBe('日本');
  });

  test('each write is recorded as one frame', () => {
    const t = new VirtualTerm(5, 1);
    t.write('ab');
    t.write('c');
    expect(t.frames()).toEqual(['ab', 'abc']);
  });

  test('resize clears the screen and notifies listeners', () => {
    const t = new VirtualTerm(4, 2);
    t.write('abcd');
    const seen: Array<{ cols: number; rows: number }> = [];
    t.onResize((s) => seen.push(s));
    t.resize(8, 3);
    expect(seen).toEqual([{ cols: 8, rows: 3 }]);
    expect(t.size()).toEqual({ cols: 8, rows: 3 });
    expect(t.text()).toBe('\n\n');
  });

  test('renders a CellBuffer through the real Renderer', () => {
    const t = new VirtualTerm(8, 2);
    const buf = new CellBuffer(8, 2);
    buf.text(0, 0, 'hello');
    buf.text(0, 1, '日x');
    t.write(new Renderer(t as never, caps).toAnsi(buf));
    expect(t.text()).toBe('hello\n日x');
  });
});
