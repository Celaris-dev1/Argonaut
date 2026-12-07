// term-virtual: an in-memory terminal with the RawTerm surface, for tests.
// It turns key names and text into the same bytes a real tty would deliver,
// and it interprets the subset of ANSI the renderer emits (cursor position,
// erase, OSC hyperlinks) so tests can read the screen as plain text.

import { codePointWidth } from '../layout.ts';

type DataFn = (d: Uint8Array) => void;
type ResizeFn = (s: { cols: number; rows: number }) => void;

const ENCODER = new TextEncoder();

const NAMED_KEYS: Record<string, string> = {
  enter: '\r',
  tab: '\t',
  esc: '\x1b',
  space: ' ',
  backspace: '\x7f',
  delete: '\x1b[3~',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  f1: '\x1bOP',
  f2: '\x1bOQ',
  f3: '\x1bOR',
  f4: '\x1bOS',
};

/** Bytes a terminal sends for a key id such as `ctrl+x`, `alt+t`, `shift+tab`, `enter`. */
function keyBytes(id: string): string {
  const parts = id.toLowerCase().split('+');
  const key = parts.pop() ?? '';
  const mods = new Set(parts);
  if (mods.has('shift') && key === 'tab') return '\x1b[Z';
  let base = NAMED_KEYS[key];
  if (base === undefined) {
    if (key.length === 1) {
      base = mods.has('shift') ? key.toUpperCase() : key;
      if (mods.has('ctrl') && /^[a-z]$/.test(key)) base = String.fromCharCode(key.charCodeAt(0) & 0x1f);
    } else {
      throw new Error(`virtual terminal: unknown key "${id}"`);
    }
  }
  return mods.has('alt') ? '\x1b' + base : base;
}

interface Screen {
  cols: number;
  rows: number;
  /** Row-major: each cell holds a printable string ('' for a wide continuation). */
  cells: string[];
  x: number;
  y: number;
}

function blankScreen(cols: number, rows: number): Screen {
  return { cols, rows, cells: Array.from({ length: cols * rows }, () => ' '), x: 0, y: 0 };
}

/** Apply one printable code point at the cursor, wrapping at the right edge. */
function put(s: Screen, ch: string): void {
  const w = codePointWidth(ch.codePointAt(0) ?? 0);
  if (w === 0) return;
  if (s.x + w > s.cols) {
    s.x = 0;
    s.y = Math.min(s.y + 1, s.rows - 1);
  }
  if (s.y >= s.rows) return;
  const i = s.y * s.cols + s.x;
  s.cells[i] = ch;
  if (w === 2 && s.x + 1 < s.cols) s.cells[i + 1] = '';
  s.x += w;
}

function eraseRange(s: Screen, from: number, to: number): void {
  for (let i = Math.max(0, from); i < Math.min(to, s.cells.length); i++) s.cells[i] = ' ';
}

/** Interpret CSI parameters, e.g. "2;5" -> [2, 5]; missing values default to `fallback`. */
function params(raw: string, fallback: number): number[] {
  const body = raw.replace(/^[?>]/, '');
  if (body === '') return [fallback];
  return body.split(';').map((p) => (p === '' ? fallback : Number(p)));
}

/** Feed escape sequences and printable text through the screen model. */
function interpret(s: Screen, data: string): void {
  let i = 0;
  while (i < data.length) {
    const c = data[i]!;
    if (c === '\x1b') {
      const next = data[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < data.length && !/[@-~]/.test(data[j]!)) j++;
        const finalByte = data[j] ?? '';
        csi(s, data.slice(i + 2, j), finalByte);
        i = j + 1;
        continue;
      }
      if (next === ']' || next === 'P') {
        // OSC / DCS: skip to BEL or ST (ESC \)
        let j = i + 2;
        while (j < data.length && data[j] !== '\x07' && !(data[j] === '\x1b' && data[j + 1] === '\\')) j++;
        i = data[j] === '\x1b' ? j + 2 : j + 1;
        continue;
      }
      i += 2; // any other two-byte escape is ignored
      continue;
    }
    if (c === '\r') s.x = 0;
    else if (c === '\n') s.y = Math.min(s.y + 1, s.rows - 1);
    else if (c === '\b') s.x = Math.max(0, s.x - 1);
    else if (c >= ' ') put(s, c);
    i++;
  }
}

