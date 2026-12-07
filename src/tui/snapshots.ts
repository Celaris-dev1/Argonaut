/**
 * tui-snapshots — snapshot harness (contract §22).
 *
 * Renders key TUI screens into a deterministic cell buffer and produces plain
 * text snapshots at 80x24 and 120x40. Snapshots are stored on disk and
 * compared in tests; set UPDATE_SNAPS=1 to regenerate.
 *
 * Self-contained: uses its own cell buffer + text renderer so it can be
 * tested in isolation while sibling wave-2 modules land in parallel.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Cell buffer + text rendering
// ---------------------------------------------------------------------------

export interface SnapStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface SnapCell {
  ch: string;
  style: SnapStyle;
}

export class SnapBuffer {
  readonly cols: number;
  readonly rows: number;
  private cells: SnapCell[];

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = new Array(cols * rows);
    this.clear();
  }

  clear(style?: SnapStyle): void {
    const base: SnapCell = { ch: ' ', style: style ?? {} };
    for (let i = 0; i < this.cells.length; i++) this.cells[i] = { ...base };
  }

  set(x: number, y: number, ch: string, style?: SnapStyle): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.cells[y * this.cols + x] = { ch, style: style ?? {} };
  }

  text(x: number, y: number, s: string, style?: SnapStyle): void {
    let cx = x;
    for (const ch of s) {
      if (cx >= this.cols) break;
      this.set(cx, y, ch, style);
      cx += 1;
    }
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style?: SnapStyle): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
    }
  }

  /** Plain-text snapshot: rows trimmed of trailing spaces, joined by \n. */
  toText(): string {
    const lines: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      let line = '';
      for (let x = 0; x < this.cols; x++) line += this.cells[y * this.cols + x]?.ch ?? ' ';
      lines.push(line.replace(/\s+$/, ''));
    }
    // trim trailing blank rows
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }
}

// ---------------------------------------------------------------------------
// Drawing helpers (shared look for all screens)
// ---------------------------------------------------------------------------

export function drawBox(buf: SnapBuffer, x: number, y: number, w: number, h: number, title?: string, style?: SnapStyle): void {
  for (let dx = 1; dx < w - 1; dx++) {
    buf.set(x + dx, y, '─', style);
    buf.set(x + dx, y + h - 1, '─', style);
  }
  for (let dy = 1; dy < h - 1; dy++) {
    buf.set(x, y + dy, '│', style);
    buf.set(x + w - 1, y + dy, '│', style);
  }
  buf.set(x, y, '┌', style);
  buf.set(x + w - 1, y, '┐', style);
  buf.set(x, y + h - 1, '└', style);
  buf.set(x + w - 1, y + h - 1, '┘', style);
  if (title) buf.text(x + 2, y, ` ${title} `, style);
}

export function drawStatusBar(buf: SnapBuffer, y: number, parts: string[]): void {
  const s = ` ${parts.join(' │ ')} `;
  buf.fill(0, y, buf.cols, 1, ' ', { inverse: true });
  buf.text(0, y, s.slice(0, buf.cols), { inverse: true });
}

// ---------------------------------------------------------------------------
// Screen builders — deterministic, data-driven
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  text: string;
}

export function renderChatScreen(opts: {
  cols: number;
  rows: number;
  messages: ChatMessage[];
  input: string;
  status: string[];
}): string {
  const buf = new SnapBuffer(opts.cols, opts.rows);
  const statusH = 1;
  const inputH = 3;
  const bodyH = opts.rows - statusH - inputH;

  // timeline
  let y = 0;
  for (const m of opts.messages) {
    if (y >= bodyH) break;
    const label = m.role === 'user' ? 'you' : m.role === 'assistant' ? 'assistant' : 'tool';
    const prefix = m.role === 'user' ? '❯ ' : m.role === 'assistant' ? '● ' : '⚙ ';
    const line = `${prefix}${label}: ${m.text}`;
    const wrapped = wrapPlain(line, opts.cols - 2);
    for (const w of wrapped) {
      if (y >= bodyH) break;
      buf.text(1, y, w, m.role === 'user' ? { bold: true } : {});
      y++;
    }
    y++; // blank separator
  }

  // input box
  const iy = opts.rows - statusH - inputH;
  drawBox(buf, 0, iy, opts.cols, inputH, 'input');
  buf.text(2, iy + 1, opts.input.slice(0, opts.cols - 4));

  drawStatusBar(buf, opts.rows - 1, opts.status);
  return buf.toText();
}

export interface DialogItem {
  label: string;
  selected?: boolean;
}

export function renderDialogScreen(opts: {
  cols: number;
  rows: number;
  title: string;
  header?: string;
  items: DialogItem[];
  footer?: string;
}): string {
  const buf = new SnapBuffer(opts.cols, opts.rows);
  const w = Math.min(Math.max(30, longest(opts.items.map((i) => i.label)) + opts.title.length + 10), opts.cols - 4);
  const h = Math.min(opts.items.length + (opts.header ? 3 : 2) + (opts.footer ? 2 : 1) + 2, opts.rows - 2);
  const x = Math.floor((opts.cols - w) / 2);
  const y = Math.floor((opts.rows - h) / 2);

  // dim background
  buf.fill(0, 0, opts.cols, opts.rows, ' ', { dim: true });
  drawBox(buf, x, y, w, h, opts.title, { bold: true });

  let dy = y + 1;
  if (opts.header) {
    buf.text(x + 2, dy, opts.header.slice(0, w - 4));
    dy += 2;
  }
  for (const item of opts.items) {
    if (dy >= y + h - 1 - (opts.footer ? 1 : 0)) break;
    const marker = item.selected ? '❯ ' : '  ';
    buf.text(x + 2, dy, (marker + item.label).slice(0, w - 4), item.selected ? { inverse: true } : {});
    dy++;
  }
  if (opts.footer) {
    buf.text(x + 2, y + h - 2, opts.footer.slice(0, w - 4), { dim: true });
  }
  return buf.toText();
}

