import { describe, expect, test } from 'bun:test';
import { SessionListDialog } from '../src/tui/dialogs/sessions.ts';
import type { SessionMeta } from '../src/core/types.ts';
import type { KeyEvent, KeyMod } from '../src/tui/term/keys.ts';
import type { MouseEvent } from '../src/tui/term/mouse.ts';
import type { RenderCtx } from '../src/tui/ui/component.ts';
import type { CellBuffer, Style } from '../src/tui/term/buffer.ts';
import type { Theme } from '../src/tui/theme.ts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

/** Minimal in-memory CellBuffer double: records glyphs in a char grid. */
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
  return {
    buf: buf as unknown as CellBuffer,
    theme: THEME,
    focused: true,
    now: 0,
  };
}

function key(k: string, mods: KeyMod[] = [], char?: string): KeyEvent {
  return { key: k, mods, char };
}

function typeText(d: SessionListDialog, s: string): void {
  for (const ch of Array.from(s)) d.onKey(key('char', [], ch));
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function meta(over: Partial<SessionMeta> & { id: string }): SessionMeta {
  return {
    projectDir: '/repo',
    title: over.id,
    agent: 'build',
    model: 'fake/model',
    createdAt: 1_000,
    updatedAt: 1_000,
    archived: false,
    ...over,
  };
}

function fixture(): SessionMeta[] {
  return [
    meta({ id: 'root-a', title: 'Fix the parser', updatedAt: 5_000 }),
    meta({ id: 'child-a1', title: 'Subagent: tests', parentId: 'root-a', updatedAt: 4_000 }),
    meta({ id: 'child-a2', title: 'Subagent: docs', parentId: 'root-a', updatedAt: 3_000 }),
    meta({ id: 'root-b', title: 'Refactor storage', updatedAt: 2_000 }),
    meta({ id: 'old-c', title: 'Ancient work', updatedAt: 500, archived: true }),
  ];
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('SessionListDialog — rendering', () => {
  test('renders a bordered list with the session count', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 16 };
    const buf = new FakeBuffer(60, 16);
    d.render(ctx(buf));

    const out = buf.dump();
    expect(out).toContain('Sessions (4)'); // archived hidden by default
    expect(out).toContain('Fix the parser');
    expect(out).toContain('Refactor storage');
    expect(out).not.toContain('Ancient work');
    expect(buf.line(0).startsWith('┌')).toBe(true);
    expect(buf.line(15).startsWith('└')).toBe(true);
  });

  test('indents child sessions under their parent', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 70, h: 16 };
    const buf = new FakeBuffer(70, 16);
    d.render(ctx(buf));

    const rows = d.rows();
    expect(rows.map((r) => r.id)).toEqual(['root-a', 'child-a1', 'child-a2', 'root-b']);
    expect(rows[0]!.depth).toBe(0);
    expect(rows[1]!.depth).toBe(1);
    expect(rows[2]!.depth).toBe(1);

    // The child line must start further right than the parent line.
    const parentLine = buf.grid.find((r) => r.join('').includes('Fix the parser'))!.join('');
    const childLine = buf.grid.find((r) => r.join('').includes('Subagent: tests'))!.join('');
    expect(childLine.indexOf('Subagent')).toBeGreaterThan(parentLine.indexOf('Fix the parser'));
  });

  test('shows archived sessions when toggled', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 70, h: 16 };
    d.onKey(key('t', ['ctrl']));
    expect(d.archivedVisible()).toBe(true);

    const buf = new FakeBuffer(70, 16);
    d.render(ctx(buf));
    expect(buf.dump()).toContain('Ancient work');
    expect(buf.dump()).toContain('[archived]');
  });

  test('renders an empty-state message', () => {
    const d = new SessionListDialog([], () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 12 };
    const buf = new FakeBuffer(60, 12);
    d.render(ctx(buf));
    expect(buf.dump()).toContain('No sessions yet.');
  });

  test('renders a no-match message for a failing search', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 12 };
    d.setQuery('zzzz');
    const buf = new FakeBuffer(60, 12);
    d.render(ctx(buf));
    expect(buf.dump()).toContain('No sessions match your search.');
  });
});

