/**
 * Tests for the which-key help dialog.
 *
 * Fully offline: the dialog is I/O free, so a fake CellBuffer + fake theme is
 * all it needs. Bindings are supplied as a plain record (the shape a
 * `KeybindMap` exposes) so the test does not depend on the sibling module.
 */
import { describe, expect, test } from 'bun:test';
import {
  ACTION_DESCRIPTIONS,
  FALLBACK_BINDINGS,
  WhichKeyDialog,
  readBindings,
} from '../src/tui/dialogs/whichkey.ts';
import type { KeyEvent, KeyMod } from '../src/tui/term/keys.ts';
import type { MouseEvent } from '../src/tui/term/mouse.ts';
import type { RenderCtx } from '../src/tui/ui/component.ts';
import type { CellBuffer, Style } from '../src/tui/term/buffer.ts';
import type { Theme } from '../src/tui/theme.ts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

class FakeBuffer {
  cols: number;
  rows: number;
  grid: string[][];
  styles: (Style | undefined)[][];

  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ' '));
    this.styles = Array.from({ length: rows }, () => Array.from({ length: cols }, () => undefined));
  }

  set(x: number, y: number, ch: string, style?: Style): void {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return;
    this.grid[y]![x] = ch;
    this.styles[y]![x] = style;
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) this.set(x + i, y + j, ch, style);
    }
  }

  text(x: number, y: number, s: string, style?: Style): void {
    let cx = x;
    for (const ch of Array.from(s)) {
      this.set(cx, y, ch, style);
      cx += 1;
    }
  }

  clear(style?: Style): void {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }

  line(y: number): string {
    return this.grid[y]!.join('').replace(/\s+$/, '');
  }

  dump(): string {
    return this.grid.map((r) => r.join('').replace(/\s+$/, '')).join('\n');
  }
}

const THEME: Theme = {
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

function ctx(buf: FakeBuffer): RenderCtx {
  return { buf: buf as unknown as CellBuffer, theme: THEME, focused: true, now: 0 };
}

function key(k: string, mods: KeyMod[] = [], char?: string): KeyEvent {
  return char !== undefined ? { key: k, char, mods } : { key: k, mods };
}

function type(dlg: WhichKeyDialog, s: string): void {
  for (const ch of Array.from(s)) dlg.onKey(key('char', [], ch));
}

const BINDINGS: Record<string, string[]> = {
  palette: ['ctrl+p'],
  interrupt: ['esc'],
  rewind: ['ctrl+r'],
  model_picker: ['ctrl+x m'],
  model_cycle: ['ctrl+x M'],
  toggle_thinking: ['alt+t'],
  which_key: ['?'],
  quit: ['ctrl+c', 'ctrl+d'],
};

function make(opts: { onAction?: (a: string) => void; onClose?: () => void } = {}) {
  return new WhichKeyDialog(BINDINGS, opts);
}

/* ------------------------------------------------------------------ */
/* Binding ingestion                                                   */
/* ------------------------------------------------------------------ */

describe('which-key — binding ingestion', () => {
  test('reads a plain action -> keys record', () => {
    const entries = readBindings(BINDINGS);
    expect(entries).toHaveLength(8);
    const quit = entries.find((e) => e.action === 'quit');
    expect(quit?.keys).toEqual(['ctrl+c', 'ctrl+d']);
  });

  test('accepts a single string binding', () => {
    const entries = readBindings({ palette: 'ctrl+p' });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.keys).toEqual(['ctrl+p']);
  });

  test('accepts a KeybindMap-like object with list()', () => {
    const map = {
      list: () => [
        { action: 'palette', keys: ['ctrl+p'] },
        { action: 'rewind', keys: ['ctrl+r'] },
      ],
    };
    const entries = readBindings(map);
    expect(entries.map((e) => e.action).sort()).toEqual(['palette', 'rewind']);
  });

  test('accepts a { bindings } wrapper', () => {
    const entries = readBindings({ bindings: { quit: ['ctrl+c'] } });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.action).toBe('quit');
  });

  test('falls back to the built-in table when no source is given', () => {
    const entries = readBindings();
    expect(entries.length).toBe(Object.keys(FALLBACK_BINDINGS).length);
    expect(entries.some((e) => e.action === 'which_key')).toBe(true);
  });

  test('descriptions come from the shared action table', () => {
    const entries = readBindings(BINDINGS);
    const palette = entries.find((e) => e.action === 'palette');
    expect(palette?.description).toBe(ACTION_DESCRIPTIONS.palette!);
  });

  test('unknown actions fall back to their id as the description', () => {
    const entries = readBindings({ mystery_action: ['ctrl+x z'] });
    expect(entries[0]!.description).toBe('mystery_action');
  });

  test('entries are sorted by first key then action', () => {
    const entries = readBindings({ b: ['ctrl+z'], a: ['ctrl+a'], c: ['ctrl+a'] });
    expect(entries.map((e) => e.action)).toEqual(['a', 'c', 'b']);
  });

  test('empty key lists are dropped', () => {
    const entries = readBindings({ a: [], b: ['ctrl+b'] });
    expect(entries.map((e) => e.action)).toEqual(['b']);
  });
});

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

