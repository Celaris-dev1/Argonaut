// term-renderer: frame diffing -> minimal ANSI, 60fps coalescing, full-frame toAnsi.
import type { CellBuffer, Style } from './buffer.ts';
import type { RawTerm } from './raw.ts';
import type { TermCaps } from './caps.ts';

const RESET = '\x1b[0m';

interface EmittedCell {
  ch: string;
  sgr: string;
  skip: boolean; // wide-char continuation half (cursor advances, nothing drawn)
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

const CUBE = [0, 95, 135, 175, 215, 255];
function hexTo256(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 7;
  const nearest = (v: number) => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < 6; i++) {
      const d = Math.abs(CUBE[i]! - v);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };
  return 16 + nearest(rgb[0]) * 36 + nearest(rgb[1]) * 6 + nearest(rgb[2]);
}

function colorCode(color: string, fg: boolean, caps: TermCaps): string | null {
  const base = fg ? 30 : 40;
  const ansi = /^ansi(\d{1,2})$/.exec(color);
  if (ansi) {
    const n = parseInt(ansi[1]!, 10);
    return n >= 0 && n <= 15 ? String(base + n) : null;
  }
  if (color.startsWith('#')) {
    const prefix = fg ? '38' : '48';
    if (caps.trueColor) {
      const rgb = hexToRgb(color);
      if (!rgb) return null;
      return `${prefix};2;${rgb[0]};${rgb[1]};${rgb[2]}`;
    }
    if (caps.color256) return `${prefix};5;${hexTo256(color)}`;
    return null;
  }
  return null;
}

export function styleToSgr(style: Style | undefined, caps: TermCaps): string {
  const s = style ?? {};
  const parts: string[] = [];
  if (s.bold) parts.push('1');
  if (s.dim) parts.push('2');
  if (s.italic) parts.push('3');
  if (s.underline) parts.push('4');
  if (s.inverse) parts.push('7');
  if (s.fg) {
    const c = colorCode(s.fg, true, caps);
    if (c) parts.push(c);
  }
  if (s.bg) {
    const c = colorCode(s.bg, false, caps);
    if (c) parts.push(c);
  }
  return parts.length ? `\x1b[${parts.join(';')}m` : '';
}

function styleKey(style: Style | undefined): string {
  const s = style ?? {};
  return `${s.fg ?? ''}|${s.bg ?? ''}|${s.bold ? 1 : 0}${s.dim ? 1 : 0}${s.italic ? 1 : 0}${s.underline ? 1 : 0}${s.inverse ? 1 : 0}|${s.link ?? ''}`;
}

function moveCursor(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

interface Grid {
  cols: number;
  rows: number;
  cells: EmittedCell[];
  links: (string | undefined)[];
}

/** Read a CellBuffer structurally (works with the real buffer or a test double). */
function snapshot(buf: CellBuffer, caps: TermCaps): Grid {
  const anyBuf = buf as unknown as {
    cols: number;
    rows: number;
    cells?: { ch: string; style?: Style; wide?: boolean }[];
    get?(x: number, y: number): { ch: string; style?: Style; wide?: boolean } | undefined;
  };
  const cols = anyBuf.cols;
  const rows = anyBuf.rows;
  const at = (x: number, y: number) => {
    if (anyBuf.get) return anyBuf.get(x, y);
    return anyBuf.cells?.[y * cols + x];
  };
  const cells: EmittedCell[] = [];
  const links: (string | undefined)[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const c = at(x, y);
      if (!c) {
        cells.push({ ch: ' ', sgr: '', skip: false });
        links.push(undefined);
        continue;
      }
      if (x > 0 && at(x - 1, y)?.wide) {
        cells.push({ ch: '', sgr: '', skip: true });
        links.push(undefined);
        continue;
      }
      cells.push({ ch: c.ch === '' ? ' ' : c.ch, sgr: styleToSgr(c.style, caps), skip: false });
      links.push(c.style?.link);
    }
  }
  return { cols, rows, cells, links };
}

export interface RendererOptions {
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => void;
}

const FRAME_INTERVAL_MS = 1000 / 60;

export class Renderer {
  private term: RawTerm;
  private caps: TermCaps;
  private prev: EmittedCell[] = [];
  private prevCols = 0;
  private prevRows = 0;
  private lastFrameAt = -Infinity;
  private pending: CellBuffer | null = null;
  private timer: unknown = null;
  private now: () => number;
  private schedule: (fn: () => void, ms: number) => void;

