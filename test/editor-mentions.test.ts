import { describe, expect, test } from 'bun:test';
import {
  MentionPopup,
  applyMention,
  findMention,
  formatLineRange,
  fuzzyFilter,
  fuzzyMatch,
  mcpResourcePaths,
  parseLineRange,
  rankCandidates,
  truncate,
  type CellBufferLike,
  type FileLister,
  type Style,
} from '../src/tui/input/mentions.ts';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

class FakeBuffer implements CellBufferLike {
  cells: string[][] = [];
  constructor(
    public cols: number,
    public rows: number,
  ) {
    for (let y = 0; y < rows; y++) this.cells.push(new Array(cols).fill(' '));
  }
  set(x: number, y: number, ch: string, _style?: Style): void {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return;
    this.cells[y]![x] = ch;
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let dy = 0; dy < h; dy++)
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
  }
  text(x: number, y: number, s: string, style?: Style): void {
    let cx = x;
    for (const ch of s) {
      this.set(cx, y, ch, style);
      cx++;
    }
  }
  line(y: number): string {
    return this.cells[y]!.join('').replace(/\s+$/, '');
  }
}

const theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: 'ansi0',
    fg: 'ansi7',
    muted: 'ansi8',
    accent: 'ansi6',
    border: 'ansi8',
    sel: 'ansi4',
  },
};

function ctx(buf: CellBufferLike) {
  return { buf, theme, focused: true, now: 0 };
}

function fakeLister(files: string[]): FileLister & { calls: Array<[string, number | undefined]> } {
  const calls: Array<[string, number | undefined]> = [];
  return {
    calls,
    async listFiles(q: string, limit?: number) {
      calls.push([q, limit]);
      const lower = q.toLowerCase();
      return files.filter((f) => f.toLowerCase().includes(lower));
    },
  };
}

// ---------------------------------------------------------------------------
// Line ranges
// ---------------------------------------------------------------------------

describe('parseLineRange', () => {
  test('single line', () => {
    expect(parseLineRange('#L10')).toEqual({ start: 10, end: 10 });
  });
  test('closed range', () => {
    expect(parseLineRange('#L10-20')).toEqual({ start: 10, end: 20 });
  });
  test('open range', () => {
    expect(parseLineRange('#L10-')).toEqual({ start: 10, end: null });
  });
  test('colon tolerated', () => {
    expect(parseLineRange('#L10:20')).toEqual({ start: 10, end: 20 });
  });
  test('invalid', () => {
    expect(parseLineRange('#L0')).toBeNull();
    expect(parseLineRange('#L20-10')).toBeNull();
    expect(parseLineRange('#foo')).toBeNull();
    expect(parseLineRange('')).toBeNull();
  });
  test('round-trips through formatLineRange', () => {
    for (const s of ['#L10', '#L10-20', '#L10-']) {
      expect(formatLineRange(parseLineRange(s)!)).toBe(s);
    }
  });
});

// ---------------------------------------------------------------------------
// Token detection
// ---------------------------------------------------------------------------

describe('findMention', () => {
  test('detects a simple mention at cursor', () => {
    const text = 'look at @src/tu';
    const t = findMention(text, text.length);
    expect(t).not.toBeNull();
    expect(t!.query).toBe('src/tu');
    expect(t!.start).toBe(8);
    expect(t!.end).toBe(text.length);
    expect(t!.range).toBeNull();
  });

  test('detects mention with line range', () => {
    const text = 'see @src/app.ts#L10-20';
    const t = findMention(text, text.length)!;
    expect(t.query).toBe('src/app.ts');
    expect(t.range).toEqual({ start: 10, end: 20 });
    expect(t.rangeText).toBe('#L10-20');
  });

  test('detects open-ended range', () => {
    const t = findMention('@a.ts#L5-', 9)!;
    expect(t.query).toBe('a.ts');
    expect(t.range).toEqual({ start: 5, end: null });
  });

  test('empty mention right after @', () => {
    const t = findMention('hi @', 4)!;
    expect(t.query).toBe('');
    expect(t.start).toBe(3);
  });

  test('returns null when cursor is not in a mention', () => {
    expect(findMention('hello world', 11)).toBeNull();
    expect(findMention('', 0)).toBeNull();
  });

  test('ignores @ glued to a word (email)', () => {
    expect(findMention('me@example.com', 14)).toBeNull();
  });

  test('mention after punctuation is recognised', () => {
    const t = findMention('(@src/x.ts)', 10)!;
    expect(t.query).toBe('src/x.ts');
  });

  test('cursor in the middle of a token still resolves the whole token', () => {
    const text = '@src/app.ts rest';
    const t = findMention(text, 5)!;
    expect(t.query).toBe('src/app.ts');
    expect(t.end).toBe(11);
  });
});