describe('SessionListDialog — search', () => {
  test('typing filters the list', () => {
    const d = new SessionListDialog(fixture(), () => {});
    typeText(d, 'refactor');
    expect(d.query_()).toBe('refactor');
    expect(d.rows().map((r) => r.id)).toEqual(['root-b']);
  });

  test('search matches agent and model too', () => {
    const sessions = [
      meta({ id: 'a', title: 'one', agent: 'plan' }),
      meta({ id: 'b', title: 'two', agent: 'build', model: 'anthropic/claude' }),
    ];
    const d = new SessionListDialog(sessions, () => {});
    typeText(d, 'anthropic');
    expect(d.rows().map((r) => r.id)).toEqual(['b']);
  });

  test('backspace removes characters and Ctrl+U clears', () => {
    const d = new SessionListDialog(fixture(), () => {});
    typeText(d, 'abc');
    d.onKey(key('backspace'));
    expect(d.query_()).toBe('ab');
    d.onKey(key('u', ['ctrl']));
    expect(d.query_()).toBe('');
    expect(d.rows().length).toBe(4);
  });

  test('a child whose parent is filtered out becomes a root', () => {
    const d = new SessionListDialog(fixture(), () => {});
    typeText(d, 'docs');
    const rows = d.rows();
    expect(rows.map((r) => r.id)).toEqual(['child-a2']);
    expect(rows[0]!.depth).toBe(0);
  });
});

describe('SessionListDialog — selection & resume', () => {
  test('arrow keys move the selection', () => {
    const d = new SessionListDialog(fixture(), () => {});
    expect(d.selectedId()).toBe('root-a');
    d.onKey(key('down'));
    expect(d.selectedId()).toBe('child-a1');
    d.onKey(key('up'));
    expect(d.selectedId()).toBe('root-a');
    d.onKey(key('end'));
    expect(d.selectedId()).toBe('root-b');
    d.onKey(key('home'));
    expect(d.selectedId()).toBe('root-a');
  });

  test('selection clamps at the ends', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.onKey(key('up'));
    expect(d.selectedId()).toBe('root-a');
    d.onKey(key('end'));
    d.onKey(key('down'));
    expect(d.selectedId()).toBe('root-b');
  });

  test('Enter resumes the selected session and resolves the result', async () => {
    const picked: (string | null)[] = [];
    const d = new SessionListDialog(fixture(), (id) => picked.push(id));
    d.onKey(key('down'));
    d.onKey(key('enter'));
    expect(picked).toEqual(['child-a1']);
    expect(await d.result).toBe('child-a1');
  });

  test('Esc dismisses with null', async () => {
    const picked: (string | null)[] = [];
    const d = new SessionListDialog(fixture(), (id) => picked.push(id));
    d.onKey(key('esc'));
    expect(picked).toEqual([null]);
    expect(await d.result).toBe(null);
  });

  test('Enter on an empty list does nothing', () => {
    const picked: (string | null)[] = [];
    const d = new SessionListDialog([], (id) => picked.push(id));
    d.onKey(key('enter'));
    expect(picked).toEqual([]);
  });

  test('mouse click selects a row', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 16 };
    // list starts at y=3, so y=4 is the second row (child-a1)
    const ev: MouseEvent = { kind: 'down', x: 5, y: 4, button: 0 };
    d.onMouse(ev);
    expect(d.selectedId()).toBe('child-a1');
  });

  test('scroll wheel moves the selection', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 16 };
    d.onMouse({ kind: 'scroll-down', x: 5, y: 5, button: 0 });
    expect(d.selectedId()).toBe('child-a1');
    d.onMouse({ kind: 'scroll-up', x: 5, y: 5, button: 0 });
    expect(d.selectedId()).toBe('root-a');
  });
});

