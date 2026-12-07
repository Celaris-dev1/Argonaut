// timeline — virtualized message timeline (§6).
//
// Responsibilities:
//   * hold the ordered list of Messages (append / update by id)
//   * virtualize: only the messages intersecting the viewport are rendered
//   * 60fps scroll with smooth fractional offsets, scroll-to-bottom stickiness
//   * mouse wheel + drag scrollbar, keyboard page/line scrolling
//   * delegate per-message rendering to a pluggable renderer so this module
//     stays free of markdown/tool-call specifics (those live in sibling
//     components and are injected).
//
// Structural typing note: the interfaces below mirror the wave-2 contract
// (ui-core Component/RenderCtx, term-buffer Style, theme Theme, core Message)
// so this file compiles and tests in isolation while remaining drop-in
// compatible with the real shared types.

import type { Message } from '../../core/types.ts';

/* ------------------------------------------------------------------ */
/* Shared structural types (mirror of ui-core / term-buffer / theme)   */
/* ------------------------------------------------------------------ */

export type KeyMod = 'ctrl' | 'alt' | 'shift';

export interface KeyEvent {
  key: string;
  char?: string;
  mods: KeyMod[];
}

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface BufferLike {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface RenderCtx {
  buf: BufferLike;
  theme: Theme;
  focused: boolean;
  now: number;
}

export interface MouseEventLike {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number;
  y: number;
  button: number;
}

/* ------------------------------------------------------------------ */
/* Message rendering delegation                                        */
/* ------------------------------------------------------------------ */

/**
 * A rendered message is a list of styled lines. The timeline owns layout
 * (wrapping is the renderer's job since it knows the content), scrolling and
 * clipping; the renderer owns what a message looks like.
 */
export interface Span {
  text: string;
  style: Style;
}

export interface RenderedLine {
  text: string;
  style?: Style;
  /** Styled runs drawn left to right instead of `text` when present. */
  spans?: Span[];
  /** Background colour painted across the whole row first. */
  fill?: string;
}

export interface MessageRenderer {
  /**
   * Render one message into styled lines at the given content width.
   * Must be deterministic for a given (message, width) pair.
   */
  render(m: Message, width: number, theme: Theme): RenderedLine[];
}

/** Default renderer: role-prefixed plain text, good enough for tests/fallback. */
export class PlainMessageRenderer implements MessageRenderer {
  render(m: Message, width: number, theme: Theme): RenderedLine[] {
    const roleColor =
      m.role === 'user'
        ? theme.colors.user
        : m.role === 'assistant'
          ? theme.colors.assistant
          : m.role === 'tool'
            ? theme.colors.tool
            : theme.colors.muted;
    const prefix = `${m.role}> `;
    const body = m.parts
      .map((p) => {
        if (p.type === 'text') return p.text;
        if (p.type === 'reasoning') return `[thinking] ${p.text}`;
        if (p.type === 'tool_call') return `[tool ${p.name}]`;
        if (p.type === 'tool_result') return `[result] ${p.output.text}`;
        if (p.type === 'patch') return '[patch]';
        if (p.type === 'file') return `[file ${p.path}]`;
        if (p.type === 'image') return '[image]';
        return '';
      })
      .join('\n');

    const out: RenderedLine[] = [];
    const rawLines = body.split('\n');
    for (let i = 0; i < rawLines.length; i++) {
      const text = i === 0 ? prefix + rawLines[i]! : ' '.repeat(prefix.length) + rawLines[i]!;
      for (const wrapped of wrapPlain(text, width)) {
        out.push({ text: wrapped, style: { fg: roleColor } });
      }
    }
    if (out.length === 0) out.push({ text: prefix.trimEnd(), style: { fg: roleColor } });
    return out;
  }
}

/** Simple word-wrap that never splits a wide char; ANSI-free input expected. */
function wrapPlain(s: string, width: number): string[] {
  if (width <= 0) return [''];
  if (s.length <= width) return [s];
  const out: string[] = [];
  let line = '';
  for (const word of s.split(/(\s+)/)) {
    if (word === '') continue;
    if (line.length + word.length <= width) {
      line += word;
      continue;
    }
    if (line.trim() !== '') {
      out.push(line.replace(/\s+$/, ''));
      line = '';
    }
    if (word.length > width) {
      // hard-split overlong token
      let rest = word;
      while (rest.length > width) {
        out.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
      line = rest;
    } else {
      line = word.replace(/^\s+/, '');
    }
  }
  if (line !== '') out.push(line);
  return out.length > 0 ? out : [''];
}

/* ------------------------------------------------------------------ */
/* Layout bookkeeping                                                  */
/* ------------------------------------------------------------------ */

interface Entry {
  message: Message;
  /** Cached rendered lines for the current width. */
  lines: RenderedLine[];
  /** Cached height (lines.length). */
  height: number;
  /** Top offset in the virtual (unscrolled) content space. */
  top: number;
  /** Monotonic revision, bumped on update, to invalidate caches. */
  rev: number;
}

const SCROLLBAR_WIDTH = 1;
const FRAME_MS = 1000 / 60;

export class Timeline {
  rect: Rect = { x: 0, y: 0, w: 80, h: 24 };
  visible = true;

  /** Renderer used for every message; replaceable for markdown/tool views. */
  renderer: MessageRenderer;

  /** Scroll speed multiplier (lines per wheel notch). */
  scrollSpeed = 3;

  private entries: Entry[] = [];
  private byId = new Map<string, Entry>();
  private theme: Theme;

  /** Fractional scroll offset in lines from the top of content. */
  private offset = 0;
  /** True while the view is pinned to the bottom (stickiness). */
  private stick = true;
  /** Last width used to lay out; a change forces re-render. */
  private layoutWidth = -1;
  /** Total content height in lines. */
  private contentHeight = 0;
  /** Viewport height in lines (excludes scrollbar column). */
  private viewportHeight = 0;

  private dirty = true;
  private lastFrame = 0;
  private pendingScroll = 0;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;

  /** Optional callback when the user scrolls away from / back to the bottom. */
  onStickChange?: (stuck: boolean) => void;

  constructor(theme: Theme, renderer?: MessageRenderer) {
    this.theme = theme;
    this.renderer = renderer ?? new PlainMessageRenderer();
  }

  /* ---- content ---------------------------------------------------- */

  append(m: Message): void {
    const existing = this.byId.get(m.id);
    if (existing) {
      this.update(m);
      return;
    }
    const entry: Entry = {
      message: m,
      lines: [],
      height: 0,
      top: 0,
      rev: 0,
    };
    this.entries.push(entry);
    this.byId.set(m.id, entry);
    this.dirty = true;
    this.relayout();
    if (this.stick) this.scrollToBottom();
  }

  update(m: Message): void {
    const entry = this.byId.get(m.id);
    if (!entry) {
      this.append(m);
      return;
    }
    entry.message = m;
    entry.rev++;
    entry.lines = [];
    entry.height = 0;
    this.dirty = true;
    this.relayout();
    if (this.stick) this.scrollToBottom();
  }

  /** Re-render every message (e.g. a tool finished and its view changed). */
  refresh(): void {
    for (const e of this.entries) {
      e.lines = [];
      e.height = 0;
    }
    this.dirty = true;
    this.relayout();
    if (this.stick) this.scrollToBottom();
  }

  remove(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    const i = this.entries.indexOf(entry);
    if (i >= 0) this.entries.splice(i, 1);
    this.byId.delete(id);
    this.dirty = true;
    this.relayout();
    if (this.stick) this.scrollToBottom();
  }

  clear(): void {
    this.entries = [];
    this.byId.clear();
    this.offset = 0;
    this.stick = true;
    this.contentHeight = 0;
    this.dirty = true;
  }

  messages(): Message[] {
    return this.entries.map((e) => e.message);
  }

  get(id: string): Message | undefined {
    return this.byId.get(id)?.message;
  }

  size(): number {
    return this.entries.length;
  }

  /* ---- scrolling -------------------------------------------------- */

  scrollToBottom(): void {
    this.offset = Math.max(0, this.contentHeight - this.viewportHeight);
    this.dirty = true;
    this.setStick(true);
  }

  scrollToTop(): void {
    this.setStick(false);
    this.offset = 0;
    this.dirty = true;
  }

  /** Scroll by a number of lines (negative = up). Fractional allowed. */
  scrollBy(lines: number): void {
    this.scrollTo(this.offset + lines);
  }

  /** Absolute scroll offset in lines, clamped to content. */
  scrollTo(offset: number): void {
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    const clamped = Math.max(0, Math.min(max, offset));
    if (clamped !== this.offset) {
      this.offset = clamped;
      this.dirty = true;
    }
    // Stickiness: at (or within a hair of) the bottom means "follow".
    const atBottom = max - clamped <= 0.5;
    this.setStick(atBottom);
  }

  scrollOffset(): number {
    return this.offset;
  }

  isStuck(): boolean {
    return this.stick;
  }

  /** True when the viewport shows the very bottom of the content. */
  atBottom(): boolean {
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    return max - this.offset <= 0.5;
  }

  private setStick(v: boolean): void {
    if (this.stick !== v) {
      this.stick = v;
      this.onStickChange?.(v);
    }
  }

  /* ---- layout ----------------------------------------------------- */

  /** Content width available for message text (excludes scrollbar gutter). */
  private contentWidth(): number {
    return Math.max(1, this.rect.w - SCROLLBAR_WIDTH);
  }

  private relayout(): void {
    const width = this.contentWidth();
    if (width !== this.layoutWidth) {
      this.layoutWidth = width;
      for (const e of this.entries) {
        e.lines = [];
        e.height = 0;
      }
    }
    let top = 0;
    for (const e of this.entries) {
      if (e.lines.length === 0) {
        e.lines = this.renderer.render(e.message, width, this.theme);
        e.height = e.lines.length;
      }
      e.top = top;
      top += e.height;
    }
    this.contentHeight = top;
    this.viewportHeight = Math.max(0, this.rect.h);
    // Clamp offset after content changes.
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    if (this.offset > max) this.offset = max;
  }

  /** Total rendered content height in lines (for tests / scrollbars). */
  totalHeight(): number {
    this.relayout();
    return this.contentHeight;
  }

  /* ---- rendering -------------------------------------------------- */

  render(ctx: RenderCtx): void {
    if (!this.visible) return;
    this.theme = ctx.theme;
    this.relayout();

    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (w <= 0 || h <= 0) {
      this.dirty = false;
      return;
    }

    buf.fill(x, y, w, h, ' ', { bg: theme.colors.bg });

    const cw = this.contentWidth();
    const startLine = Math.floor(this.offset);
    const endLine = startLine + h;

    // Virtualization: find the first entry intersecting the viewport.
    let first = 0;
    while (first < this.entries.length) {
      const e = this.entries[first]!;
      if (e.top + e.height > startLine) break;
      first++;
    }

    for (let i = first; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.top >= endLine) break;
      const lineStart = Math.max(e.top, startLine);
      const lineEnd = Math.min(e.top + e.height, endLine);
      for (let ln = lineStart; ln < lineEnd; ln++) {
        const row = y + (ln - startLine);
        const line = e.lines[ln - e.top];
        if (!line) continue;
        if (line.fill) buf.fill(x, row, cw, 1, ' ', { bg: line.fill });
        if (line.spans) {
          let cx = x;
          for (const span of line.spans) {
            const room = x + cw - cx;
            if (room <= 0) break;
            const t = span.text.length > room ? span.text.slice(0, room) : span.text;
            buf.text(cx, row, t, line.fill && !span.style.bg ? { ...span.style, bg: line.fill } : span.style);
            cx += t.length;
          }
          continue;
        }
        const text = line.text.length > cw ? line.text.slice(0, cw) : line.text;
        buf.text(x, row, text, line.style);
      }
    }

    this.renderScrollbar(buf, theme);
    this.dirty = false;
    this.lastFrame = ctx.now;
  }

  private renderScrollbar(buf: BufferLike, theme: Theme): void {
    const { x, y, w, h } = this.rect;
    if (h <= 0 || w <= 0) return;
    const sx = x + w - 1;
    const max = this.contentHeight - this.viewportHeight;
    if (max <= 0) return; // no scrollbar when everything fits

    const trackStyle: Style = { fg: theme.colors.border, bg: theme.colors.bg };
    for (let i = 0; i < h; i++) buf.set(sx, y + i, '\u2502', trackStyle);

    const thumbH = Math.max(1, Math.round((this.viewportHeight / this.contentHeight) * h));
    const thumbTop = Math.round((this.offset / max) * (h - thumbH));
    const thumbStyle: Style = { fg: theme.colors.accent, bg: theme.colors.bg };
    for (let i = 0; i < thumbH; i++) {
      const row = y + thumbTop + i;
      if (row < y + h) buf.set(sx, row, '\u2588', thumbStyle);
    }
  }

  /* ---- input ------------------------------------------------------ */

  onMouse(e: MouseEventLike): boolean {
    const { x, y, w, h } = this.rect;
    const inside = e.x >= x && e.x < x + w && e.y >= y && e.y < y + h;
    if (!inside) return false;

    if (e.kind === 'scroll-up') {
      this.scrollBy(-this.scrollSpeed);
      return true;
    }
    if (e.kind === 'scroll-down') {
      this.scrollBy(this.scrollSpeed);
      return true;
    }
    if (e.kind === 'down' && e.x === x + w - 1) {
      // Click on the scrollbar track: jump proportionally.
      const max = this.contentHeight - this.viewportHeight;
      if (max > 0) {
        const frac = (e.y - y) / Math.max(1, h - 1);
        this.scrollTo(frac * max);
      }
      return true;
    }
    return false;
  }

  onKey(e: KeyEvent): boolean | 'bubble' {
    const page = Math.max(1, this.rect.h - 1);
    switch (e.key) {
      case 'pageup':
        this.scrollBy(-page);
        return true;
      case 'pagedown':
        this.scrollBy(page);
        return true;
      case 'home':
        if (e.mods.includes('ctrl')) {
          this.scrollToTop();
          return true;
        }
        return 'bubble';
      case 'end':
        if (e.mods.includes('ctrl')) {
          this.scrollToBottom();
          return true;
        }
        return 'bubble';
      case 'up':
        if (e.mods.includes('ctrl') || e.mods.includes('alt')) {
          this.scrollBy(-1);
          return true;
        }
        return 'bubble';
      case 'down':
        if (e.mods.includes('ctrl') || e.mods.includes('alt')) {
          this.scrollBy(1);
          return true;
        }
        return 'bubble';
      default:
        return 'bubble';
    }
  }

  /* ---- frame pacing ----------------------------------------------- */

  /**
   * Coalesce scroll requests to at most one layout per 60fps frame. Callers
   * that drive their own loop can ignore this; the App frame loop calls
   * `tick(now)` each frame.
   */
  requestScroll(lines: number): void {
    this.pendingScroll += lines;
    if (this.scrollTimer !== null) return;
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      const delta = this.pendingScroll;
      this.pendingScroll = 0;
      if (delta !== 0) this.scrollBy(delta);
    }, FRAME_MS);
  }

  /** Advance frame pacing; returns true if a repaint is needed. */
  tick(now: number): boolean {
    if (now - this.lastFrame < FRAME_MS && !this.dirty) return false;
    return this.dirty;
  }

  needsRender(): boolean {
    return this.dirty;
  }

  invalidate(): void {
    this.dirty = true;
  }

  /** Test/debug: the lines currently visible, top to bottom. */
  visibleLines(): string[] {
    this.relayout();
    const startLine = Math.floor(this.offset);
    const endLine = startLine + this.rect.h;
    const out: string[] = [];
    for (const e of this.entries) {
      if (e.top + e.height <= startLine) continue;
      if (e.top >= endLine) break;
      for (let ln = Math.max(e.top, startLine); ln < Math.min(e.top + e.height, endLine); ln++) {
        const l = e.lines[ln - e.top];
        out.push(l?.spans ? l.spans.map((sp) => sp.text).join('') : (l?.text ?? ''));
      }
    }
    return out;
  }
}
