import { describe, expect, test } from 'bun:test';
import type { ModelInfo } from '../src/core/types';
import {
  ModelPickerDialog,
  fuzzyScore,
  modelSpec,
  type CellBuffer,

  type Style,
} from '../src/tui/dialogs/model.ts';

function model(id: string, provider = 'anthropic', over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider,
    context: 200_000,
    maxOutput: 32_000,
    inputCost: 3,
    outputCost: 15,
    capabilities: { tools: true, vision: true, reasoning: false, attachments: true },
    ...over,
  };
}

const MODELS: ModelInfo[] = [
  model('claude-sonnet-4-5'),
  model('claude-haiku-4-5'),
  model('gpt-5', 'openai', { context: 400_000, inputCost: 1.25, outputCost: 10 }),
  model('ollama3:8b', 'ollama', { inputCost: 0, outputCost: 0, capabilities: { tools: true, vision: false, reasoning: false, attachments: false } }),
];

/** Tiny in-memory CellBuffer for rendering tests. */
class FakeBuf implements CellBuffer {
  cols: number;
  rows: number;
  cells: Array<Array<{ ch: string; style: Style }>>;
  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} as Style })),
    );
  }
  set(x: number, y: number, ch: string, style?: Style) {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.cells[y]![x] = { ch, style: style ?? {} };
  }
  text(x: number, y: number, s: string, style?: Style) {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i]!, style);
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, ch, style);
  }
  clear(style?: Style) {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }
  line(y: number): string {
    return this.cells[y]!.map((c) => c.ch).join('').trimEnd();
  }
}

const THEME = { colors: { bg: '#000', fg: '#fff', border: 'ansi8', sel: 'ansi7', muted: 'ansi8', accent: 'ansi4' } };

function key(k: string, mods: string[] = [], char?: string) {
  return { key: k, mods, char };
}
function charKey(c: string) {
  return key('char', [], c);
}

function open(recent: string[] = []) {
  const picked: string[] = [];
  const d = new ModelPickerDialog(MODELS, recent, (s) => picked.push(s));
  d.rect = { x: 0, y: 0, w: 80, h: 20 };
  return { d, picked };
}

describe('fuzzyScore', () => {
  test('matches subsequence, ranks consecutive runs higher', () => {
    expect(fuzzyScore('son', 'claude-sonnet-4-5')).toBeGreaterThan(0);
    expect(fuzzyScore('son', 'claude-sonnet-4-5')).toBeGreaterThan(fuzzyScore('son', 'session-x'));
    expect(fuzzyScore('zzz', 'claude-sonnet-4-5')).toBe(-1);
    expect(fuzzyScore('', 'anything')).toBe(0);
  });
});

describe('ModelPickerDialog', () => {
  test('lists all models, recent first', () => {
    const { d } = open(['openai/gpt-5']);
    const rows = d.rows();
    expect(rows[0]!.spec).toBe('openai/gpt-5');
    expect(rows[0]!.recent).toBe(true);
    expect(rows.length).toBe(MODELS.length);
    expect(d.filtered().length).toBe(MODELS.length);
  });

  test('search filters and ranks', () => {
    const { d } = open();
    d.onKey(charKey('h'));
    d.onKey(charKey('a'));
    d.onKey(charKey('i'));
    const f = d.filtered();
    expect(f.length).toBeGreaterThan(0);
    expect(f.every((r) => 'hai'.split('').every((c) => r.model.id.toLowerCase().includes(c)) || fuzzyScore('hai', r.model.id) >= 0)).toBe(true);
    expect(f.some((r) => r.model.id.includes('haiku'))).toBe(true);
  });

  test('enter selects highlighted model and resolves result', async () => {
    const { d, picked } = open();
    const p = d.result;
    d.onKey(key('enter'));
    expect(picked).toEqual(['anthropic/claude-sonnet-4-5']);
    expect(await p).toBe('anthropic/claude-sonnet-4-5');
  });

  test('arrow keys move cursor; enter picks that model', () => {
    const { d, picked } = open();
    d.onKey(key('down'));
    d.onKey(key('enter'));
    expect(picked).toEqual(['anthropic/claude-haiku-4-5']);

    const second = open();
    second.d.onKey(key('down'));
    second.d.onKey(key('down'));
    second.d.onKey(key('enter'));
    expect(second.picked).toEqual(['openai/gpt-5']);
  });

  test('esc dismisses with null result', async () => {
    const { d, picked } = open();
    const p = d.result;
    d.onKey(key('esc'));
    expect(picked).toEqual([]);
    expect(await p).toBeNull();
  });

  test('backspace edits query', () => {
    const { d } = open();
    d.onKey(charKey('g'));
    d.onKey(charKey('p'));
    expect(d.filtered().length).toBe(1); // 'gp' -> gpt-5
    d.onKey(key('backspace'));
    expect(d.filtered().length).toBe(1); // 'g' -> gpt-5 only
    d.onKey(key('backspace'));
    expect(d.filtered().length).toBe(4); // empty query -> all
  });

  test('F2 cycles recent models', () => {
    const { d, picked } = open(['openai/gpt-5', 'anthropic/claude-haiku-4-5']);
    d.onKey(key('f2'));
    expect(d.selected()!.spec).toBe('openai/gpt-5');
    d.onKey(key('f2'));
    expect(d.selected()!.spec).toBe('anthropic/claude-haiku-4-5');
    d.onKey(key('f2'));
    expect(d.selected()!.spec).toBe('openai/gpt-5'); // wraps
    d.onKey(key('enter'));
    expect(picked).toEqual(['openai/gpt-5']);
  });

  test('F2 with no recents is a no-op', () => {
    const { d } = open();
    const before = d.selected()!.spec;
    d.onKey(key('f2'));
    expect(d.selected()!.spec).toBe(before);
  });

  test('renders columns: model, context, cost, caps', () => {
    const { d } = open();
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    const all = Array.from({ length: 20 }, (_, y) => buf.line(y)).join('\n');
    expect(all).toContain('claude-sonnet-4-5');
    expect(all).toContain('200k');
    expect(all).toContain('$3/$15');
    expect(all).toContain('TV-A');
    expect(all).toContain('free'); // ollama zero-cost
    expect(all).toContain('F2 recent');
  });

  test('renders search query as typed', () => {
    const { d } = open();
    d.onKey(charKey('g'));
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    expect(buf.line(1)).toContain('search: g');
  });

  test('no-match query renders empty state', () => {
    const { d } = open();
    for (const c of 'zzzz') d.onKey(charKey(c));
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    const all = Array.from({ length: 20 }, (_, y) => buf.line(y)).join('\n');
    expect(all).toContain('no matching models');
  });

  test('modelSpec joins provider and id', () => {
    expect(modelSpec(model('x', 'prov'))).toBe('prov/x');
  });

  test('scrolling keeps cursor visible in small viewport', () => {
    const { d } = open();
    d.rect = { x: 0, y: 0, w: 80, h: 8 }; // view = 4 rows
    for (let i = 0; i < 10; i++) d.onKey(key('down'));
    const sel = d.selected();
    expect(sel).toBeDefined();
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    // selected row must be rendered within the viewport
    const rendered = Array.from({ length: 8 }, (_, y) => buf.line(y)).join('\n');
    expect(rendered).toContain(sel!.model.id.slice(0, 10));
  });
});