// ---------------------------------------------------------------------------
// Fuzzy matching / ranking
// ---------------------------------------------------------------------------

describe('fuzzyMatch', () => {
  test('subsequence matches', () => {
    expect(fuzzyMatch('sat', 'src/app.ts')).not.toBeNull();
  });
  test('non-subsequence fails', () => {
    expect(fuzzyMatch('zzz', 'src/app.ts')).toBeNull();
  });
  test('empty query matches everything', () => {
    expect(fuzzyMatch('', 'anything')).toEqual({ score: 0, indices: [] });
  });
  test('consecutive matches score higher than scattered', () => {
    const a = fuzzyMatch('app', 'src/app.ts')!;
    const b = fuzzyMatch('app', 'a-p-p.ts')!;
    expect(a.score).toBeGreaterThan(b.score);
  });
  test('indices are ascending and in range', () => {
    const m = fuzzyMatch('st', 'src/tui/app.ts')!;
    expect(m.indices.length).toBe(2);
    expect(m.indices[0]!).toBeLessThan(m.indices[1]!);
  });
});

describe('rankCandidates', () => {
  const files = [
    'src/tui/app.ts',
    'src/tui/input/editor.ts',
    'src/tui/input/mentions.ts',
    'src/core/types.ts',
    'docs/README.md',
    'src/tui/',
  ];

  test('filters by fuzzy query and ranks best first', () => {
    const ranked = rankCandidates('mentions', files);
    expect(ranked.length).toBe(1);
    expect(ranked[0]!.label).toBe('src/tui/input/mentions.ts');
  });

  test('keeps directories', () => {
    const ranked = rankCandidates('tui', files);
    expect(ranked.some((r) => r.isDir)).toBe(true);
  });

  test('respects limit', () => {
    const ranked = rankCandidates('', files, 2);
    expect(ranked.length).toBe(2);
  });

  test('deduplicates input', () => {
    const ranked = rankCandidates('app', ['src/app.ts', 'src/app.ts']);
    expect(ranked.length).toBe(1);
  });

  test('is deterministic on ties', () => {
    const a = rankCandidates('', ['b.ts', 'a.ts']).map((r) => r.label);
    const b = rankCandidates('', ['b.ts', 'a.ts']).map((r) => r.label);
    expect(a).toEqual(b);
    expect(a).toEqual(['a.ts', 'b.ts']);
  });

  test('marks mcp entries', () => {
    const ranked = rankCandidates('mcp', ['mcp://server/db/schema']);
    expect(ranked[0]!.isMcp).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// MCP stubs
// ---------------------------------------------------------------------------

describe('mcpResourcePaths', () => {
  test('builds mcp:// paths', () => {
    expect(mcpResourcePaths([{ server: 'db', uri: '/schema/users' }])).toEqual([
      'mcp://db/schema/users',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Popup behaviour
// ---------------------------------------------------------------------------

describe('MentionPopup', () => {
  const files = [
    'src/tui/app.ts',
    'src/tui/input/editor.ts',
    'src/tui/input/mentions.ts',
    'src/core/types.ts',
  ];

  test('opens on @ and fetches candidates', async () => {
    const lister = fakeLister(files);
    const popup = new MentionPopup(lister);
    const token = await popup.update('@ment', 5);
    expect(token).not.toBeNull();
    expect(popup.visible).toBe(true);
    expect(popup.items_().length).toBe(1);
    expect(popup.current()!.label).toBe('src/tui/input/mentions.ts');
    expect(lister.calls.length).toBe(1);
    expect(lister.calls[0]![0]).toBe('ment');
  });

  test('closes when the mention token disappears', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@app', 4);
    expect(popup.visible).toBe(true);
    await popup.update('plain text', 10);
    expect(popup.visible).toBe(false);
  });

  test('navigation wraps around', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@', 1);
    const n = popup.items_().length;
    expect(n).toBeGreaterThan(1);
    popup.onKey({ key: 'up', mods: [] });
    expect(popup.selectedIndex()).toBe(n - 1);
    popup.onKey({ key: 'down', mods: [] });
    expect(popup.selectedIndex()).toBe(0);
  });

  test('ctrl+n / ctrl+p navigate', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@', 1);
    popup.onKey({ key: 'n', mods: ['ctrl'] });
    expect(popup.selectedIndex()).toBe(1);
    popup.onKey({ key: 'p', mods: ['ctrl'] });
    expect(popup.selectedIndex()).toBe(0);
  });

  test('enter accepts and preserves line range', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@mentions#L10-20', 16);
    const res = popup.onKey({ key: 'enter', mods: [] });
    expect(res).toEqual({ kind: 'accept', text: '@src/tui/input/mentions.ts#L10-20' });
    expect(popup.visible).toBe(false);
  });

  test('tab accepts too', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@app', 4);
    const res = popup.onKey({ key: 'tab', mods: [] });
    expect(res?.kind).toBe('accept');
  });

  test('esc closes', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@app', 4);
    expect(popup.onKey({ key: 'esc', mods: [] })).toEqual({ kind: 'close' });
    expect(popup.visible).toBe(false);
  });

  test('unrelated keys bubble', async () => {
    const popup = new MentionPopup(fakeLister(files));
    await popup.update('@app', 4);
    expect(popup.onKey({ key: 'a', char: 'a', mods: [] })).toBeNull();
  });

  test('lister errors degrade to empty list', async () => {
    const popup = new MentionPopup({
      async listFiles() {
        throw new Error('boom');
      },
    });
    await popup.update('@x', 2);
    expect(popup.visible).toBe(true);
    expect(popup.items_().length).toBe(0);
    expect(popup.current()).toBeNull();
  });

  test('mcp resources appear in the list', async () => {
    const popup = new MentionPopup(fakeLister(files));
    popup.mcpResources = [{ server: 'db', uri: 'schema/users' }];
    await popup.update('@mcp', 4);
    const items = popup.items_();
    expect(items.some((i) => i.isMcp)).toBe(true);
  });

  test('accepting a directory keeps the trailing slash', () => {
    const popup = new MentionPopup(fakeLister(files));
    popup.setCandidates('tui', ['src/tui/']);
    const item = popup.current()!;
    expect(popup.acceptText(item)).toBe('@src/tui/');
  });

  test('scroll stays within bounds', async () => {
    const many = Array.from({ length: 50 }, (_, i) => `file${i}.ts`);
    const popup = new MentionPopup(fakeLister(many), { maxRows: 5 });
    await popup.update('@', 1);
    for (let i = 0; i < 20; i++) popup.onKey({ key: 'down', mods: [] });
    const buf = new FakeBuffer(40, 20);
    popup.rect = { x: 0, y: 0, w: 40, h: 0 };
    popup.render(ctx(buf));
    // Selected item must be visible in the rendered rows.
    const selected = popup.current()!;
    const rendered = buf.cells.map((_, y) => buf.line(y)).join('\n');
    expect(rendered).toContain(truncate(selected.label, 34));
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

describe('MentionPopup.render', () => {
  test('draws a bordered box with candidates', async () => {
    const popup = new MentionPopup(fakeLister(['src/app.ts', 'src/main.ts']));
    await popup.update('@src', 4);
    popup.rect = { x: 0, y: 0, w: 40, h: 0 };
    const buf = new FakeBuffer(40, 12);
    popup.render(ctx(buf));
    expect(buf.line(0).startsWith('┌')).toBe(true);
    expect(buf.line(0).endsWith('┐')).toBe(true);
    const body = buf.cells.map((_, y) => buf.line(y)).join('\n');
    expect(body).toContain('src/app.ts');
    expect(body).toContain('src/main.ts');
    expect(buf.line(popup.rect.h - 1).startsWith('└')).toBe(true);
  });

  test('shows "no matches" for empty results', async () => {
    const popup = new MentionPopup(fakeLister([]));
    await popup.update('@zzz', 4);
    popup.rect = { x: 0, y: 0, w: 40, h: 0 };
    const buf = new FakeBuffer(40, 12);
    popup.render(ctx(buf));
    expect(buf.cells.map((_, y) => buf.line(y)).join('\n')).toContain('no matches');
  });

  test('does nothing when hidden', () => {
    const popup = new MentionPopup(fakeLister([]));
    popup.rect = { x: 0, y: 0, w: 40, h: 0 };
    const buf = new FakeBuffer(40, 5);
    popup.render(ctx(buf));
    expect(buf.line(0)).toBe('');
  });

  test('highlights the selected row with inverse-ish style', async () => {
    const popup = new MentionPopup(fakeLister(['a.ts', 'b.ts']));
    await popup.update('@', 1);
    popup.rect = { x: 0, y: 0, w: 40, h: 0 };
    const buf = new FakeBuffer(40, 12);
    popup.render(ctx(buf));
    // Row 1 is the first (selected) item.
    expect(buf.line(1)).toContain('a.ts');
  });
});

// ---------------------------------------------------------------------------
// applyMention
// ---------------------------------------------------------------------------

describe('applyMention', () => {
  test('replaces the token and moves the cursor', () => {
    const text = 'see @src/ap now';
    const token = findMention(text, 11)!;
    const out = applyMention(text, token, '@src/app.ts');
    expect(out.text).toBe('see @src/app.ts now');
    expect(out.cursor).toBe('see @src/app.ts'.length);
  });

  test('preserves surrounding text', () => {
    const text = '@a.ts#L1-2';
    const token = findMention(text, text.length)!;
    const out = applyMention(text, token, '@a.ts#L1-2');
    expect(out.text).toBe('@a.ts#L1-2');
    expect(out.cursor).toBe(text.length);
  });
});

describe('truncate', () => {
  test('leaves short strings alone', () => {
    expect(truncate('abc', 5)).toBe('abc');
  });
  test('adds ellipsis when cut', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
  });
  test('handles tiny widths', () => {
    expect(truncate('abcdef', 0)).toBe('');
    expect(truncate('abcdef', 1)).toBe('…');
  });
});

describe('fuzzyFilter', () => {
  test('keeps only matching items, best score first', () => {
    const items = ['src/app.ts', 'README.md', 'src/apple/x.ts', 'docs/guide.md'];
    const out = fuzzyFilter('app', items, 10);
    expect(out).not.toContain('README.md');
    expect(out).not.toContain('docs/guide.md');
    expect(out[0]).toBe('src/app.ts');
  });

  test('ties keep input order', () => {
    expect(fuzzyFilter('', ['b', 'a', 'c'], 10)).toEqual(['b', 'a', 'c']);
  });

  test('respects the limit', () => {
    expect(fuzzyFilter('a', ['a1', 'a2', 'a3'], 2)).toEqual(['a1', 'a2']);
    expect(fuzzyFilter('a', ['a1'], 0)).toEqual([]);
  });

  test('returns nothing when no item matches', () => {
    expect(fuzzyFilter('zzz', ['alpha', 'beta'], 10)).toEqual([]);
  });
});
