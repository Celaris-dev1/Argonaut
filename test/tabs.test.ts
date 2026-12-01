import { describe, expect, test } from 'bun:test';
import { TabBar, type Cell, type Style, type TabBuffer } from '../src/tui/components/tabs';

class FakeBuffer implements TabBuffer {
  cells: Cell[][];
  constructor(public cols: number, public rows: number) {
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} as Style })),
    );
  }
  set(x: number, y: number, ch: string, style?: Style): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.cells[y]![x] = { ch, style: style ?? ({} as Style) };
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
  }
  text(x: number, y: number, s: string, style?: Style): void {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i]!, style);
  }
  clear(style?: Style): void {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }
  line(y: number): string {
    return this.cells[y]!.map((c) => c.ch).join('');
  }
}

const theme = {
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    accent: '#ff8800',
    sel: '#333333',
    border: '#444444',
  },
};

function ctx(buf: FakeBuffer) {
  return { buf, theme, focused: true, now: 0 };
}

describe('TabBar', () => {
  test('add tabs and activate', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'Session A' });
    bar.add({ id: 'b', title: 'Session B' });
    expect(bar.activeId()).toBe('a');
    bar.activate('b');
    expect(bar.activeId()).toBe('b');
    expect(bar.tabsList().map((t) => t.title)).toEqual(['Session A', 'Session B']);
  });

  test('activate unknown id is a no-op', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.activate('nope');
    expect(bar.activeId()).toBe('a');
  });

  test('close removes tab and activates neighbor', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.add({ id: 'b', title: 'B' });
    bar.add({ id: 'c', title: 'C' });
    bar.activate('b');
    const closed: string[] = [];
    bar.onClose = (id) => closed.push(id);
    bar.close('b');
    expect(closed).toEqual(['b']);
    expect(bar.activeId()).toBe('c');
    expect(bar.tabsList().map((t) => t.id)).toEqual(['a', 'c']);
  });

  test('closing last tab clears active', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.close('a');
    expect(bar.activeId()).toBe('');
    expect(bar.tabsList()).toEqual([]);
  });

  test('dirty indicator renders and clears on activate', () => {
    const bar = new TabBar();
    bar.rect = { x: 0, y: 0, w: 60, h: 1 };
    bar.add({ id: 'a', title: 'A' });
    bar.add({ id: 'b', title: 'B' });
    bar.setDirty('b', true);
    expect(bar.dirtyTabs()).toEqual(['b']);

    const buf = new FakeBuffer(60, 1);
    bar.render(ctx(buf));
    const line = buf.line(0);
    expect(line).toContain('\u25CF'); // dirty glyph present
    expect(line).toContain('B');

    bar.activate('b');
    expect(bar.dirtyTabs()).toEqual([]);
    const buf2 = new FakeBuffer(60, 1);
    bar.render(ctx(buf2));
    expect(buf2.line(0)).not.toContain('\u25CF');
  });

  test('setDirty(false) clears without activating', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.setDirty('a', true);
    bar.setDirty('a', false);
    expect(bar.dirtyTabs()).toEqual([]);
  });

  test('long titles are truncated with ellipsis', () => {
    const bar = new TabBar();
    bar.rect = { x: 0, y: 0, w: 20, h: 1 };
    bar.add({ id: 'a', title: 'a-very-long-session-title-that-overflows' });
    const buf = new FakeBuffer(20, 1);
    bar.render(ctx(buf));
    const line = buf.line(0);
    expect(line).toContain('\u2026');
    expect(line.length).toBeLessThanOrEqual(20);
  });

  test('mouse click activates tab, click on close glyph closes it', () => {
    const bar = new TabBar();
    bar.rect = { x: 0, y: 0, w: 60, h: 1 };
    bar.add({ id: 'a', title: 'Alpha' });
    bar.add({ id: 'b', title: 'Beta' });
    const buf = new FakeBuffer(60, 1);
    bar.render(ctx(buf));
    const line = buf.line(0);
    const betaX = line.indexOf('Beta');
    const closeX = line.indexOf('\u00D7', betaX);

    expect(bar.onMouse({ kind: 'down', x: betaX, y: 0, button: 0 })).toBe(true);
    expect(bar.activeId()).toBe('b');

    // re-render after activation, then close via its × glyph
    const buf2 = new FakeBuffer(60, 1);
    bar.render(ctx(buf2));
    const line2 = buf2.line(0);
    const bClose = line2.indexOf('\u00D7', line2.indexOf('Beta'));
    expect(bar.onMouse({ kind: 'down', x: bClose, y: 0, button: 0 })).toBe(true);
    expect(bar.tabsList().map((t) => t.id)).toEqual(['a']);
    expect(bar.activeId()).toBe('a');
  });

  test('mouse click outside tabs returns false', () => {
    const bar = new TabBar();
    bar.rect = { x: 0, y: 0, w: 60, h: 1 };
    bar.add({ id: 'a', title: 'A' });
    const buf = new FakeBuffer(60, 1);
    bar.render(ctx(buf));
    expect(bar.onMouse({ kind: 'down', x: 59, y: 0, button: 0 })).toBe(false);
  });

  test('cycle moves active tab with wraparound', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.add({ id: 'b', title: 'B' });
    bar.add({ id: 'c', title: 'C' });
    bar.cycle(1);
    expect(bar.activeId()).toBe('b');
    bar.cycle(1);
    expect(bar.activeId()).toBe('c');
    bar.cycle(1);
    expect(bar.activeId()).toBe('a');
    bar.cycle(-1);
    expect(bar.activeId()).toBe('c');
  });

  test('key left/right cycles', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.add({ id: 'b', title: 'B' });
    expect(bar.onKey({ key: 'right' })).toBe(true);
    expect(bar.activeId()).toBe('b');
    expect(bar.onKey({ key: 'left' })).toBe(true);
    expect(bar.activeId()).toBe('a');
    expect(bar.onKey({ key: 'x' })).toBe(false);
  });

  test('invalidate/needsRender dirty-flag lifecycle', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    expect(bar.needsRender()).toBe(true);
    const buf = new FakeBuffer(40, 1);
    bar.rect = { x: 0, y: 0, w: 40, h: 1 };
    bar.render(ctx(buf));
    expect(bar.needsRender()).toBe(false);
    bar.rename('a', 'Renamed');
    expect(bar.needsRender()).toBe(true);
    bar.render(ctx(buf));
    expect(buf.line(0)).toContain('Renamed');
    expect(bar.needsRender()).toBe(false);
  });

  test('re-adding same id renames instead of duplicating', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'First' });
    bar.add({ id: 'a', title: 'Second' });
    expect(bar.tabsList()).toHaveLength(1);
    expect(bar.tabsList()[0]!.title).toBe('Second');
  });

  test('onActivate callback fires only on actual change', () => {
    const bar = new TabBar();
    bar.add({ id: 'a', title: 'A' });
    bar.add({ id: 'b', title: 'B' });
    const fired: string[] = [];
    bar.onActivate = (id) => fired.push(id);
    bar.activate('b');
    bar.activate('b');
    expect(fired).toEqual(['b']);
  });
});
