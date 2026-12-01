import { describe, expect, test } from 'bun:test';
import { QuestionDialog } from '../src/tui/dialogs/question.ts';
import type { KeyEvent, KeyMod } from '../src/tui/term/keys.ts';
import type { Cell, Style } from '../src/tui/term/buffer.ts';
import type { RenderCtx } from '../src/tui/ui/component.ts';
import type { Theme } from '../src/tui/theme.ts';
import type { QuestionAnswer, QuestionRequest } from '../src/tui/client.ts';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

class FakeBuffer {
  readonly cols: number;
  readonly rows: number;
  readonly cells: Cell[][];

  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} }) as Cell),
    );
  }

  private put(x: number, y: number, ch: string, style: Style = {}): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const row = this.cells[y];
    if (!row) return;
    row[x] = { ch, style };
  }

  set(x: number, y: number, ch: string, style?: Style): void {
    this.put(x, y, ch, style);
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.put(x + dx, y + dy, ch, style);
    }
  }

  text(x: number, y: number, s: string, style?: Style): void {
    let cx = x;
    for (const ch of Array.from(s)) {
      this.put(cx, y, ch, style);
      cx += 1;
    }
  }

  clear(style?: Style): void {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }

  /** Plain-text snapshot of the whole buffer. */
  dump(): string {
    return this.cells.map((row) => row.map((c) => c.ch).join('').replace(/\s+$/, '')).join('\n');
  }
}

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: 'ansi0',
    fg: 'ansi7',
    muted: 'ansi8',
    accent: 'ansi6',
    error: 'ansi1',
    warn: 'ansi3',
    success: 'ansi2',
    diffAdd: 'ansi2',
    diffDel: 'ansi1',
    diffWord: 'ansi3',
    codeBg: 'ansi0',
    user: 'ansi6',
    assistant: 'ansi7',
    tool: 'ansi5',
    thinking: 'ansi8',
    perm: 'ansi3',
    border: 'ansi8',
    sel: 'ansi4',
  },
};

function ctx(buf: FakeBuffer): RenderCtx {
  return { buf: buf as unknown as RenderCtx['buf'], theme, focused: true, now: 0 };
}

function key(k: string, mods: KeyMod[] = [], char?: string): KeyEvent {
  const e: KeyEvent = { key: k, mods };
  if (char !== undefined) e.char = char;
  return e;
}

function typeText(d: QuestionDialog, s: string): void {
  for (const ch of Array.from(s)) d.onKey(key('char', [], ch));
}

function makeReq(over: Partial<QuestionRequest> = {}): QuestionRequest {
  return {
    header: 'Database',
    text: 'Which database should the project use?',
    options: ['Postgres', 'SQLite', 'MySQL'],
    ...over,
  };
}

