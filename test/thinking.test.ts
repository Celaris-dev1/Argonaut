import { describe, expect, test } from 'bun:test';
import {
  ThinkingBlock,
  effortBadge,
  normalizeEffort,
  wrapPlain,
  type RenderCtx,
  type Theme,
} from '../src/tui/components/thinking.ts';

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    thinking: '#9b9bff',
  },
};

/** Minimal in-memory cell buffer capturing text calls for assertions. */
class FakeBuf {
  lines = new Map<number, string>();
  fill(_x: number, _y: number, w: number, h: number, ch: string): void {
    for (let r = 0; r < h; r++) {
      const y = _y + r;
      if (!this.lines.has(y)) this.lines.set(y, ch.repeat(w));
    }
  }
  text(x: number, y: number, s: string): void {
    const prev = this.lines.get(y) ?? '';
    const padded = prev.length < x ? prev + ' '.repeat(x - prev.length) : prev;
    this.lines.set(y, padded.slice(0, x) + s + padded.slice(x + s.length));
  }
  line(y: number): string {
    return (this.lines.get(y) ?? '').trimEnd();
  }
}

function ctx(buf: FakeBuf): RenderCtx {
  return { buf: buf as never, theme, focused: false, now: 0 };
}

describe('effortBadge', () => {
  test('glyph count scales with effort and label is present (a11y)', () => {
    expect(effortBadge('low')).toBe('· low');
    expect(effortBadge('medium')).toBe('·· medium');
    expect(effortBadge('high')).toBe('··· high');
    expect(effortBadge('max')).toBe('···· max');
  });

  test('normalizeEffort falls back to medium for unknown values', () => {
    expect(normalizeEffort('high')).toBe('high');
    expect(normalizeEffort('bogus')).toBe('medium');
    expect(normalizeEffort(undefined)).toBe('medium');
  });
});

describe('wrapPlain', () => {
  test('wraps long text to width', () => {
    const lines = wrapPlain('one two three four five', 8);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(8);
    expect(lines.join(' ')).toContain('one');
    expect(lines.length).toBeGreaterThan(1);
  });

  test('preserves blank lines and hard-breaks long words', () => {
    expect(wrapPlain('a\n\nb', 10)).toEqual(['a', '', 'b']);
    expect(wrapPlain('abcdefghijklm', 5)).toEqual(['abcde', 'fghij', 'klm']);
  });

  test('empty text yields one empty line', () => {
    expect(wrapPlain('', 10)).toEqual(['']);
  });
});

describe('ThinkingBlock', () => {
  test('collapsed renders one dim summary line with word count and badge', () => {
    const b = new ThinkingBlock({ text: 'alpha beta gamma', effort: 'high' });
    b.rect = { x: 0, y: 0, w: 60, h: 4 };
    const buf = new FakeBuf();
    b.render(ctx(buf));
    const line = buf.line(0);
    expect(line).toContain('▸ thinking');
    expect(line).toContain('··· high');
    expect(line).toContain('3 words');
  });

  test('expanded renders header and body text', () => {
    const b = new ThinkingBlock({ text: 'reasoning about the bug', effort: 'low', expanded: true });
    b.rect = { x: 0, y: 0, w: 60, h: 6 };
    const buf = new FakeBuf();
    b.render(ctx(buf));
    expect(buf.line(0)).toContain('▾ thinking');
    expect(buf.line(0)).toContain('· low');
    expect(buf.line(1)).toContain('reasoning about the bug');
  });

  test('expanded clips body to rect height with overflow indicator', () => {
    const text = Array.from({ length: 10 }, (_, i) => `line${i}`).join('\n');
    const b = new ThinkingBlock({ text, effort: 'medium', expanded: true });
    b.rect = { x: 0, y: 0, w: 40, h: 4 }; // header + 2 body rows + overflow row
    const buf = new FakeBuf();
    b.render(ctx(buf));
    expect(buf.line(1)).toContain('line0');
    expect(buf.line(2)).toContain('line1');
    expect(buf.line(3)).toContain('more lines');
  });

  test('visible=false (Alt+T off) renders nothing', () => {
    const b = new ThinkingBlock({ text: 'secret thoughts', expanded: true });
    b.rect = { x: 0, y: 0, w: 40, h: 4 };
    b.toggle();
    expect(b.visible).toBe(false);
    const buf = new FakeBuf();
    b.render(ctx(buf));
    expect(buf.lines.size).toBe(0);
  });

  test('toggle flips visibility both ways', () => {
    const b = new ThinkingBlock();
    expect(b.visible).toBe(true);
    b.toggle();
    expect(b.visible).toBe(false);
    b.toggle();
    expect(b.visible).toBe(true);
  });

  test('alt+t key toggles and is consumed; other keys bubble', () => {
    const b = new ThinkingBlock();
    expect(b.onKey!({ key: 't', mods: ['alt'] })).toBe(true);
    expect(b.visible).toBe(false);
    expect(b.onKey!({ key: 't', mods: ['ctrl'] })).toBe('bubble');
    expect(b.onKey!({ key: 'x', mods: ['alt'] })).toBe('bubble');
  });

  test('enter/space toggles expansion', () => {
    const b = new ThinkingBlock();
    expect(b.expanded).toBe(false);
    b.onKey!({ key: 'enter', mods: [] });
    expect(b.expanded).toBe(true);
    b.onKey!({ key: ' ', mods: [] });
    expect(b.expanded).toBe(false);
  });

  test('setText/setEffort mark dirty; identical values do not', () => {
    const b = new ThinkingBlock({ text: 'a' });
    b.invalidate();
    expect(b.isDirty()).toBe(true);
    b.render(ctx(new FakeBuf()));
    expect(b.isDirty()).toBe(false);
    b.setText('a');
    expect(b.isDirty()).toBe(false);
    b.setText('b');
    expect(b.isDirty()).toBe(true);
    b.setEffort('max');
    expect(b.getEffort()).toBe('max');
    expect(b.isDirty()).toBe(true);
  });

  test('empty text collapsed shows 0 words', () => {
    const b = new ThinkingBlock({ text: '' });
    b.rect = { x: 0, y: 0, w: 40, h: 2 };
    const buf = new FakeBuf();
    b.render(ctx(buf));
    expect(buf.line(0)).toContain('0 words');
  });

  test('long header is truncated to rect width', () => {
    const b = new ThinkingBlock({ text: 'x', effort: 'max' });
    b.rect = { x: 0, y: 0, w: 10, h: 1 };
    const buf = new FakeBuf();
    b.render(ctx(buf));
    expect(buf.line(0).length).toBeLessThanOrEqual(10);
  });
});