describe('which-key — rendering', () => {
  test('draws a bordered grid with keys and descriptions', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));

    const dump = buf.dump();
    expect(dump).toContain('Which key');
    expect(dump).toContain('ctrl+p');
    expect(dump).toContain('Command palette');
    expect(dump).toContain('ctrl+c / ctrl+d');
    expect(dump).toContain('Quit Argonaut');
    expect(buf.line(0).startsWith('┌')).toBe(true);
    expect(buf.line(19).startsWith('└')).toBe(true);
  });

  test('shows the binding count', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    expect(buf.dump()).toContain('8/8');
  });

  test('renders a filter line and reflects typed text', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    type(dlg, 'pal');
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    expect(buf.dump()).toContain('filter: pal');
    expect(buf.dump()).toContain('1/8');
  });

  test('highlights the selected row with a marker', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    const rows = buf.dump().split('\n');
    const marked = rows.filter((r) => r.includes('>'));
    expect(marked.length).toBe(1);
  });

  test('shows an empty-state message when nothing matches', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    type(dlg, 'zzzz');
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    expect(buf.dump()).toContain('no matching bindings');
    expect(buf.dump()).toContain('0/8');
  });

  test('renders without an explicit rect (auto-size)', () => {
    const dlg = make();
    const buf = new FakeBuffer(80, 40);
    dlg.render(ctx(buf));
    expect(buf.dump()).toContain('Which key');
  });

  test('uses the theme accent for keys and selection color for the cursor row', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    const styles = buf.styles.flat().filter(Boolean) as Style[];
    expect(styles.some((s) => s.fg === 'ansi6')).toBe(true); // accent
    expect(styles.some((s) => s.fg === 'ansi4')).toBe(true); // sel
  });

  test('a narrow terminal does not throw and still renders', () => {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 20, h: 10 };
    const buf = new FakeBuffer(20, 10);
    expect(() => dlg.render(ctx(buf))).not.toThrow();
    expect(buf.dump()).toContain('Which key');
  });
});

/* ------------------------------------------------------------------ */
/* Filtering & navigation                                              */
/* ------------------------------------------------------------------ */

