/**
 * tui-transcript — the Ctrl+O transcript/detail view and the Ctrl+X F
 * find-in-session overlay (§6).
 *
 * Two cooperating pieces live here:
 *
 *   TranscriptView   a scrollable, plain-text rendering of the whole session
 *                    (every message, every part, tool calls and results),
 *                    toggled with Ctrl+O. It is deliberately independent of
 *                    the rich timeline: it is the "show me everything, raw"
 *                    escape hatch, so it renders to lines of text and owns its
 *                    own scroll offset.
 *
 *   FindOverlay      an incremental find bar over the transcript. Ctrl+X F
 *                    opens it, typing filters, Enter / n / N navigate matches,
 *                    Esc closes. Matches are reported as (line, column, length)
 *                    so the transcript can highlight and scroll to them.
 *
 * Both are pure: they never touch the terminal, the client or the clock. The
 * App feeds them data and asks them to render into a CellBuffer. That keeps
 * them trivially testable offline.
 */

import type { Message, Part } from '../core/types';

/* ------------------------------------------------------------------ */
/* Minimal structural types for the render context                     */
/* ------------------------------------------------------------------ */

/**
 * The subset of the ui-core `RenderCtx` we need. Declared structurally so this
 * module compiles (and tests) even before `src/tui/ui/component.ts` exists.
 */
export interface TranscriptStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
  link?: string;
}

export interface TranscriptBuffer {
  set(x: number, y: number, ch: string, style?: TranscriptStyle): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: TranscriptStyle): void;
  text(x: number, y: number, s: string, style?: TranscriptStyle): void;
}

export interface TranscriptTheme {
  colors: Record<string, string>;
}

export interface TranscriptRenderCtx {
  buf: TranscriptBuffer;
  theme: TranscriptTheme;
  focused: boolean;
  now: number;
}

export interface TranscriptRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/** Display width of a single code point (wide CJK / emoji count as 2). */
export function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Display width of a string (no ANSI handling needed: transcript is plain). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0) ?? 0);
  return w;
}

/** Hard-wrap a single logical line to `width` display columns. */
export function wrapLine(line: string, width: number): string[] {
  if (width <= 0) return [line];
  if (displayWidth(line) <= width) return [line];
  const out: string[] = [];
  let cur = '';
  let curW = 0;
  for (const ch of line) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (curW + w > width && cur.length > 0) {
      out.push(cur);
      cur = '';
      curW = 0;
    }
    cur += ch;
    curW += w;
  }
  if (cur.length > 0) out.push(cur);
  return out.length > 0 ? out : [''];
}

