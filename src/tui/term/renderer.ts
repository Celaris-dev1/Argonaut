// term-renderer: frame diffing -> minimal ANSI, 60fps coalescing, full-frame toAnsi.
import type { CellBuffer, Style } from './buffer.ts';
import type { RawTerm } from './raw.ts';
import type { TermCaps } from './caps.ts';

const RESET = '\x1b[0m';
const DEFAULT_STYLE: Style = {};

interface EmittedCell {
  ch: string;
  sgr: string;
  skip: boolean; // wide-char continuation half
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

// 256-color palette corners used for cheap hex -> 256 approximation.
const CUBE = [0, 95, 135, 175, 215, 255];
function hexTo256(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 7;
  const idx = (v: number) => {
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
  return 16 + idx(rgb[0]) * 36 + idx(rgb[1]) * 6 + idx(rgb[2]);
}

function colorCode(color: string, fg: boolean, caps: TermCaps): string | null {
  const base = fg ? 30 : 40;
  const ansi = /^ansi(\d{1,2})$/.exec(color);
  if (ansi) {
    const n = parseInt(ansi[1]!, 10);
    if (n >= 0 && n <= 15) return String(base + n);
    return null;
  }
  if (color.startsWith('#')) {
    if (caps.trueColor) {
      const rgb = hexToRgb(color);
      if (!rgb) return null;
      const prefix = fg ? '38' : '48';
      return `${prefix};2;${rgb[0]};${rgb[1]};${rgb[2]}`;
    }
    if (caps.color256) {
      const prefix = fg ? '38' : '48';
      return `${prefix};5;${hexTo256(color)}`;
    }
    return null;
  }
  return null;
}

export function styleToSgr(style: Style | undefined, caps: TermCaps): string {
  const s = style ?? DEFAULT_STYLE;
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
  const s = style ?? DEFAULT_STYLE;
  return `${s.fg ?? ''}|${s.bg ?? ''}|${s.bold ? 1 : 0}${s.dim ? 1 : 0}${s.italic ? 1 : 0}${s.underline ? 1 : 0}${s.inverse ? 1 : 0}|${s.link ?? ''}`;
}

function sameStyle(a: Style | undefined, b: Style | undefined): boolean {
  return styleKey(a) === styleKey(b);
}

function moveCursor(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

function linkWrap(s: string, link: string | undefined, open: boolean): string {
  if (!link) return s;
  return open ? `\x1b]8;;${link}\x1b\\${s}` : `${s}\x1b]8;;\x1b\\`;
}

/** Extract a flat grid of emitted cells from a CellBuffer (structural, no coupling). */
function snapshot(buf: CellBuffer): { cols: number; rows: number; cells: EmittedCell[] } {
  const anyBuf = buf as unknown as {
    cols: number;
    rows: number;
    cells?: { ch: string; style?: Style; wide?: boolean }[];
    get?(x: number, y: number): { ch: string; style?: Style; wide?: boolean } | undefined;
  };
  const cols = anyBuf.cols;
  const rows = anyBuf.rows;
  const cells: EmittedCell[] = [];
  const at = (x: number, y: number) => {
    if (anyBuf.get) return anyBuf.get(x, y);
    return anyBuf.cells?.[y * cols + x];
  };
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const c = at(x, y);
      if (!c) {
        cells.push({ ch: ' ', sgr: '', skip: false });
        continue;
      }
      // continuation half of a wide char: emit nothing, cursor skips it
      if (x > 0) {
        const prev = at(x - 1, y);
        if (prev?.wide) {
          cells.push({ ch: '', sgr: '', skip: true });
          continue;
        }
      }
      cells.push({ ch: c.ch === '' ? ' ' : c.ch, sgr: styleToSgr(c.style, capsOf(buf)), skip: false });
    }
  }
  return { cols, rows, cells };
}

// caps are carried on the renderer, not the buffer; recover via a side-channel set at construction.
let activeCaps: TermCaps = { trueColor: true, color256: true, images: 'none', osc8: true, mouse: false, screenReader: false };
function capsOf(_buf: CellBuffer): TermCaps {
  return activeCaps;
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
    activeCaps = caps;
  }