describe('which-key — filtering & navigation', () => {
  test('filters by action id', () => {
    const dlg = make();
    type(dlg, 'rewind');
    expect(dlg.filtered().map((e) => e.action)).toEqual(['rewind']);
  });

  test('filters by key sequence', () => {
    const dlg = make();
    type(dlg, 'ctrl+x');
    expect(dlg.filtered().map((e) => e.action).sort()).toEqual(['model_cycle', 'model_picker']);
  });

  test('filters by description text', () => {
    const dlg = make();
    type(dlg, 'thinking');
    expect(dlg.filtered().map((e) => e.action)).toEqual(['toggle_thinking']);
  });

  test('filtering is case-insensitive', () => {
    const dlg = make();
    type(dlg, 'PALETTE');
    expect(dlg.filtered().map((e) => e.action)).toEqual(['palette']);
  });

  test('backspace removes the last filter character', () => {
    const dlg = make();
    type(dlg, 'pal');
    dlg.onKey(key('backspace'));
    expect(dlg.filter()).toBe('pa');
  });

  test('ctrl+u clears the filter', () => {
    const dlg = make();
    type(dlg, 'pal');
    dlg.onKey(key('u', ['ctrl']));
    expect(dlg.filter()).toBe('');
    expect(dlg.filtered()).toHaveLength(8);
  });

  test('down / up move the selection and clamp at the ends', () => {
    const dlg = make();
    expect(dlg.selectedIndex()).toBe(0);
    dlg.onKey(key('down'));
    expect(dlg.selectedIndex()).toBe(1);
    dlg.onKey(key('up'));
    dlg.onKey(key('up'));
    expect(dlg.selectedIndex()).toBe(0);
    for (let i = 0; i < 20; i++) dlg.onKey(key('down'));
    expect(dlg.selectedIndex()).toBe(7);
  });

  test('ctrl+n / ctrl+p also move the selection', () => {
    const dlg = make();
    dlg.onKey(key('n', ['ctrl']));
    expect(dlg.selectedIndex()).toBe(1);
    dlg.onKey(key('p', ['ctrl']));
    expect(dlg.selectedIndex()).toBe(0);
  });

  test('tab moves forward, shift+tab moves back', () => {
    const dlg = make();
    dlg.onKey(key('tab'));
    expect(dlg.selectedIndex()).toBe(1);
    dlg.onKey(key('tab', ['shift']));
    expect(dlg.selectedIndex()).toBe(0);
  });

  test('home / end jump to the first / last entry', () => {
    const dlg = make();
    dlg.onKey(key('end'));
    expect(dlg.selectedIndex()).toBe(7);
    dlg.onKey(key('home'));
    expect(dlg.selectedIndex()).toBe(0);
  });

  test('changing the filter resets the selection', () => {
    const dlg = make();
    dlg.onKey(key('down'));
    dlg.onKey(key('down'));
    expect(dlg.selectedIndex()).toBe(2);
    type(dlg, 'm');
    expect(dlg.selectedIndex()).toBe(0);
  });

  test('selected() returns the highlighted entry', () => {
    const dlg = make();
    dlg.onKey(key('end'));
    // Sorted by first key: '?' < 'alt+t' < 'ctrl+…' < 'esc', so 'esc' is last.
    expect(dlg.selected()?.action).toBe('interrupt');
  });

  test('navigation on an empty result set is safe', () => {
    const dlg = make();
    type(dlg, 'zzzz');
    expect(() => {
      dlg.onKey(key('down'));
      dlg.onKey(key('up'));
      dlg.onKey(key('end'));
    }).not.toThrow();
    expect(dlg.selected()).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Activation & dismissal                                              */
/* ------------------------------------------------------------------ */

describe('which-key — activation & dismissal', () => {
  test('enter runs the highlighted action and closes', async () => {
    const seen: string[] = [];
    let closed = 0;
    const dlg = make({ onAction: (a) => seen.push(a), onClose: () => closed++ });
    type(dlg, 'palette');
    dlg.onKey(key('enter'));
    expect(seen).toEqual(['palette']);
    expect(closed).toBe(1);
    expect(dlg.visible).toBe(false);
    expect(await dlg.result).toBe('palette');
  });

  test('enter on an empty result set just closes', async () => {
    const seen: string[] = [];
    const dlg = make({ onAction: (a) => seen.push(a) });
    type(dlg, 'zzzz');
    dlg.onKey(key('enter'));
    expect(seen).toEqual([]);
    expect(dlg.visible).toBe(false);
    expect(await dlg.result).toBeNull();
  });

  test('esc closes without running anything', async () => {
    const seen: string[] = [];
    let closed = 0;
    const dlg = make({ onAction: (a) => seen.push(a), onClose: () => closed++ });
    dlg.onKey(key('esc'));
    expect(seen).toEqual([]);
    expect(closed).toBe(1);
    expect(await dlg.result).toBeNull();
  });

  test('typing ? on an empty filter closes the dialog', () => {
    const dlg = make();
    dlg.onKey(key('char', [], '?'));
    expect(dlg.visible).toBe(false);
  });

  test('? inside a filter is treated as text', () => {
    const dlg = make();
    type(dlg, 'a');
    dlg.onKey(key('char', [], '?'));
    expect(dlg.visible).toBe(true);
    expect(dlg.filter()).toBe('a?');
  });

  test('dismiss() is idempotent and resolves the result once', async () => {
    let closed = 0;
    const dlg = make({ onClose: () => closed++ });
    dlg.dismiss();
    dlg.dismiss();
    expect(closed).toBe(1);
    expect(await dlg.result).toBeNull();
  });

  test('activating twice only fires the callback once', () => {
    const seen: string[] = [];
    const dlg = make({ onAction: (a) => seen.push(a) });
    dlg.onKey(key('enter'));
    dlg.onKey(key('enter'));
    expect(seen).toHaveLength(1);
  });

  test('all keys are consumed so nothing leaks to the editor', () => {
    const dlg = make();
    expect(dlg.onKey(key('f5'))).toBe(true);
    expect(dlg.onKey(key('char', [], 'x'))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Mouse                                                               */
/* ------------------------------------------------------------------ */

describe('which-key — mouse', () => {
  function rendered() {
    const dlg = make();
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    return dlg;
  }

  test('clicking a row activates that binding', () => {
    const seen: string[] = [];
    const dlg = new WhichKeyDialog(BINDINGS, { onAction: (a) => seen.push(a) });
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));

    // First entry lives on the first content row (y = 3), first column.
    const click: MouseEvent = { kind: 'down', x: 2, y: 3, button: 0 };
    expect(dlg.onMouse(click)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(dlg.entries()[0]!.action);
  });

  test('scroll wheel moves the selection', () => {
    const dlg = rendered();
    dlg.onMouse({ kind: 'scroll-down', x: 2, y: 3, button: 0 });
    expect(dlg.selectedIndex()).toBe(1);
    dlg.onMouse({ kind: 'scroll-up', x: 2, y: 3, button: 0 });
    expect(dlg.selectedIndex()).toBe(0);
  });

  test('clicks outside the content area are ignored', () => {
    const seen: string[] = [];
    const dlg = new WhichKeyDialog(BINDINGS, { onAction: (a) => seen.push(a) });
    dlg.rect = { x: 0, y: 0, w: 80, h: 20 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));
    expect(dlg.onMouse({ kind: 'down', x: 2, y: 0, button: 0 })).toBe(false);
    expect(seen).toEqual([]);
  });

  test('mouse before the first render is a no-op', () => {
    const dlg = make();
    expect(dlg.onMouse({ kind: 'down', x: 2, y: 3, button: 0 })).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Scrolling in a short viewport                                       */
/* ------------------------------------------------------------------ */

describe('which-key — scrolling', () => {
  test('keeps the selection visible in a short viewport', () => {
    const many: Record<string, string[]> = {};
    for (let i = 0; i < 40; i++) many[`action_${String(i).padStart(2, '0')}`] = [`ctrl+x ${i}`];
    const dlg = new WhichKeyDialog(many);
    dlg.rect = { x: 0, y: 0, w: 80, h: 8 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));

    for (let i = 0; i < 30; i++) dlg.onKey(key('down'));
    dlg.render(ctx(buf));

    const dump = buf.dump();
    const selected = dlg.selected();
    expect(selected).not.toBeNull();
    expect(dump).toContain(selected!.keys[0]!);
  });

  test('page down advances by a viewport', () => {
    const many: Record<string, string[]> = {};
    for (let i = 0; i < 40; i++) many[`action_${String(i).padStart(2, '0')}`] = [`ctrl+x ${i}`];
    const dlg = new WhichKeyDialog(many);
    dlg.rect = { x: 0, y: 0, w: 80, h: 10 };
    const buf = new FakeBuffer(80, 24);
    dlg.render(ctx(buf));

    dlg.onKey(key('pagedown'));
    expect(dlg.selectedIndex()).toBeGreaterThan(0);
    dlg.onKey(key('pageup'));
    expect(dlg.selectedIndex()).toBe(0);
  });
});