  constructor(term: RawTerm, caps: TermCaps, opts: RendererOptions = {}) {
    this.term = term;
    this.caps = caps;
    this.now = opts.now ?? (() => Date.now());
    this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  }

  /** Full-frame ANSI (used by virtual terminal tests / initial paint). */
  toAnsi(buf: CellBuffer): string {
    const snap = snapshot(buf, this.caps);
    let out = '';
    for (let y = 0; y < snap.rows; y++) {
      out += moveCursor(0, y);
      let curSgr: string | null = null;
      let curLink: string | undefined;
      let text = '';
      const flushText = () => {
        if (text) {
          out += text;
          text = '';
        }
      };
      for (let x = 0; x < snap.cols; x++) {
        const idx = y * snap.cols + x;
        const c = snap.cells[idx]!;
        if (c.skip) continue;
        const link = snap.links[idx];
        if (c.sgr !== curSgr || link !== curLink) {
          flushText();
          if (curLink) out += '\x1b]8;;\x1b\\';
          if (c.sgr !== curSgr) {
            out += c.sgr ? c.sgr : RESET;
            curSgr = c.sgr;
          }
          if (link) out += `\x1b]8;;${link}\x1b\\`;
          curLink = link;
        }
        text += c.ch;
      }
      flushText();
      if (curLink) out += '\x1b]8;;\x1b\\';
      if (curSgr) out += RESET;
    }
    return out;
  }

  /** Diff buf against the previously drawn frame; write minimal ANSI. Coalesced to 60fps. */
  frame(buf: CellBuffer): void {
    const elapsed = this.now() - this.lastFrameAt;
    if (elapsed < FRAME_INTERVAL_MS) {
      this.pending = buf;
      if (this.timer === null) {
        this.timer = this.schedule(() => {
          this.timer = null;
          const p = this.pending;
          this.pending = null;
          if (p) this.emitDiff(p);
        }, FRAME_INTERVAL_MS - elapsed);
      }
      return;
    }
    this.emitDiff(buf);
  }

  /** Force any coalesced pending frame out immediately (tests / teardown). */
  flush(): void {
    if (this.timer !== null) {
      this.timer = null;
      const p = this.pending;
      this.pending = null;
      if (p) this.emitDiff(p);
    }
  }

  private emitDiff(buf: CellBuffer): void {
    this.lastFrameAt = this.now();
    const snap = snapshot(buf, this.caps);
    const cols = snap.cols;
    const rows = snap.rows;
    let out = '';

    if (cols !== this.prevCols || rows !== this.prevRows) {
      out += '\x1b[2J';
      this.prev = Array.from({ length: cols * rows }, () => ({ ch: '\x00', sgr: '', skip: false }));
      this.prevCols = cols;
      this.prevRows = rows;
    }

    for (let y = 0; y < rows; y++) {
      let x = 0;
      while (x < cols) {
        const idx = y * cols + x;
        const c = snap.cells[idx]!;
        const p = this.prev[idx];
        if (p && p.ch === c.ch && p.sgr === c.sgr) {
          x++;
          continue;
        }
        // extend the changed run to the end of this contiguous block
        let end = x;
        while (end < cols) {
          const ci = y * cols + end;
          const cc = snap.cells[ci]!;
          const pc = this.prev[ci];
          if (pc && pc.ch === cc.ch && pc.sgr === cc.sgr) break;
          end++;
        }
        out += moveCursor(x, y);
        let curSgr: string | null = null;
        let k = x;
        while (k < end) {
          const cc = snap.cells[y * cols + k]!;
          if (cc.skip) {
            k++;
            continue;
          }
          let runEnd = k;
          while (runEnd < end && snap.cells[y * cols + runEnd]!.sgr === cc.sgr) runEnd++;
          if (cc.sgr !== curSgr) {
            out += cc.sgr ? cc.sgr : RESET;
            curSgr = cc.sgr;
          }
          let text = '';
          for (let j = k; j < runEnd; j++) {
            const cell = snap.cells[y * cols + j]!;
            if (!cell.skip) text += cell.ch;
          }
          out += text;
          k = runEnd;
        }
        if (curSgr) out += RESET;
        for (let j = x; j < end; j++) this.prev[y * cols + j] = snap.cells[y * cols + j]!;
        x = end;
      }
    }
    if (out) this.term.write(out);
  }
}
