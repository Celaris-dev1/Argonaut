import { describe, expect, test } from 'bun:test';
import { codePointWidth, stringWidth, stripAnsi, wrapText } from '../src/tui/layout';

/* ------------------------------------------------------------------ */
/* Deterministic PRNG for property tests                               */
/* ------------------------------------------------------------------ */

/** mulberry32 — tiny, deterministic, seedable. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  'a',
  'b',
  'Z',
  '0',
  ' ',
  ' ',
  '\t',
  'é', // combining-capable base
  '\u0301', // combining acute (zero width)
  '中', // wide
  '文', // wide
  'ｱ', // halfwidth katakana (narrow)
  '😀', // emoji (wide)
  '\u200b', // zero width space
  '\u200d', // ZWJ
  '\x1b[31m', // SGR red
  '\x1b[0m', // SGR reset
  '\x1b[1;4m', // SGR bold+underline
  '\x1b]8;;http://x\x07', // OSC 8 hyperlink open
  '\x1b]8;;\x07', // OSC 8 close
];

function randomString(r: () => number, maxLen: number): string {
  const n = Math.floor(r() * maxLen);
  let s = '';
  for (let i = 0; i < n; i++) {
    s += ALPHABET[Math.floor(r() * ALPHABET.length)]!;
  }
  return s;
}

/** Remove all whitespace so we can compare text content across wraps. */
function squash(s: string): string {
  return stripAnsi(s).replace(/\s+/g, '');
}

/* ------------------------------------------------------------------ */
/* stringWidth                                                         */
/* ------------------------------------------------------------------ */

describe('stringWidth', () => {
  test('ASCII is one cell per character', () => {
    expect(stringWidth('hello')).toBe(5);
    expect(stringWidth('')).toBe(0);
    expect(stringWidth('a b')).toBe(3);
  });

  test('wide characters occupy two cells', () => {
    expect(stringWidth('中')).toBe(2);
    expect(stringWidth('中文')).toBe(4);
    expect(stringWidth('a中b')).toBe(4);
    expect(stringWidth('😀')).toBe(2);
  });

  test('zero-width characters occupy no cells', () => {
    expect(stringWidth('\u200b')).toBe(0);
    expect(stringWidth('\u200d')).toBe(0);
    expect(stringWidth('a\u0301')).toBe(1); // a + combining acute
    expect(stringWidth('\ufe0f')).toBe(0); // variation selector
  });

  test('ANSI escapes are zero width', () => {
    expect(stringWidth('\x1b[31mred\x1b[0m')).toBe(3);
    expect(stringWidth('\x1b[1;4mbold\x1b[0m')).toBe(4);
    expect(stringWidth('\x1b]8;;http://example.com\x07link\x1b]8;;\x07')).toBe(4);
  });

  test('control characters are zero width', () => {
    expect(stringWidth('\x00\x01\x02')).toBe(0);
  });

  test('codePointWidth agrees with stringWidth for single code points', () => {
    for (const ch of ['a', '中', '😀', '\u200b', '\u0301', 'ｱ']) {
      expect(codePointWidth(ch.codePointAt(0)!)).toBe(stringWidth(ch));
    }
  });

  test('stripping ANSI does not change width', () => {
    const r = rng(1234);
    for (let i = 0; i < 200; i++) {
      const s = randomString(r, 40);
      expect(stringWidth(stripAnsi(s))).toBe(stringWidth(s));
    }
  });
});

/* ------------------------------------------------------------------ */
/* stripAnsi                                                           */
/* ------------------------------------------------------------------ */

describe('stripAnsi', () => {
  test('removes SGR and OSC sequences', () => {
    expect(stripAnsi('\x1b[31mhi\x1b[0m')).toBe('hi');
    expect(stripAnsi('\x1b]8;;http://x\x07y\x1b]8;;\x07')).toBe('y');
  });

  test('leaves plain text untouched', () => {
    expect(stripAnsi('plain text')).toBe('plain text');
  });

  test('is idempotent', () => {
    const r = rng(99);
    for (let i = 0; i < 100; i++) {
      const s = randomString(r, 30);
      const once = stripAnsi(s);
      expect(stripAnsi(once)).toBe(once);
    }
  });
});

/* ------------------------------------------------------------------ */
/* wrapText — concrete cases                                           */
/* ------------------------------------------------------------------ */