function collect(): { cb: (a: QuestionAnswer) => void; answers: QuestionAnswer[] } {
  const answers: QuestionAnswer[] = [];
  return { cb: (a) => answers.push(a), answers };
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('QuestionDialog', () => {
  test('renders header, question text and every option', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.rect = { x: 0, y: 0, w: 60, h: 0 };
    const buf = new FakeBuffer();
    d.render(ctx(buf));
    const screen = buf.dump();
    expect(screen).toContain('Database');
    expect(screen).toContain('Which database');
    expect(screen).toContain('Postgres');
    expect(screen).toContain('SQLite');
    expect(screen).toContain('MySQL');
    expect(screen).toContain('answer:');
    // Box chrome is drawn.
    expect(screen).toContain('┌');
    expect(screen).toContain('┘');
  });

  test('arrow keys move the cursor and clamp at the edges', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    expect(d.cursorIndex).toBe(0);
    d.onKey(key('up'));
    expect(d.cursorIndex).toBe(0);
    d.onKey(key('down'));
    expect(d.cursorIndex).toBe(1);
    d.onKey(key('down'));
    d.onKey(key('down'));
    d.onKey(key('down'));
    expect(d.cursorIndex).toBe(2);
    d.onKey(key('home'));
    expect(d.cursorIndex).toBe(0);
    d.onKey(key('end'));
    expect(d.cursorIndex).toBe(2);
  });

  test('ctrl+p / ctrl+n also navigate', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('n', ['ctrl']));
    expect(d.cursorIndex).toBe(1);
    d.onKey(key('p', ['ctrl']));
    expect(d.cursorIndex).toBe(0);
  });

  test('single-select: space picks one, enter submits it', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('down'));
    d.onKey(key(' '));
    expect(d.selectedOptions()).toEqual(['SQLite']);
    // Picking another replaces the first in single mode.
    d.onKey(key('down'));
    d.onKey(key(' '));
    expect(d.selectedOptions()).toEqual(['MySQL']);
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: ['MySQL'] }]);
    expect(d.isSettled).toBe(true);
  });

  test('enter on an untouched list submits the focused option', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: ['Postgres'] }]);
  });

  test('multi-select toggles several options', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq({ multi: true }), cb);
    d.onKey(key(' '));
    d.onKey(key('down'));
    d.onKey(key('down'));
    d.onKey(key(' '));
    expect(d.selectedOptions()).toEqual(['Postgres', 'MySQL']);
    // Toggling again removes it.
    d.onKey(key(' '));
    expect(d.selectedOptions()).toEqual(['Postgres']);
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: ['Postgres'] }]);
  });

  test('multi-select renders checkboxes and reflects state', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq({ multi: true }), cb);
    d.rect = { x: 0, y: 0, w: 60, h: 0 };
    d.onKey(key(' '));
    const buf = new FakeBuffer();
    d.render(ctx(buf));
    const screen = buf.dump();
    expect(screen).toContain('[x] Postgres');
    expect(screen).toContain('[ ] SQLite');
  });

  test('free text is always allowed and submitted alongside selection', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    typeText(d, 'or DuckDB');
    expect(d.focusMode).toBe('text');
    expect(d.freeTextValue).toBe('or DuckDB');
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: [], freeText: 'or DuckDB' }]);
  });

  test('free text combines with a selected option', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key(' ')); // select Postgres
    typeText(d, 'but with pgvector');
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: ['Postgres'], freeText: 'but with pgvector' }]);
  });

  test('backspace edits free text; ctrl+u clears it', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    typeText(d, 'abc');
    d.onKey(key('backspace'));
    expect(d.freeTextValue).toBe('ab');
    d.onKey(key('u', ['ctrl']));
    expect(d.freeTextValue).toBe('');
  });

  test('tab toggles focus between options and free text', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    expect(d.focusMode).toBe('options');
    d.onKey(key('tab'));
    expect(d.focusMode).toBe('text');
    d.onKey(key('tab'));
    expect(d.focusMode).toBe('options');
  });

  test('a question with no options starts in free-text mode', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq({ options: [] }), cb);
    expect(d.focusMode).toBe('text');
    typeText(d, 'custom');
    d.onKey(key('enter'));
    expect(answers).toEqual([{ selected: [], freeText: 'custom' }]);
  });

  test('enter with nothing selected and no text keeps the dialog open', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq({ options: [] }), cb);
    d.onKey(key('enter'));
    expect(answers).toEqual([]);
    expect(d.isSettled).toBe(false);
  });

  test('esc dismisses with an empty answer', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('esc'));
    expect(answers).toEqual([{ selected: [] }]);
    expect(d.isSettled).toBe(true);
    expect(d.visible).toBe(false);
  });

  test('dismiss() settles exactly once', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.dismiss();
    d.dismiss();
    d.onKey(key('enter'));
    expect(answers).toHaveLength(1);
  });

  test('result promise resolves with the answer', async () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('down'));
    d.onKey(key(' '));
    d.onKey(key('enter'));
    await expect(d.result).resolves.toEqual({ selected: ['SQLite'] });
  });

  test('keys after settling are ignored', () => {
    const { cb, answers } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.onKey(key('enter'));
    expect(d.onKey(key('enter'))).toBe(false);
    expect(answers).toHaveLength(1);
  });

  test('long question text wraps inside the box', () => {
    const { cb } = collect();
    const long = 'x'.repeat(200);
    const d = new QuestionDialog(makeReq({ text: long }), cb);
    d.rect = { x: 0, y: 0, w: 40, h: 0 };
    const buf = new FakeBuffer();
    d.render(ctx(buf));
    const lines = buf.dump().split('\n');
    for (const line of lines) {
      expect(Array.from(line).length).toBeLessThanOrEqual(40);
    }
    // The wrapped text is present across multiple rows.
    const joined = lines.join('');
    expect(joined).toContain('xxxx');
  });

  test('renders at an offset rect without bleeding outside', () => {
    const { cb } = collect();
    const d = new QuestionDialog(makeReq(), cb);
    d.rect = { x: 5, y: 3, w: 40, h: 0 };
    const buf = new FakeBuffer(60, 20);
    d.render(ctx(buf));
    const top = buf.cells[3]?.map((c) => c.ch).join('') ?? '';
    expect(top.slice(5, 6)).toBe('┌');
    // Nothing painted above the rect.
    expect(buf.cells[2]?.every((c) => c.ch === ' ')).toBe(true);
  });
});