/** Expand tabs to spaces (tab stop 4) so column math stays honest. */
export function expandTabs(s: string, tab = 4): string {
  if (!s.includes('\t')) return s;
  let out = '';
  let col = 0;
  for (const ch of s) {
    if (ch === '\t') {
      const pad = tab - (col % tab);
      out += ' '.repeat(pad);
      col += pad;
    } else {
      out += ch;
      col += charWidth(ch.codePointAt(0) ?? 0);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Flattening messages into transcript lines                           */
/* ------------------------------------------------------------------ */

export type TranscriptLineKind =
  | 'header'
  | 'text'
  | 'reasoning'
  | 'tool-call'
  | 'tool-result'
  | 'patch'
  | 'file'
  | 'image'
  | 'blank';

export interface TranscriptLine {
  kind: TranscriptLineKind;
  text: string;
  /** Message this line came from, when applicable. */
  messageId?: string;
  /** Index of the part within the message, when applicable. */
  partIndex?: number;
  /** Role of the owning message, for styling. */
  role?: string;
}

function summarizeInput(input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 0) return '';
  const parts: string[] = [];
  for (const k of keys) {
    const v = input[k];
    let rendered: string;
    if (typeof v === 'string') {
      rendered = v.length > 60 ? `${v.slice(0, 57)}...` : v;
      rendered = rendered.replace(/\n/g, '\\n');
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      rendered = String(v);
    } else {
      try {
        const j = JSON.stringify(v);
        rendered = j.length > 60 ? `${j.slice(0, 57)}...` : j;
      } catch {
        rendered = '<unserializable>';
      }
    }
    parts.push(`${k}=${rendered}`);
  }
  return parts.join(' ');
}

function partToLines(part: Part, message: Message, partIndex: number): TranscriptLine[] {
  const base = { messageId: message.id, partIndex, role: message.role };
  switch (part.type) {
    case 'text': {
      const lines = part.text.split('\n');
      return lines.map((text) => ({ kind: 'text' as const, text, ...base }));
    }
    case 'reasoning': {
      const lines = part.text.split('\n');
      return lines.map((text) => ({ kind: 'reasoning' as const, text, ...base }));
    }
    case 'tool_call': {
      const summary = summarizeInput(part.input);
      const text = summary ? `${part.name}(${summary})` : `${part.name}()`;
      return [{ kind: 'tool-call', text, ...base }];
    }
    case 'tool_result': {
      const out = part.output.text;
      const lines = out.split('\n');
      const prefix = part.isError ? 'error: ' : '';
      return lines.map((text, i) => ({
        kind: 'tool-result' as const,
        text: i === 0 ? `${prefix}${text}` : text,
        ...base,
      }));
    }
    case 'patch': {
      const lines = part.patchText.split('\n');
      return lines.map((text) => ({ kind: 'patch' as const, text, ...base }));
    }
    case 'file': {
      return [{ kind: 'file', text: `[file ${part.path} (${part.mime})]`, ...base }];
    }
    case 'image': {
      return [{ kind: 'image', text: `[image ${part.mime}]`, ...base }];
    }
    default:
      return [];
  }
}

/** Flatten a list of messages into transcript lines (no wrapping). */
export function flattenMessages(messages: Message[]): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  for (const m of messages) {
    const header = `${m.role}${m.model ? ` · ${m.model}` : ''}`;
    out.push({ kind: 'header', text: header, messageId: m.id, role: m.role });
    for (let i = 0; i < m.parts.length; i++) {
      const part = m.parts[i];
      if (!part) continue;
      out.push(...partToLines(part, m, i));
    }
    out.push({ kind: 'blank', text: '', messageId: m.id, role: m.role });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Find overlay                                                        */
/* ------------------------------------------------------------------ */

export interface FindMatch {
  /** Index into the wrapped line array. */
  line: number;
  /** Display column of the match start. */
  col: number;
  /** Display width of the match. */
  len: number;
}

export interface FindState {
  open: boolean;
  query: string;
  matches: FindMatch[];
  /** Index into `matches`, or -1 when there are none. */
  current: number;
  /**
   * True once the user has pressed Enter: from then on `n`/`N` navigate
   * matches instead of being typed into the query. Typing any other
   * character returns to editing.
   */
  committed: boolean;
}

/**
 * FindOverlay — incremental search over a set of already-wrapped lines.
 *
 * The overlay owns only its own state; the caller re-runs `search()` whenever
 * the query or the underlying lines change, and reads `currentMatch()` to know
 * where to scroll.
 */
export class FindOverlay {
  private state: FindState = {
    open: false,
    query: '',
    matches: [],
    current: -1,
    committed: false,
  };
  private lines: string[] = [];

  /** Replace the searchable text (already wrapped to display width). */
  setLines(lines: string[]): void {
    this.lines = lines;
    if (this.state.open) this.search(this.state.query);
  }

  open(initial = ''): void {
    this.state.open = true;
    this.search(initial);
  }

  close(): void {
    this.state.open = false;
    this.state.query = '';
    this.state.matches = [];
    this.state.current = -1;
    this.state.committed = false;
  }

  /** True once Enter has been pressed (n/N now navigate). */
  isCommitted(): boolean {
    return this.state.committed;
  }

  isOpen(): boolean {
    return this.state.open;
  }

  query(): string {
    return this.state.query;
  }

  matches(): FindMatch[] {
    return this.state.matches.slice();
  }

  currentIndex(): number {
    return this.state.current;
  }

  currentMatch(): FindMatch | null {
    const m = this.state.matches[this.state.current];
    return m ?? null;
  }

  /** Case-insensitive substring search across all lines. */
  search(query: string): FindMatch[] {
    this.state.query = query;
    this.state.committed = false;
    const matches: FindMatch[] = [];
    if (query.length > 0) {
      const needle = query.toLowerCase();
      for (let li = 0; li < this.lines.length; li++) {
        const line = this.lines[li] ?? '';
        const hay = line.toLowerCase();
        let from = 0;
        for (;;) {
          const idx = hay.indexOf(needle, from);
          if (idx < 0) break;
          // Convert code-unit index to display column.
          const col = displayWidth(line.slice(0, idx));
          const len = displayWidth(line.slice(idx, idx + query.length));
          matches.push({ line: li, col, len });
          from = idx + Math.max(1, query.length);
        }
      }
    }
    this.state.matches = matches;
    this.state.current = matches.length > 0 ? 0 : -1;
    return matches.slice();
  }

  /** Advance to the next match, wrapping around. Returns the new match. */
  next(): FindMatch | null {
    const n = this.state.matches.length;
    if (n === 0) return null;
    this.state.current = (this.state.current + 1) % n;
    return this.currentMatch();
  }

  /** Step to the previous match, wrapping around. */
  prev(): FindMatch | null {
    const n = this.state.matches.length;
    if (n === 0) return null;
    this.state.current = (this.state.current - 1 + n) % n;
    return this.currentMatch();
  }

  /** Human-readable status, e.g. "3/12" or "no matches". */
  status(): string {
    if (!this.state.open) return '';
    if (this.state.query.length === 0) return 'find: ';
    if (this.state.matches.length === 0) return `find: ${this.state.query}  (no matches)`;
    return `find: ${this.state.query}  ${this.state.current + 1}/${this.state.matches.length}`;
  }

  /**
   * Handle a key. Returns true when consumed. Recognised keys:
   *   esc            close
   *   enter / ctrl+n next match
   *   ctrl+p         previous match
   *   backspace      delete last query char
   *   printable char append to query
   */
  onKey(e: { key: string; char?: string; mods: string[] }): boolean {
    if (!this.state.open) return false;
    const has = (m: string) => e.mods.includes(m);
    if (e.key === 'esc') {
      this.close();
      return true;
    }
    if (e.key === 'enter') {
      this.state.committed = true;
      this.next();
      return true;
    }
    if (e.key === 'n' && has('ctrl')) {
      this.state.committed = true;
      this.next();
      return true;
    }
    if (e.key === 'p' && has('ctrl')) {
      this.state.committed = true;
      this.prev();
      return true;
    }
    // Vim-style navigation, only after the query has been committed with
    // Enter — otherwise `n` and `N` are ordinary query characters.
    if (this.state.committed && e.key === 'n' && !has('ctrl') && !has('alt')) {
      this.next();
      return true;
    }
    if (this.state.committed && e.key === 'N' && !has('ctrl') && !has('alt')) {
      this.prev();
      return true;
    }
    if (e.key === 'backspace') {
      this.search(this.state.query.slice(0, -1));
      return true;
    }
    if (e.key === 'char' && e.char && !has('ctrl') && !has('alt')) {
      this.search(this.state.query + e.char);
      return true;
    }
    if (e.key.length === 1 && !has('ctrl') && !has('alt')) {
      this.search(this.state.query + e.key);
      return true;
    }
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Transcript view                                                     */
/* ------------------------------------------------------------------ */

export interface TranscriptOptions {
  /** Show reasoning parts (thinking blocks). Default true. */
  showReasoning?: boolean;
  /** Show tool calls and results. Default true. */
  showTools?: boolean;
}

/**
 * TranscriptView — the Ctrl+O full-session detail view.
 *
 * It keeps the raw messages, flattens them to lines, wraps them to the current
 * width, and renders a window of them with a scrollbar. It also owns the
 * FindOverlay so that Ctrl+X F can search the same wrapped text.
 */
export class TranscriptView {
  rect: TranscriptRect = { x: 0, y: 0, w: 0, h: 0 };
  visible = false;

  private msgs: Message[] = [];
  private opts: Required<TranscriptOptions>;
  private scrollTop = 0;
  private width = 0;
  private wrapped: string[] = [];
  private wrappedKinds: TranscriptLineKind[] = [];
  private wrappedMessageIds: Array<string | undefined> = [];
  private find = new FindOverlay();
  private dirty = true;

  constructor(opts: TranscriptOptions = {}) {
    this.opts = {
      showReasoning: opts.showReasoning ?? true,
      showTools: opts.showTools ?? true,
    };
  }

  /* ---- data ---- */

  setMessages(messages: Message[]): void {
    this.msgs = messages.slice();
    this.dirty = true;
  }

  messages(): Message[] {
    return this.msgs.slice();
  }

  append(m: Message): void {
    this.msgs.push(m);
    this.dirty = true;
  }

  update(m: Message): void {
    const idx = this.msgs.findIndex((x) => x.id === m.id);
    if (idx >= 0) this.msgs[idx] = m;
    else this.msgs.push(m);
    this.dirty = true;
  }

  /* ---- visibility ---- */

  toggle(): boolean {
    this.visible = !this.visible;
    if (this.visible) this.scrollToBottom();
    return this.visible;
  }

  show(): void {
    this.visible = true;
    this.scrollToBottom();
  }

  hide(): void {
    this.visible = false;
    this.find.close();
  }

  /* ---- find ---- */

  findOverlay(): FindOverlay {
    return this.find;
  }

  openFind(initial = ''): void {
    this.ensureWrapped();
    this.find.setLines(this.wrapped);
    this.find.open(initial);
    this.jumpToCurrentMatch();
  }

  closeFind(): void {
    this.find.close();
  }

  /* ---- scrolling ---- */

  scrollTopValue(): number {
    return this.scrollTop;
  }

  scrollBy(delta: number): void {
    this.ensureWrapped();
    const max = Math.max(0, this.wrapped.length - this.viewHeight());
    this.scrollTop = Math.min(max, Math.max(0, this.scrollTop + delta));
  }

  scrollToBottom(): void {
    this.ensureWrapped();
    this.scrollTop = Math.max(0, this.wrapped.length - this.viewHeight());
  }

  scrollToTop(): void {
    this.scrollTop = 0;
  }

  /** Scroll so that the given wrapped line is visible. */
  scrollToLine(line: number): void {
    this.ensureWrapped();
    const h = this.viewHeight();
    if (line < this.scrollTop) this.scrollTop = line;
    else if (line >= this.scrollTop + h) this.scrollTop = line - h + 1;
    const max = Math.max(0, this.wrapped.length - h);
    this.scrollTop = Math.min(max, Math.max(0, this.scrollTop));
  }

  private jumpToCurrentMatch(): void {
    const m = this.find.currentMatch();
    if (m) this.scrollToLine(m.line);
  }

  /* ---- wrapping ---- */

  private viewHeight(): number {
    // Reserve the last row for the find bar when it is open.
    const reserved = this.find.isOpen() ? 1 : 0;
    return Math.max(1, this.rect.h - reserved);
  }

  private ensureWrapped(): void {
    const width = Math.max(1, this.rect.w);
    if (!this.dirty && width === this.width) return;
    this.width = width;
    this.dirty = false;

    const lines = flattenMessages(this.msgs);
    const wrapped: string[] = [];
    const kinds: TranscriptLineKind[] = [];
    const ids: Array<string | undefined> = [];

    for (const line of lines) {
      if (line.kind === 'reasoning' && !this.opts.showReasoning) continue;
      if ((line.kind === 'tool-call' || line.kind === 'tool-result') && !this.opts.showTools) {
        continue;
      }
      const expanded = expandTabs(line.text);
      const pieces = expanded.length === 0 ? [''] : wrapLine(expanded, width);
      for (const piece of pieces) {
        wrapped.push(piece);
        kinds.push(line.kind);
        ids.push(line.messageId);
      }
    }

    this.wrapped = wrapped;
    this.wrappedKinds = kinds;
    this.wrappedMessageIds = ids;
    if (this.find.isOpen()) this.find.setLines(wrapped);
    const max = Math.max(0, wrapped.length - this.viewHeight());
    if (this.scrollTop > max) this.scrollTop = max;
  }

  /** The wrapped lines, for tests and for the find overlay. */
  lines(): string[] {
    this.ensureWrapped();
    return this.wrapped.slice();
  }

  /* ---- key handling ---- */

  onKey(e: { key: string; char?: string; mods: string[] }): boolean {
    if (!this.visible) return false;
    if (this.find.isOpen()) {
      const consumed = this.find.onKey(e);
      if (consumed) {
        this.jumpToCurrentMatch();
        return true;
      }
    }
    const has = (m: string) => e.mods.includes(m);
    switch (e.key) {
      case 'esc':
        if (this.find.isOpen()) {
          this.find.close();
        } else {
          this.hide();
        }
        return true;
      case 'up':
        this.scrollBy(-1);
        return true;
      case 'down':
        this.scrollBy(1);
        return true;
      case 'pageup':
        this.scrollBy(-this.viewHeight());
        return true;
      case 'pagedown':
        this.scrollBy(this.viewHeight());
        return true;
      case 'home':
        this.scrollToTop();
        return true;
      case 'end':
        this.scrollToBottom();
        return true;
      case 'f':
        if (has('ctrl')) {
          this.openFind();
          return true;
        }
        return false;
      case 'n':
      case 'N':
        if (this.find.isOpen()) {
          if (has('shift') || e.key === 'N') this.find.prev();
          else this.find.next();
          this.jumpToCurrentMatch();
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  /* ---- rendering ---- */

  render(ctx: TranscriptRenderCtx): void {
    if (!this.visible) return;
    this.ensureWrapped();
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (w <= 0 || h <= 0) return;

    const colors = theme.colors;
    const bg = colors.bg ?? 'ansi0';
    buf.fill(x, y, w, h, ' ', { bg });

    const viewH = this.viewHeight();
    const matches = this.find.isOpen() ? this.find.matches() : [];
    const current = this.find.currentMatch();

    for (let row = 0; row < viewH; row++) {
      const lineIdx = this.scrollTop + row;
      if (lineIdx >= this.wrapped.length) break;
      const text = this.wrapped[lineIdx] ?? '';
      const kind = this.wrappedKinds[lineIdx] ?? 'text';
      const style = this.styleFor(kind, colors);

      // Draw the line, splitting around find matches so they can be highlighted.
      const lineMatches = matches.filter((m) => m.line === lineIdx);
      if (lineMatches.length === 0) {
        buf.text(x, y + row, text, style);
      } else {
        this.drawWithMatches(buf, x, y + row, text, style, lineMatches, current, colors);
      }
    }

    // Scrollbar on the right edge when content overflows.
    if (this.wrapped.length > viewH && w > 0) {
      const trackX = x + w - 1;
      const thumbH = Math.max(1, Math.floor((viewH * viewH) / this.wrapped.length));
      const maxTop = Math.max(1, this.wrapped.length - viewH);
      const thumbY = y + Math.floor((this.scrollTop * (viewH - thumbH)) / maxTop);
      const trackStyle: TranscriptStyle = { fg: colors.muted ?? 'ansi8', bg };
      const thumbStyle: TranscriptStyle = { fg: colors.accent ?? 'ansi6', bg };
      for (let r = 0; r < viewH; r++) {
        const isThumb = r >= thumbY - y && r < thumbY - y + thumbH;
        buf.set(trackX, y + r, isThumb ? '█' : '│', isThumb ? thumbStyle : trackStyle);
      }
    }

    // Find bar on the last row.
    if (this.find.isOpen()) {
      const barY = y + h - 1;
      buf.fill(x, barY, w, 1, ' ', { bg: colors.sel ?? colors.bg, fg: colors.fg });
      buf.text(x, barY, this.find.status(), { fg: colors.fg, bg: colors.sel ?? colors.bg });
    }
  }

  private styleFor(kind: TranscriptLineKind, colors: Record<string, string>): TranscriptStyle {
    switch (kind) {
      case 'header':
        return { fg: colors.accent ?? 'ansi6', bold: true };
      case 'reasoning':
        return { fg: colors.thinking ?? colors.muted ?? 'ansi8', italic: true };
      case 'tool-call':
        return { fg: colors.tool ?? 'ansi5' };
      case 'tool-result':
        return { fg: colors.muted ?? 'ansi8' };
      case 'patch':
        return { fg: colors.diffAdd ?? 'ansi2' };
      case 'file':
      case 'image':
        return { fg: colors.muted ?? 'ansi8', dim: true };
      case 'blank':
        return {};
      case 'text':
      default:
        return { fg: colors.fg ?? 'ansi7' };
    }
  }

  private drawWithMatches(
    buf: TranscriptBuffer,
    x: number,
    y: number,
    text: string,
    base: TranscriptStyle,
    lineMatches: FindMatch[],
    current: FindMatch | null,
    colors: Record<string, string>,
  ): void {
    // Build a per-column highlight map.
    const width = displayWidth(text);
    const highlight = new Array<boolean>(width).fill(false);
    const isCurrent = new Array<boolean>(width).fill(false);
    for (const m of lineMatches) {
      const cur = current !== null && current.line === m.line && current.col === m.col;
      for (let c = m.col; c < m.col + m.len && c < width; c++) {
        highlight[c] = true;
        if (cur) isCurrent[c] = true;
      }
    }

    let col = 0;
    let run = '';
    let runStyle: TranscriptStyle | null = null;
    const flush = () => {
      if (run.length > 0 && runStyle) buf.text(x + col - displayWidth(run), y, run, runStyle);
      run = '';
    };
    for (const ch of text) {
      const cw = charWidth(ch.codePointAt(0) ?? 0);
      const hl = highlight[col] === true;
      const cur = isCurrent[col] === true;
      const style: TranscriptStyle = hl
        ? {
            ...base,
            bg: cur ? (colors.accent ?? 'ansi6') : (colors.warn ?? 'ansi3'),
            fg: cur ? (colors.bg ?? 'ansi0') : base.fg,
            inverse: false,
          }
        : base;
      if (runStyle === null || !sameStyle(runStyle, style)) {
        flush();
        runStyle = style;
      }
      run += ch;
      col += cw;
    }
    flush();
  }
}

function sameStyle(a: TranscriptStyle, b: TranscriptStyle): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    !!a.dim === !!b.dim &&
    !!a.inverse === !!b.inverse
  );
}

/* ------------------------------------------------------------------ */
/* Convenience: a plain-text snapshot of the transcript                */
/* ------------------------------------------------------------------ */

/** Render the transcript to plain text (used by tests and `/export`). */
export function transcriptText(messages: Message[], width = 80): string {
  const lines = flattenMessages(messages);
  const out: string[] = [];
  for (const line of lines) {
    const expanded = expandTabs(line.text);
    if (expanded.length === 0) {
      out.push('');
      continue;
    }
    out.push(...wrapLine(expanded, width));
  }
  return out.join('\n');
}