describe('wrapText basics', () => {
  test('short text is a single line', () => {
    expect(wrapText('hello', 10)).toEqual(['hello']);
  });

  test('empty string yields one empty line', () => {
    expect(wrapText('', 10)).toEqual(['']);
  });

  test('breaks on spaces', () => {
    expect(wrapText('the quick brown fox', 10)).toEqual(['the quick', 'brown fox']);
  });

  test('preserves explicit newlines', () => {
    expect(wrapText('a\nb\nc', 10)).toEqual(['a', 'b', 'c']);
  });

  test('hard-breaks a word longer than the width', () => {
    expect(wrapText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });

  test('drops trailing whitespace at a soft break', () => {
    expect(wrapText('ab   cd', 3)).toEqual(['ab', 'cd']);
  });

  test('width <= 0 returns input split on newlines', () => {
    expect(wrapText('a b\nc d', 0)).toEqual(['a b', 'c d']);
    expect(wrapText('a b', -1)).toEqual(['a b']);
  });
});

describe('wrapText wide characters', () => {
  test('does not split a wide character across lines', () => {
    // width 3: "中" (2) fits, next "文" (2) would overflow -> new line.
    expect(wrapText('中文', 3)).toEqual(['中', '文']);
  });

  test('packs wide characters when they fit', () => {
    expect(wrapText('中文', 4)).toEqual(['中文']);
  });

  test('mixed narrow and wide', () => {
    const lines = wrapText('a中b文c', 3);
    for (const line of lines) {
      expect(stringWidth(line)).toBeLessThanOrEqual(3);
    }
    expect(squash(lines.join(''))).toBe('a中b文c');
  });

  test('emoji are treated as wide', () => {
    expect(wrapText('😀😀', 2)).toEqual(['😀', '😀']);
  });
});

describe('wrapText ANSI safety', () => {
  test('keeps escapes and measures visible width only', () => {
    const lines = wrapText('\x1b[31mred\x1b[0m text', 4);
    expect(lines).toEqual(['\x1b[31mred\x1b[0m', 'text']);
  });

  test('re-emits active SGR on continuation lines', () => {
    const lines = wrapText('\x1b[31mabcdef\x1b[0m', 3);
    // Every line should begin with the active red escape.
    for (const line of lines) {
      expect(line.startsWith('\x1b[31m')).toBe(true);
    }
    expect(lines.map(stripAnsi)).toEqual(['abc', 'def']);
  });

  test('reset clears the carried state', () => {
    const lines = wrapText('\x1b[31mab\x1b[0mcd', 2);
    expect(lines.map(stripAnsi)).toEqual(['ab', 'cd']);
    // Second line should not carry red.
    expect(lines[1]!.startsWith('\x1b[31m')).toBe(false);
  });

  test('OSC hyperlinks survive wrapping', () => {
    const s = '\x1b]8;;http://x\x07link text\x1b]8;;\x07';
    const lines = wrapText(s, 4);
    expect(squash(lines.join(''))).toBe('linktext');
    expect(lines.join('')).toContain('\x1b]8;;http://x\x07');
  });
});

/* ------------------------------------------------------------------ */
/* Property tests                                                      */
/* ------------------------------------------------------------------ */

describe('wrapText properties', () => {
  test('every line fits within the width (width >= 2)', () => {
    const r = rng(42);
    for (let iter = 0; iter < 300; iter++) {
      const s = randomString(r, 60);
      const width = 2 + Math.floor(r() * 20);
      const lines = wrapText(s, width);
      for (const line of lines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test('text content is preserved (whitespace-insensitive)', () => {
    const r = rng(7);
    for (let iter = 0; iter < 300; iter++) {
      const s = randomString(r, 60);
      const width = 1 + Math.floor(r() * 20);
      const lines = wrapText(s, width);
      expect(squash(lines.join(''))).toBe(squash(s));
    }
  });

  test('ANSI escapes are preserved', () => {
    const r = rng(2024);
    for (let iter = 0; iter < 200; iter++) {
      const s = randomString(r, 50);
      const width = 2 + Math.floor(r() * 15);
      const joined = wrapText(s, width).join('');
      // Every escape sequence present in the input appears in the output.
      const escapes = s.match(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g) ?? [];
      for (const esc of escapes) {
        expect(joined).toContain(esc);
      }
    }
  });

  test('wrapping is stable: re-wrapping each line at the same width is a no-op', () => {
    const r = rng(555);
    for (let iter = 0; iter < 200; iter++) {
      const s = randomString(r, 40);
      const width = 2 + Math.floor(r() * 12);
      const lines = wrapText(s, width);
      const rewrapped = lines.flatMap((l) => wrapText(l, width));
      expect(rewrapped).toEqual(lines);
    }
  });

  test('no line exceeds width for pure ASCII', () => {
    const r = rng(31337);
    for (let iter = 0; iter < 200; iter++) {
      let s = '';
      const n = Math.floor(r() * 80);
      for (let i = 0; i < n; i++) {
        s += String.fromCharCode(97 + Math.floor(r() * 26));
        if (r() < 0.15) s += ' ';
      }
      const width = 1 + Math.floor(r() * 30);
      for (const line of wrapText(s, width)) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    }
  });

  test('stringWidth of each line equals its visible length', () => {
    const r = rng(808);
    for (let iter = 0; iter < 200; iter++) {
      const s = randomString(r, 40);
      const width = 2 + Math.floor(r() * 15);
      for (const line of wrapText(s, width)) {
        expect(stringWidth(line)).toBe(stripAnsi(line).length === 0 ? 0 : stringWidth(stripAnsi(line)));
      }
    }
  });
});
