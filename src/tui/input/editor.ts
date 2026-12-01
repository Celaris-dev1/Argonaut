/**
 * editor-core: multiline input editor for the Argonaut TUI.
 *
 * Owns:
 *  - multiline text buffer with cursor + selection
 *  - newline insertion via Shift/Ctrl/Alt+Enter, Ctrl+J, and trailing-backslash Enter
 *  - cursor movement (arrows, home/end, word motions)
 *  - kill ring hooks (pushKill / yank) consumed by EmacsBindings
 *
 * Structurally compatible with the wave-2 `Component` contract (render/onKey/
 * invalidate/rect/visible) without importing the ui-core module, so it can be
 * tested and integrated independently.
 */

export interface KeyMod {
  kind: 'ctrl' | 'alt' | 'shift';
}
export interface EditorKey {
  key: string; // 'enter','backspace','delete','left','right','up','down','home','end','char','tab'
  char?: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export interface Cursor {
  row: number;
  col: number;
}

export interface Selection {
  anchor: Cursor;
  head: Cursor;
}

export interface RenderCtx {
  buf: {
    text(x: number, y: number, s: string): void;
    set(x: number, y: number, ch: string): void;
    fill(x: number, y: number, w: number, h: number, ch: string): void;
  };
  focused: boolean;
  now: number;
}

const KILL_RING_MAX = 16;

export class Editor {
  rect = { x: 0, y: 0, w: 80, h: 5 };
  visible = true;

  onSubmit?: (text: string) => void;

  private lines: string[] = [''];
  private cur: Cursor = { row: 0, col: 0 };
  private anchor: Cursor | null = null;
  private kills: string[] = [];
  private killIndex = -1;
  private lastYankWasKill = false;
  private dirty = true;

  // ---- state accessors -------------------------------------------------

  value(): string {
    return this.lines.join('\n');
  }

  setValue(s: string): void {
    this.lines = s.length === 0 ? [''] : s.split('\n');
    this.clampCursor();
    this.anchor = null;
    this.touch();
  }

  clear(): void {
    this.lines = [''];
    this.cur = { row: 0, col: 0 };
    this.anchor = null;
    this.touch();
  }

  cursor(): Cursor {
    return { ...this.cur };
  }

  setCursor(row: number, col: number): void {
    this.cur = this.clampPos({ row, col });
    this.touch();
  }

  hasSelection(): boolean {
    if (!this.anchor) return false;
    return (
      this.anchor.row !== this.cur.row || this.anchor.col !== this.cur.col
    );
  }

  selection(): Selection | null {
    if (!this.hasSelection() || !this.anchor) return null;
    return { anchor: { ...this.anchor }, head: { ...this.cur } };
  }

  selectedText(): string {
    if (!this.anchor) return '';
    const a = this.ordered(this.anchor, this.cur);
    return this.rangeText(a[0], a[1]);
  }

  selectAll(): void {
    this.anchor = { row: 0, col: 0 };
    this.cur = {
      row: this.lines.length - 1,
      col: this.lines[this.lines.length - 1].length,
    };
    this.touch();
  }

  lineCount(): number {
    return this.lines.length;
  }

  line(i: number): string {
    return this.lines[i] ?? '';
  }

