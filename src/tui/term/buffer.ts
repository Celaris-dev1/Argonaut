// term-buffer: a styled cell grid that components draw into each frame.
// Wide (East Asian / emoji) characters occupy two cells: the head cell is
// marked `wide` and the cell to its right holds an empty continuation.

import { codePointWidth } from '../layout.ts';

/** Colors are hex (`#rrggbb`, `#rgb`) or `ansiN` palette names. */
export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
  link?: string;
}

export interface Cell {
  ch: string;
  style: Style;
  wide?: boolean;
}

const BLANK = ' ';

export class CellBuffer {
  readonly cols: number;
  readonly rows: number;
  readonly cells: Cell[];

  constructor(cols: number, rows: number) {
    this.cols = Math.max(0, Math.floor(cols));
    this.rows = Math.max(0, Math.floor(rows));
    this.cells = Array.from({ length: this.cols * this.rows }, () => ({ ch: BLANK, style: {} }));
  }

  /** Cell at (x, y), or undefined when outside the buffer. */
  get(x: number, y: number): Cell | undefined {
    if (!this.inside(x, y)) return undefined;
    return this.cells[y * this.cols + x];
  }

  /** Write one character. Out-of-range writes are ignored. */
  set(x: number, y: number, ch: string, style: Style = {}): void {
    if (!this.inside(x, y)) return;
    const width = ch === '' ? 0 : codePointWidth(ch.codePointAt(0) ?? 0);
    if (width === 0 && ch !== '') {
      // combining mark: attach to the previous cell instead of taking a slot
      if (x > 0) this.cells[y * this.cols + x - 1]!.ch += ch;
      return;
    }
    // overwriting half of a wide pair breaks the pair
    this.breakPairAt(x, y);
    if (width === 2) {
      if (!this.inside(x + 1, y)) {
        this.cells[y * this.cols + x] = { ch: BLANK, style };
        return;
      }
      this.breakPairAt(x + 1, y);
      this.cells[y * this.cols + x] = { ch, style, wide: true };
      this.cells[y * this.cols + x + 1] = { ch: '', style };
      return;
    }
    this.cells[y * this.cols + x] = { ch, style };
  }

  /** Fill a rectangle with one character and style. */
  fill(x: number, y: number, w: number, h: number, ch: string, style: Style = {}): void {
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) this.set(i, j, ch, style);
    }
  }

  /** Write a string left to right; stops at the right edge. Wide-char aware. */
  text(x: number, y: number, s: string, style: Style = {}): void {
    let cx = x;
    for (const ch of s) {
      if (cx >= this.cols) break;
      const width = codePointWidth(ch.codePointAt(0) ?? 0);
      if (width === 2 && cx + 1 >= this.cols) break;
      this.set(cx, y, ch, style);
      cx += Math.max(width, 0) || 0;
    }
  }

  /** Reset every cell to a blank with the given style. */
  clear(style: Style = {}): void {
    for (let i = 0; i < this.cells.length; i++) this.cells[i] = { ch: BLANK, style };
  }

  private inside(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.cols && y < this.rows;
  }

  /** If (x, y) is half of a wide pair, blank the whole pair. */
  private breakPairAt(x: number, y: number): void {
    const idx = y * this.cols + x;
    const cell = this.cells[idx]!;
    if (cell.wide && x + 1 < this.cols) {
      this.cells[idx + 1] = { ch: BLANK, style: cell.style };
    }
    if (x > 0 && this.cells[idx - 1]!.wide) {
      this.cells[idx - 1] = { ch: BLANK, style: this.cells[idx - 1]!.style };
    }
  }
}
