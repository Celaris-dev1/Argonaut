import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_ACTION_HINTS,
  PALETTE_ACTIONS,
  PaletteDialog,
  fuzzyScore,
  humanize,
  type CellBuffer,
  type KeyEvent,
  type PaletteResult,
  type Style,
} from '../src/tui/dialogs/palette.ts';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

class FakeBuf implements CellBuffer {
  cols: number;
  rows: number;
  cells: Array<Array<{ ch: string; style: Style }>>;
  constructor(cols = 100, rows = 30) {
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
  dump(): string {
    return Array.from({ length: this.rows }, (_, y) => this.line(y)).join('\n');
  }
}

const THEME = {
  colors: {
    bg: '#000',
    fg: '#fff',
    border: 'ansi8',
    sel: 'ansi7',
    muted: 'ansi8',
    accent: 'ansi4',
  },
};

function key(k: string, mods: string[] = [], char?: string): KeyEvent {
  return { key: k, mods, char };
}
function charKey(c: string): KeyEvent {
  return key('char', [], c);
}

const COMMANDS = [
  { name: 'model', description: 'Choose a model', args: '[spec]' },
  { name: 'compact', description: 'Compact the conversation' },
  { name: 'clear', description: 'Clear the conversation' },
  { name: 'help', description: 'Show help' },
  { name: 'init', description: 'Generate AGENTS.md' },
];

function open(opts: Parameters<typeof PaletteDialog.prototype.constructor>[0] = {}) {
  const picked: PaletteResult[] = [];
  const d = new PaletteDialog({
    commands: COMMANDS,
    onSelect: (r) => picked.push(r),
    ...opts,
  });
  d.rect = { x: 0, y: 0, w: 100, h: 24 };
  return { d, picked };
}

function type(d: PaletteDialog, s: string) {
  for (const c of s) d.onKey(charKey(c));
}

/* ------------------------------------------------------------------ */
/* fuzzyScore                                                          */
/* ------------------------------------------------------------------ */

describe('fuzzyScore', () => {
  test('empty query matches everything with score 0', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
  });

  test('subsequence matches, non-subsequence does not', () => {
    expect(fuzzyScore('mdl', 'model')).toBeGreaterThan(0);
    expect(fuzzyScore('xyz', 'model')).toBe(-1);
  });

  test('prefix and consecutive runs rank higher', () => {
    expect(fuzzyScore('mod', 'model')).toBeGreaterThan(fuzzyScore('mod', 'compact-model'));
    expect(fuzzyScore('comp', 'compact')).toBeGreaterThan(fuzzyScore('comp', 'c-o-m-p'));
  });

  test('is case-insensitive', () => {
    expect(fuzzyScore('MOD', 'model')).toBe(fuzzyScore('mod', 'model'));
  });

  test('query longer than target never matches', () => {
    expect(fuzzyScore('modelling', 'model')).toBe(-1);
  });
});

describe('humanize', () => {
  test('turns snake_case into sentence case', () => {
    expect(humanize('cycle_mode')).toBe('Cycle mode');
    expect(humanize('toggle_thinking')).toBe('Toggle thinking');
    expect(humanize('quit')).toBe('Quit');
  });
});

/* ------------------------------------------------------------------ */
/* Item assembly                                                       */
/* ------------------------------------------------------------------ */