function csi(s: Screen, raw: string, final: string): void {
  switch (final) {
    case 'H':
    case 'f': {
      const [row = 1, col = 1] = params(raw, 1);
      s.y = Math.min(Math.max(row - 1, 0), s.rows - 1);
      s.x = Math.min(Math.max(col - 1, 0), s.cols - 1);
      return;
    }
    case 'G':
      s.x = Math.min(Math.max((params(raw, 1)[0] ?? 1) - 1, 0), s.cols - 1);
      return;
    case 'A':
      s.y = Math.max(0, s.y - (params(raw, 1)[0] ?? 1));
      return;
    case 'B':
      s.y = Math.min(s.rows - 1, s.y + (params(raw, 1)[0] ?? 1));
      return;
    case 'C':
      s.x = Math.min(s.cols - 1, s.x + (params(raw, 1)[0] ?? 1));
      return;
    case 'D':
      s.x = Math.max(0, s.x - (params(raw, 1)[0] ?? 1));
      return;
    case 'J': {
      const mode = params(raw, 0)[0] ?? 0;
      const here = s.y * s.cols + s.x;
      if (mode === 2 || mode === 3) eraseRange(s, 0, s.cells.length);
      else if (mode === 1) eraseRange(s, 0, here + 1);
      else eraseRange(s, here, s.cells.length);
      return;
    }
    case 'K': {
      const mode = params(raw, 0)[0] ?? 0;
      const rowStart = s.y * s.cols;
      const here = rowStart + s.x;
      if (mode === 2) eraseRange(s, rowStart, rowStart + s.cols);
      else if (mode === 1) eraseRange(s, rowStart, here + 1);
      else eraseRange(s, here, rowStart + s.cols);
      return;
    }
    default:
      // SGR (m), modes (h/l), and anything else do not change the text screen
      return;
  }
}

export class VirtualTerm {
  private screen: Screen;
  private dataFns = new Set<DataFn>();
  private resizeFns = new Set<ResizeFn>();
  private frameTexts: string[] = [];

  constructor(cols = 80, rows = 24) {
    this.screen = blankScreen(cols, rows);
  }

  /* ---- RawTerm surface ---- */

  async enter(): Promise<void> {}

  async exit(): Promise<void> {}

  size(): { cols: number; rows: number } {
    return { cols: this.screen.cols, rows: this.screen.rows };
  }

  onResize(fn: ResizeFn): () => void {
    this.resizeFns.add(fn);
    return () => this.resizeFns.delete(fn);
  }

  onData(fn: DataFn): () => void {
    this.dataFns.add(fn);
    return () => this.dataFns.delete(fn);
  }

  /** Output written by the app (ANSI). Each call is one frame in `frames()`. */
  write(s: string): void {
    interpret(this.screen, s);
    this.frameTexts.push(this.text());
  }

  isTty(): boolean {
    return true;
  }

  /* ---- test driving surface ---- */

  /** Send a key id such as 'ctrl+x', 'enter', 'a', 'shift+tab'. */
  feedKey(id: string): void {
    this.emit(ENCODER.encode(keyBytes(id)));
  }

  /** Type text as if typed one key at a time. */
  feedText(s: string): void {
    this.emit(ENCODER.encode(s));
  }

  /** Deliver text as a bracketed paste. */
  paste(s: string): void {
    this.emit(ENCODER.encode(`\x1b[200~${s}\x1b[201~`));
  }

  /** Plain-text snapshot after every write so far. */
  frames(): string[] {
    return this.frameTexts.slice();
  }

  /** The current screen as plain text, one line per row, trailing blanks trimmed. */
  text(): string {
    const lines: string[] = [];
    for (let y = 0; y < this.screen.rows; y++) {
      let line = '';
      for (let x = 0; x < this.screen.cols; x++) line += this.screen.cells[y * this.screen.cols + x];
      lines.push(line.replace(/\s+$/, ''));
    }
    return lines.join('\n');
  }

  /** Change the terminal size; the screen is cleared and listeners are told. */
  resize(cols: number, rows: number): void {
    this.screen = blankScreen(cols, rows);
    for (const fn of this.resizeFns) fn({ cols, rows });
  }

  private emit(bytes: Uint8Array): void {
    for (const fn of this.dataFns) fn(bytes);
  }
}