export function renderPermissionScreen(opts: {
  cols: number;
  rows: number;
  tool: string;
  detail: string;
  options: string[];
  selected: number;
}): string {
  return renderDialogScreen({
    cols: opts.cols,
    rows: opts.rows,
    title: 'permission',
    header: `${opts.tool}: ${opts.detail}`,
    items: opts.options.map((label, i) => ({ label, selected: i === opts.selected })),
    footer: 'enter confirm · esc reject',
  });
}

export function renderSessionListScreen(opts: {
  cols: number;
  rows: number;
  sessions: Array<{ title: string; when: string }>;
  selected: number;
}): string {
  return renderDialogScreen({
    cols: opts.cols,
    rows: opts.rows,
    title: 'sessions',
    items: opts.sessions.map((s, i) => ({
      label: `${s.title}${' '.repeat(Math.max(1, 30 - s.title.length))}${s.when}`,
      selected: i === opts.selected,
    })),
    footer: 'enter resume · a archive · d delete · r rename',
  });
}

export function renderModelPickerScreen(opts: {
  cols: number;
  rows: number;
  models: Array<{ spec: string; note?: string }>;
  recent: string[];
  selected: number;
}): string {
  const items: DialogItem[] = [];
  if (opts.recent.length > 0) items.push({ label: '── recent ──' });
  for (const r of opts.recent) items.push({ label: `↺ ${r}` });
  items.push({ label: '── all models ──' });
  opts.models.forEach((m, i) => {
    items.push({ label: `${m.spec}${m.note ? `  (${m.note})` : ''}`, selected: i === opts.selected });
  });
  return renderDialogScreen({
    cols: opts.cols,
    rows: opts.rows,
    title: 'model',
    items,
    footer: 'enter select · esc cancel',
  });
}

export function renderRewindScreen(opts: {
  cols: number;
  rows: number;
  messages: Array<{ id: string; role: string; text: string }>;
  selected: number;
}): string {
  return renderDialogScreen({
    cols: opts.cols,
    rows: opts.rows,
    title: 'rewind',
    header: 'pick a message to rewind to',
    items: opts.messages.map((m, i) => ({
      label: `${m.role}: ${m.text}`.slice(0, 60),
      selected: i === opts.selected,
    })),
    footer: 'enter rewind · b both · c conversation · k code',
  });
}

// ---------------------------------------------------------------------------
// Harness: named snapshots at fixed sizes
// ---------------------------------------------------------------------------

export type ScreenFn = (cols: number, rows: number) => string;

export const SIZES = [
  { name: '80x24', cols: 80, rows: 24 },
  { name: '120x40', cols: 120, rows: 40 },
] as const;

export function snapshotDir(): string {
  return join(import.meta.dir, '__snapshots__');
}

function snapshotPath(name: string, size: string): string {
  return join(snapshotDir(), `${name}.${size}.snap`);
}

/** Render one screen at one size. */
export function renderAt(fn: ScreenFn, cols: number, rows: number): string {
  return fn(cols, rows);
}

/** Capture (or verify) a named snapshot across all standard sizes. */
export function captureSnapshots(name: string, fn: ScreenFn, opts?: { update?: boolean }): Record<string, string> {
  const update = opts?.update ?? process.env.UPDATE_SNAPS === '1';
  const out: Record<string, string> = {};
  for (const size of SIZES) {
    const text = renderAt(fn, size.cols, size.rows);
    out[size.name] = text;
    const path = snapshotPath(name, size.name);
    if (update) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text + '\n');
    }
  }
  return out;
}

/** Compare rendered text against stored snapshot. Returns null on match, diff description on mismatch. */
export function verifySnapshot(name: string, size: string, text: string): string | null {
  const path = snapshotPath(name, size);
  if (!existsSync(path)) return `missing snapshot file: ${path}`;
  const expected = readFileSync(path, 'utf8').replace(/\n$/, '');
  if (expected === text) return null;
  const expLines = expected.split('\n');
  const gotLines = text.split('\n');
  const diffs: string[] = [];
  const n = Math.max(expLines.length, gotLines.length);
  for (let i = 0; i < n && diffs.length < 5; i++) {
    if (expLines[i] !== gotLines[i]) diffs.push(`line ${i + 1}:\n  expected: ${JSON.stringify(expLines[i] ?? '<none>')}\n  actual:   ${JSON.stringify(gotLines[i] ?? '<none>')}`);
  }
  return diffs.join('\n');
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function longest(ss: string[]): number {
  return ss.reduce((m, s) => Math.max(m, s.length), 0);
}

function wrapPlain(s: string, width: number): string[] {
  if (width <= 0) return [s];
  const words = s.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (cur === '') cur = w;
    else if (cur.length + 1 + w.length <= width) cur += ' ' + w;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur !== '') lines.push(cur);
  return lines.length ? lines : [''];
}