  invalidate(): void {
    this.dirty = true;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  // ---- rendering -------------------------------------------------------

  render(ctx: RenderCtx): void {
    const { buf } = ctx;
    for (let i = 0; i < this.rect.h; i++) {
      buf.fill(this.rect.x, this.rect.y + i, this.rect.w, 1, ' ');
      const line = this.lines[i];
      if (line !== undefined) buf.text(this.rect.x, this.rect.y + i, line);
    }
    this.dirty = false;
  }

  onKey(e: EditorKey): boolean {
    if (e.key === 'enter') {
      if (e.shift || e.ctrl || e.alt) {
        this.insertNewline();
        return true;
      }
      // trailing backslash: soft continuation — drop the backslash, newline
      const line = this.lines[this.cur.row];
      if (line.endsWith('\\')) {
        this.lines[this.cur.row] = line.slice(0, -1);
        this.insertNewline();
        return true;
      }
      if (this.onSubmit) this.onSubmit(this.value());
      return true;
    }
    if (e.ctrl && !e.alt && e.key === 'char' && e.char === 'j') {
      this.insertNewline();
      return true;
    }
    if (e.key === 'char' && e.char && !(e.ctrl || e.alt)) {
      this.insertText(e.char);
      return true;
    }
    if (e.key === 'backspace' && !e.ctrl && !e.alt) {
      this.backspace();
      return true;
    }
    if (e.key === 'delete' && !e.ctrl && !e.alt) {
      this.deleteForward();
      return true;
    }
    if (e.key === 'left') {
      this.moveHorizontal(e.alt ? 'word' : 'char', -1, e.shift);
      return true;
    }
    if (e.key === 'right') {
      this.moveHorizontal(e.alt ? 'word' : 'char', 1, e.shift);
      return true;
    }
    if (e.key === 'up') {
      this.moveVertical(-1, e.shift);
      return true;
    }
    if (e.key === 'down') {
      this.moveVertical(1, e.shift);
      return true;
    }
    if (e.key === 'home') {
      this.beginSelect(e.shift);
      this.cur = { row: this.cur.row, col: 0 };
      this.touch();
      return true;
    }
    if (e.key === 'end') {
      this.beginSelect(e.shift);
      this.cur = { row: this.cur.row, col: this.lines[this.cur.row].length };
      this.touch();
      return true;
    }
    if (e.ctrl && e.key === 'char' && e.char === 'a') {
      this.cur = { row: this.cur.row, col: 0 };
      this.touch();
      return true;
    }
    if (e.ctrl && e.key === 'char' && e.char === 'e') {
      this.cur = { row: this.cur.row, col: this.lines[this.cur.row].length };
      this.touch();
      return true;
    }
    return false;
  }

  // ---- editing primitives ----------------------------------------------

  insertText(text: string): void {
    this.deleteSelectionIfAny();
    const parts = text.split('\n');
    const line = this.lines[this.cur.row];
    const before = line.slice(0, this.cur.col);
    const after = line.slice(this.cur.col);
    if (parts.length === 1) {
      this.lines[this.cur.row] = before + text + after;
      this.cur.col += text.length;
    } else {
      const head = before + parts[0];
      const tail = parts[parts.length - 1] + after;
      const mid = parts.slice(1, -1);
      this.lines.splice(
        this.cur.row,
        1,
        head,
        ...mid,
        tail,
      );
      this.cur = {
        row: this.cur.row + parts.length - 1,
        col: parts[parts.length - 1].length,
      };
    }
    this.touch();
  }

  insertNewline(): void {
    this.deleteSelectionIfAny();
    const line = this.lines[this.cur.row];
    const before = line.slice(0, this.cur.col);
    const after = line.slice(this.cur.col);
    this.lines.splice(this.cur.row, 1, before, after);
    this.cur = { row: this.cur.row + 1, col: 0 };
    this.touch();
  }

  backspace(): void {
    if (this.deleteSelectionIfAny()) return;
    const { row, col } = this.cur;
    if (col > 0) {
      const line = this.lines[row];
      this.lines[row] = line.slice(0, col - 1) + line.slice(col);
      this.cur.col = col - 1;
    } else if (row > 0) {
      const prev = this.lines[row - 1];
      this.lines.splice(row - 1, 2, prev + this.lines[row]);
      this.cur = { row: row - 1, col: prev.length };
    }
    this.touch();
  }

  deleteForward(): void {
    if (this.deleteSelectionIfAny()) return;
    const { row, col } = this.cur;
    const line = this.lines[row];
    if (col < line.length) {
      this.lines[row] = line.slice(0, col) + line.slice(col + 1);
    } else if (row < this.lines.length - 1) {
      this.lines.splice(row, 2, line + this.lines[row + 1]);
    }
    this.touch();
  }

  // ---- kill ring hooks (used by EmacsBindings) --------------------------

  /** Push text onto the kill ring (most-recent-first, deduped at head). */
  pushKill(text: string): void {
    if (text === '') return;
    if (this.kills[0] === text) {
      this.kills[0] = text;
    } else {
      this.kills.unshift(text);
      if (this.kills.length > KILL_RING_MAX) this.kills.length = KILL_RING_MAX;
    }
    this.killIndex = -1;
    this.lastYankWasKill = false;
  }

  /** Kill from cursor to `to` (clamped, ordered), pushing onto the kill ring. */
  killTo(to: Cursor): string {
    const [from, end] = this.ordered(this.cur, this.clampPos(to));
    const text = this.rangeText(from, end);
    if (text === '') return '';
    this.replaceRange(from, end, '');
    this.cur = { ...from };
    this.anchor = null;
    this.pushKill(text);
    this.touch();
    return text;
  }

  /** Kill the current logical line (or the newline when on an empty line). */
  killLine(): string {
    const line = this.lines[this.cur.row];
    if (this.cur.col >= line.length && this.lines.length > 1) {
      return this.killTo({ row: this.cur.row + 1, col: 0 });
    }
    return this.killTo({ row: this.cur.row, col: line.length });
  }

  /** Cycle backwards through the kill ring; returns text or null. */
  yankPeek(): string | null {
    if (this.kills.length === 0) return null;
    const idx = (this.killIndex + 1) % this.kills.length;
    return this.kills[idx];
  }

  /** Insert the next kill-ring entry at the cursor; returns text or null. */
  yank(): string | null {
    if (this.kills.length === 0) return null;
    this.killIndex = (this.killIndex + 1) % this.kills.length;
    const text = this.kills[this.killIndex];
    this.insertText(text);
    this.lastYankWasKill = true;
    return text;
  }

  /** Rotate the just-yanked text to the previous kill-ring entry. */
  yankRotate(): string | null {
    if (!this.lastYankWasKill || this.kills.length === 0) return null;
    const prev = this.kills[this.killIndex];
    const len = prev.length;
    const start = this.cur.col - len;
    if (start < 0) return null;
    this.killIndex = (this.killIndex + 1) % this.kills.length;
    const next = this.kills[this.killIndex];
    const line = this.lines[this.cur.row];
    this.lines[this.cur.row] =
      line.slice(0, start) + next + line.slice(this.cur.col);
    this.cur.col = start + next.length;
    this.touch();
    return next;
  }

  killRing(): string[] {
    return [...this.kills];
  }

  // ---- internal helpers -------------------------------------------------

  private touch(): void {
    this.dirty = true;
  }

  private clampPos(p: Cursor): Cursor {
    const row = Math.max(0, Math.min(p.row, this.lines.length - 1));
    const col = Math.max(0, Math.min(p.col, this.lines[row].length));
    return { row, col };
  }

  private clampCursor(): void {
    this.cur = this.clampPos(this.cur);
  }

  private ordered(a: Cursor, b: Cursor): [Cursor, Cursor] {
    if (a.row < b.row || (a.row === b.row && a.col <= b.col)) return [a, b];
    return [b, a];
  }

  private rangeText(from: Cursor, to: Cursor): string {
    if (from.row === to.row) {
      return this.lines[from.row].slice(from.col, to.col);
    }
    const out = [this.lines[from.row].slice(from.col)];
    for (let r = from.row + 1; r < to.row; r++) out.push(this.lines[r]);
    out.push(this.lines[to.row].slice(0, to.col));
    return out.join('\n');
  }

  private replaceRange(from: Cursor, to: Cursor, text: string): void {
    if (from.row === to.row) {
      const line = this.lines[from.row];
      this.lines[from.row] = line.slice(0, from.col) + text + line.slice(to.col);
      return;
    }
    const head = this.lines[from.row].slice(0, from.col);
    const tail = this.lines[to.row].slice(to.col);
    const parts = text.split('\n');
    const merged = [head + parts[0], ...parts.slice(1, -1), parts[parts.length - 1] + tail];
    this.lines.splice(from.row, to.row - from.row + 1, ...merged);
  }

  private deleteSelectionIfAny(): boolean {
    if (!this.anchor || !this.hasSelection()) return false;
    const [from, to] = this.ordered(this.anchor, this.cur);
    this.replaceRange(from, to, '');
    this.cur = { ...from };
    this.anchor = null;
    this.touch();
    return true;
  }

  private beginSelect(shift: boolean): void {
    if (shift) {
      if (!this.anchor) this.anchor = { ...this.cur };
    } else {
      this.anchor = null;
    }
  }

  private moveHorizontal(unit: 'char' | 'word', dir: -1 | 1, shift: boolean): void {
    this.beginSelect(shift);
    if (unit === 'char') {
      let { row, col } = this.cur;
      col += dir;
      if (col < 0) {
        if (row > 0) {
          row--;
          col = this.lines[row].length;
        } else col = 0;
      } else if (col > this.lines[row].length) {
        if (row < this.lines.length - 1) {
          row++;
          col = 0;
        } else col = this.lines[row].length;
      }
      this.cur = { row, col };
    } else {
      this.cur = this.clampPos(this.wordBoundary(this.cur, dir));
    }
    this.touch();
  }

  private moveVertical(delta: -1 | 1, shift: boolean): void {
    this.beginSelect(shift);
    const row = this.cur.row + delta;
    if (row < 0 || row >= this.lines.length) return;
    this.cur = { row, col: Math.min(this.cur.col, this.lines[row].length) };
    this.touch();
  }

  private wordBoundary(from: Cursor, dir: -1 | 1): Cursor {
    const isWord = (ch: string) => /[\w]/.test(ch);
    let { row, col } = from;
    if (dir === 1) {
      // skip non-word, then word chars
      while (
        row < this.lines.length &&
        col < this.lines[row].length &&
        !isWord(this.lines[row][col])
      ) {
        col++;
        if (col > this.lines[row].length) {
          row++;
          col = 0;
        }
      }
      while (
        row < this.lines.length &&
        col < this.lines[row].length &&
        isWord(this.lines[row][col])
      ) {
        col++;
        if (col > this.lines[row].length) {
          row++;
          col = 0;
        }
      }
      if (row >= this.lines.length) return { row: this.lines.length - 1, col: this.lines[this.lines.length - 1].length };
      return { row, col };
    }
    // backwards
    const prevChar = (): string | null => {
      if (col > 0) return this.lines[row][col - 1];
      if (row > 0) return '\n';
      return null;
    };
    while (true) {
      const c = prevChar();
      if (c === null) return { row: 0, col: 0 };
      if (c === '\n') {
        row--;
        col = this.lines[row].length;
        continue;
      }
      if (!isWord(c)) {
        col--;
        continue;
      }
      break;
    }
    while (col > 0 && isWord(this.lines[row][col - 1])) col--;
    return { row, col };
  }
}