  /** Full-frame ANSI (used by virtual terminal tests / initial paint). */
  toAnsi(buf: CellBuffer): string {
    activeCaps = this.caps;
    const snap = snapshot(buf);
    let out = '';
    let curSgr: string | null = null;
    for (let y = 0; y < snap.rows; y++) {
      out += moveCursor(0, y);
      curSgr = null;
      let run = '';
      let runSgr: string | null = null;
      let runLink: string | undefined;
      const flushRun = () => {
        if (run.length) {
          out += linkWrap(runSgr ?? '', runLink, true) + run + (runLink ? '\x1b]8;;\x1b\\' : '');
          run = '';
        }
      };
      for (let x = 0; x < snap.cols; x++) {
        const c = snap.cells[y * snap.cols + x]!;
        if (c.skip) continue;
        const link = (buf as unknown as { cells?: { link?: string }[] }).cells?.[y * snap.cols + x]?.link;
        const linkOf = this.linkAt(buf, x, y);
        if (runSgr !== null && (c.sgr !== runSgr || linkOf !== runLink)) {
          flushRun();
          curSgr = null;
        }
        if (runSgr === null || c.sgr !== runSgr || linkOf !== runLink) {
          runSgr = c.sgr;
          runLink = linkOf;
        }
        if (run.length === 0) {
          // starting a new run: emit SGR if it differs from currently active
          if (c.sgr !== curSgr) {
            out += c.sgr ? c.sgr : RESET;
            curSgr = c.sgr;
          }
          if (runLink) out += `\x1b]8;;${runLink}\x1b\\`;
        }
        run += c.ch;
      }
      flushRun();
      if (curSgr && curSgr !== '') out += RESET;
    }
    return out;
  }

  private linkAt(buf: CellBuffer, x: number, y: number): string | undefined {
    const anyBuf = buf as unknown as { cells?: { style?: Style }[]; cols?: number };
    const c = anyBuf.cells?.[y * (anyBuf.cols ?? 0) + x];
    return c?.style?.link;
  }

  /** Diff buf against the previously drawn frame; write minimal ANSI. Coalesced to 60fps. */
  frame(buf: CellBuffer): void {
    const t = this.now();
    const elapsed = t - this.lastFrameAt;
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
    const snap = snapshot(buf);
    const cols = snap.cols;
    const rows = snap.rows;
    let out = '';
    let curSgr: string | null = null;

    if (cols !== this.prevCols || rows !== this.prevRows) {
      // resize: repaint everything (cheapest correct path)
      out += `\x1b[2J`;
      this.prev = new Array(cols * rows).fill(null).map(() => ({ ch: '\x00', sgr: '', skip: false }));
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
        // find run end: contiguous changed cells in this row
        let end = x;
        while (end < cols) {
          const ci = y * cols + end;
          const cc = snap.cells[ci]!;
          const pc = this.prev[ci];
          if (pc && pc.ch === cc.ch && pc.sgr === cc.sgr) break;
          end++;
        }
        out += moveCursor(x, y);
        curSgr = null;
        let runStart = x;
        while (runStart < end) {
          const ci = y * cols + runStart;
          const cc = snap.cells[ci]!;
          if (cc.skip) {
            runStart++;
            continue;
          }
          // group cells with identical sgr
          let runEnd = runStart;
          while (runEnd < end) {
            const cj = y * cols + runEnd;
            const cj2 = snap.cells[cj]!;
            if (cj2.sgr !== cc.sgr) break;
            runEnd++;
          }
          if (cc.sgr !== curSgr) {
            out += cc.sgr ? cc.sgr : RESET;
            curSgr = cc.sgr;
          }
          let text = '';
          for (let k = runStart; k < runEnd; k++) {
            const cell = snap.cells[y * cols + k]!;
            if (!cell.skip) text += cell.ch;
          }
          out += text;
          runStart = runEnd;
        }
        // commit to prev
        for (let k = x; k < end; k++) {
          this.prev[y * cols + k] = snap.cells[y * cols + k]!;
        }
        x = end;
      }
    }
    if (curSgr && curSgr !== '') out += RESET;
    if (out) this.term.write(out);
  }
}