describe('PaletteDialog items', () => {
  test('merges slash commands and actions', () => {
    const { d } = open();
    const all = d.all();
    const commands = all.filter((i) => i.kind === 'command');
    const actions = all.filter((i) => i.kind === 'action');
    expect(commands.map((c) => c.id)).toEqual(['model', 'compact', 'clear', 'help', 'init']);
    expect(actions.length).toBe(PALETTE_ACTIONS.length);
    expect(commands[0]!.label).toBe('/model');
  });

  test('commands carry an insert string with a trailing space when they take args', () => {
    const { d } = open();
    const model = d.all().find((i) => i.id === 'model')!;
    const help = d.all().find((i) => i.id === 'help')!;
    expect(model.insert).toBe('/model ');
    expect(help.insert).toBe('/help');
  });

  test('actions carry key hints from the default table', () => {
    const { d } = open();
    const cycle = d.all().find((i) => i.id === 'cycle_mode')!;
    expect(cycle.hint).toBe('shift+tab');
    expect(cycle.label).toBe('Cycle mode');
    expect(cycle.description.length).toBeGreaterThan(0);
  });

  test('keybind overrides replace default hints', () => {
    const { d } = open({ keybinds: { cycle_mode: 'ctrl+g', undo: ['ctrl+z', 'ctrl+x u'] } });
    expect(d.all().find((i) => i.id === 'cycle_mode')!.hint).toBe('ctrl+g');
    expect(d.all().find((i) => i.id === 'undo')!.hint).toBe('ctrl+z / ctrl+x u');
  });

  test('explicit action hint wins over the keybind map', () => {
    const { d } = open({
      actions: [{ action: 'rewind', hint: 'ctrl+r' }],
      keybinds: { rewind: 'ctrl+x r' },
    });
    expect(d.all().find((i) => i.id === 'rewind')!.hint).toBe('ctrl+r');
  });

  test('every default action has a hint and a description', () => {
    for (const action of PALETTE_ACTIONS) {
      expect(DEFAULT_ACTION_HINTS[action.action]).toBeDefined();
      expect(action.description!.length).toBeGreaterThan(0);
    }
  });

  test('fromRegistry pulls commands from a SlashRegistry-like object', () => {
    const d = PaletteDialog.fromRegistry({ list: () => [{ name: 'foo', description: 'Foo it' }] });
    const commands = d.all().filter((i) => i.kind === 'command');
    expect(commands.map((c) => c.id)).toEqual(['foo']);
  });

  test('fromRegistry tolerates a throwing registry', () => {
    const d = PaletteDialog.fromRegistry({
      list: () => {
        throw new Error('boom');
      },
    });
    expect(d.all().filter((i) => i.kind === 'command')).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Filtering                                                           */
/* ------------------------------------------------------------------ */

describe('PaletteDialog filtering', () => {
  test('empty query lists everything', () => {
    const { d } = open();
    expect(d.filtered().length).toBe(d.all().length);
  });

  test('query narrows to matching commands', () => {
    const { d } = open();
    type(d, 'comp');
    const f = d.filtered();
    expect(f.length).toBeGreaterThan(0);
    expect(f[0]!.id).toBe('compact');
    expect(f.every((i) => fuzzyScore('comp', i.label) >= 0 || fuzzyScore('comp', i.id) >= 0 || fuzzyScore('comp', i.description) >= 0)).toBe(true);
  });

  test('matches descriptions too', () => {
    const { d } = open();
    type(d, 'AGENTS');
    const f = d.filtered();
    expect(f.some((i) => i.id === 'init')).toBe(true);
  });

  test('commands rank before actions on ties', () => {
    const { d } = open();
    type(d, 'model');
    const f = d.filtered();
    expect(f[0]!.kind).toBe('command');
    expect(f[0]!.id).toBe('model');
  });

  test('no match yields an empty list and no selection', () => {
    const { d } = open();
    type(d, 'zzzzzz');
    expect(d.filtered()).toEqual([]);
    expect(d.selected()).toBeUndefined();
  });

  test('backspace widens the result set again', () => {
    const { d } = open();
    type(d, 'comp');
    const narrow = d.filtered().length;
    d.onKey(key('backspace'));
    expect(d.filtered().length).toBeGreaterThanOrEqual(narrow);
    d.onKey(key('delete'));
    expect(d.search).toBe('');
    expect(d.filtered().length).toBe(d.all().length);
  });

  test('ctrl+u clears the query', () => {
    const { d } = open();
    type(d, 'abc');
    d.onKey(key('u', ['ctrl']));
    expect(d.search).toBe('');
  });

  test('ctrl+w deletes the trailing word', () => {
    const { d } = open();
    type(d, 'foo bar');
    d.onKey(key('w', ['ctrl']));
    expect(d.search).toBe('foo ');
  });
});

/* ------------------------------------------------------------------ */
/* Navigation + selection                                              */
/* ------------------------------------------------------------------ */

describe('PaletteDialog navigation', () => {
  test('arrow keys move the cursor and clamp at the ends', () => {
    const { d } = open();
    expect(d.selected()!.id).toBe('model');
    d.onKey(key('up'));
    expect(d.selected()!.id).toBe('model'); // clamped at top
    d.onKey(key('down'));
    expect(d.selected()!.id).toBe('compact');
    d.onKey(key('end'));
    expect(d.selected()!.id).toBe(d.filtered().at(-1)!.id);
    d.onKey(key('down'));
    expect(d.selected()!.id).toBe(d.filtered().at(-1)!.id); // clamped at bottom
    d.onKey(key('home'));
    expect(d.selected()!.id).toBe('model');
  });

  test('ctrl+n / ctrl+p mirror down / up', () => {
    const { d } = open();
    d.onKey(key('n', ['ctrl']));
    expect(d.selected()!.id).toBe('compact');
    d.onKey(key('p', ['ctrl']));
    expect(d.selected()!.id).toBe('model');
  });

  test('typing resets the cursor to the top of the new results', () => {
    const { d } = open();
    d.onKey(key('down'));
    d.onKey(key('down'));
    type(d, 'c');
    expect(d.selected()).toBe(d.filtered()[0]);
  });

  test('tab completes the query with the highlighted id', () => {
    const { d } = open();
    type(d, 'mod');
    d.onKey(key('tab'));
    expect(d.search).toBe('model');
  });

  test('enter on a command resolves a command result', async () => {
    const { d, picked } = open();
    const p = d.result;
    type(d, 'compact');
    d.onKey(key('enter'));
    expect(picked).toEqual([{ kind: 'command', name: 'compact', args: '', insert: '/compact' }]);
    expect(await p).toEqual({ kind: 'command', name: 'compact', args: '', insert: '/compact' });
  });

  test('enter on an action resolves an action result', async () => {
    const { d, picked } = open();
    const p = d.result;
    type(d, 'rewind');
    d.onKey(key('enter'));
    expect(picked).toEqual([{ kind: 'action', action: 'rewind' }]);
    expect(await p).toEqual({ kind: 'action', action: 'rewind' });
  });

  test('enter with no matches does nothing', () => {
    const { d, picked } = open();
    type(d, 'zzzzzz');
    d.onKey(key('enter'));
    expect(picked).toEqual([]);
    expect(d.visible).toBe(true);
  });

  test('esc dismisses with a null result', async () => {
    const { d, picked } = open();
    const p = d.result;
    d.onKey(key('esc'));
    expect(picked).toEqual([]);
    expect(d.visible).toBe(false);
    expect(await p).toBeNull();
  });

  test('ctrl+c dismisses', async () => {
    const { d } = open();
    const p = d.result;
    d.onKey(key('c', ['ctrl']));
    expect(await p).toBeNull();
  });

  test('dismiss() is idempotent and does not overwrite a selection', async () => {
    const { d, picked } = open();
    d.onKey(key('enter'));
    d.dismiss();
    expect(picked.length).toBe(1);
    expect(await d.result).toEqual({ kind: 'command', name: 'model', args: '', insert: '/model ' });
  });

  test('unhandled keys bubble', () => {
    const { d } = open();
    expect(d.onKey(key('f5'))).toBe('bubble');
  });
});

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

describe('PaletteDialog rendering', () => {
  test('renders title, search line and rows with hints', () => {
    const { d } = open();
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    const text = buf.dump();
    expect(text).toContain('Command palette');
    expect(text).toContain('> ▏');
    expect(text).toContain('/model');
    expect(text).toContain('cmd');
    expect(text).toContain('act');
    expect(text).toContain('shift+tab'); // cycle_mode hint
    expect(text).toContain('↑/↓ move');
  });

  test('renders the typed query', () => {
    const { d } = open();
    type(d, 'comp');
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    expect(buf.line(1)).toContain('> comp');
  });

  test('renders an empty state when nothing matches', () => {
    const { d } = open();
    type(d, 'zzzzzz');
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    expect(buf.dump()).toContain('no matching commands or actions');
  });

  test('selected row is highlighted with the selection background', () => {
    const { d } = open();
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    const row = buf.cells[3]!;
    expect(row.some((c) => c.style.bg === 'ansi7')).toBe(true);
  });

  test('scrolling keeps the cursor visible in a short viewport', () => {
    const { d } = open();
    d.rect = { x: 0, y: 0, w: 100, h: 10 }; // 5 visible rows
    for (let i = 0; i < 12; i++) d.onKey(key('down'));
    const sel = d.selected()!;
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    expect(buf.dump()).toContain(sel.label.slice(0, 8));
  });

  test('renders within a tiny rect without throwing', () => {
    const { d } = open();
    d.rect = { x: 0, y: 0, w: 4, h: 2 };
    const buf = new FakeBuf();
    expect(() => d.render({ buf, theme: THEME, focused: true, now: 0 })).not.toThrow();
  });

  test('long descriptions are truncated, not wrapped over rows', () => {
    const { d } = open({
      commands: [{ name: 'x', description: 'y'.repeat(500) }],
      actions: [],
    });
    const buf = new FakeBuf();
    d.render({ buf, theme: THEME, focused: true, now: 0 });
    for (let y = 0; y < buf.rows; y++) {
      expect(buf.line(y).length).toBeLessThanOrEqual(buf.cols);
    }
  });
});