describe('SessionListDialog — archive / delete / rename', () => {
  test('Ctrl+A archives the selected session and hides it', () => {
    const archived: string[] = [];
    const d = new SessionListDialog(fixture(), () => {}, { onArchive: (id) => archived.push(id) });
    d.onKey(key('a', ['ctrl']));
    expect(archived).toEqual(['root-a']);
    expect(d.rows().map((r) => r.id)).toEqual(['child-a1', 'child-a2', 'root-b']);
  });

  test('archived sessions reappear when archived view is on', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.onKey(key('a', ['ctrl']));
    d.onKey(key('t', ['ctrl']));
    const ids = d.rows().map((r) => r.id);
    expect(ids).toContain('root-a');
    expect(d.rows().find((r) => r.id === 'root-a')!.archived).toBe(true);
  });

  test('Ctrl+D deletes the selected session', () => {
    const deleted: string[] = [];
    const d = new SessionListDialog(fixture(), () => {}, { onDelete: (id) => deleted.push(id) });
    d.onKey(key('d', ['ctrl']));
    expect(deleted).toEqual(['root-a']);
    expect(d.rows().map((r) => r.id)).toEqual(['child-a1', 'child-a2', 'root-b']);
  });

  test('deleting a parent promotes its children to roots', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.onKey(key('d', ['ctrl']));
    const rows = d.rows();
    expect(rows.map((r) => r.id)).toEqual(['child-a1', 'child-a2', 'root-b']);
    expect(rows.every((r) => r.depth === 0)).toBe(true);
  });

  test('Ctrl+R renames: typing then Enter commits', () => {
    const renamed: Array<[string, string]> = [];
    const d = new SessionListDialog(fixture(), () => {}, {
      onRename: (id, title) => renamed.push([id, title]),
    });
    d.onKey(key('r', ['ctrl']));
    expect(d.isRenaming()).toBe(true);
    // Existing title is pre-filled; clear it then type a new one.
    for (let i = 0; i < 20; i++) d.onKey(key('backspace'));
    typeText(d, 'Renamed session');
    d.onKey(key('enter'));
    expect(d.isRenaming()).toBe(false);
    expect(renamed).toEqual([['root-a', 'Renamed session']]);
    expect(d.rows()[0]!.title).toBe('Renamed session');
  });

  test('Esc cancels a rename without committing', () => {
    const renamed: Array<[string, string]> = [];
    const d = new SessionListDialog(fixture(), () => {}, {
      onRename: (id, title) => renamed.push([id, title]),
    });
    d.onKey(key('r', ['ctrl']));
    typeText(d, 'zzz');
    d.onKey(key('esc'));
    expect(d.isRenaming()).toBe(false);
    expect(renamed).toEqual([]);
    expect(d.rows()[0]!.title).toBe('Fix the parser');
  });

  test('rename mode swallows search characters', () => {
    const d = new SessionListDialog(fixture(), () => {});
    d.onKey(key('r', ['ctrl']));
    typeText(d, 'x');
    expect(d.query_()).toBe('');
    expect(d.isRenaming()).toBe(true);
  });

  test('an empty rename is ignored', () => {
    const renamed: Array<[string, string]> = [];
    const d = new SessionListDialog(fixture(), () => {}, {
      onRename: (id, title) => renamed.push([id, title]),
    });
    d.onKey(key('r', ['ctrl']));
    for (let i = 0; i < 40; i++) d.onKey(key('backspace'));
    d.onKey(key('enter'));
    expect(renamed).toEqual([]);
    expect(d.rows()[0]!.title).toBe('Fix the parser');
  });
});

describe('SessionListDialog — tree ordering', () => {
  test('siblings sort by most recently updated', () => {
    const sessions = [
      meta({ id: 'p', title: 'parent', updatedAt: 100 }),
      meta({ id: 'c-old', title: 'old child', parentId: 'p', updatedAt: 10 }),
      meta({ id: 'c-new', title: 'new child', parentId: 'p', updatedAt: 90 }),
    ];
    const d = new SessionListDialog(sessions, () => {});
    expect(d.rows().map((r) => r.id)).toEqual(['p', 'c-new', 'c-old']);
  });

  test('deeply nested children are indented progressively', () => {
    const sessions = [
      meta({ id: 'a', title: 'a', updatedAt: 100 }),
      meta({ id: 'b', title: 'b', parentId: 'a', updatedAt: 90 }),
      meta({ id: 'c', title: 'c', parentId: 'b', updatedAt: 80 }),
    ];
    const d = new SessionListDialog(sessions, () => {});
    expect(d.rows().map((r) => r.depth)).toEqual([0, 1, 2]);
  });

  test('a parent cycle does not hang or duplicate rows', () => {
    const sessions = [
      meta({ id: 'x', title: 'x', parentId: 'y', updatedAt: 100 }),
      meta({ id: 'y', title: 'y', parentId: 'x', updatedAt: 90 }),
    ];
    const d = new SessionListDialog(sessions, () => {});
    const ids = d.rows().map((r) => r.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('SessionListDialog — scrolling', () => {
  test('keeps the selection visible in a short viewport', () => {
    const many: SessionMeta[] = [];
    for (let i = 0; i < 30; i++) many.push(meta({ id: `s${i}`, title: `session ${i}`, updatedAt: 1000 - i }));
    const d = new SessionListDialog(many, () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 10 };
    const buf = new FakeBuffer(60, 10);

    d.onKey(key('end'));
    d.render(ctx(buf));
    expect(buf.dump()).toContain('session 29');

    d.onKey(key('home'));
    d.render(ctx(buf));
    expect(buf.dump()).toContain('session 0');
  });

  test('page down advances by a viewport', () => {
    const many: SessionMeta[] = [];
    for (let i = 0; i < 30; i++) many.push(meta({ id: `s${i}`, title: `session ${i}`, updatedAt: 1000 - i }));
    const d = new SessionListDialog(many, () => {});
    d.rect = { x: 0, y: 0, w: 60, h: 10 };
    d.onKey(key('pagedown'));
    expect(d.selectedId()).toBe('s5');
  });
});
