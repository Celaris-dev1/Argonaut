/**
 * ScrollBar component + mouse drag hit-testing.
 *
 * Shared by the timeline and dialogs (contract §6: mouse + scrollbars).
 * Self-contained: uses structural types matching the wave-2 contract
 * (Component / CellBuffer / MouseEvent) so it can be tested and composed
 * before ui-core lands.
 */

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

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MouseEvent {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number;
  y: number;
  button: number;
}

/** Minimal surface of the contract's CellBuffer used here. */
export interface ScrollBuffer {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export type Orientation = 'vertical' | 'horizontal';

export interface ScrollMetrics {
  /** Total scrollable content size (rows for vertical, cols for horizontal). */
  content: number;
  /** Visible viewport size. */
  viewport: number;
  /** Current scroll offset (0..max(content - viewport, 0)). */
  offset: number;
}

export interface ThumbGeometry {
  /** Track length in cells (excluding arrow buttons when shown). */
  trackStart: number;
  trackLen: number;
  /** Thumb position/length within the track, in cells. */
  thumbStart: number;
  thumbLen: number;
}

/**
 * Pure geometry math: given scroll metrics and a track length, compute the
 * thumb position/size. Thumb is at least 1 cell; when content fits the
 * viewport the thumb spans the whole track.
 */
export function thumbGeometry(m: ScrollMetrics, trackLen: number): ThumbGeometry {
  const maxOffset = Math.max(0, m.content - m.viewport);
  const offset = Math.min(Math.max(0, m.offset), maxOffset);
  if (maxOffset === 0 || trackLen <= 0) {
    return { trackStart: 0, trackLen, thumbStart: 0, thumbLen: Math.max(1, trackLen) };
  }
  const ratio = m.viewport / m.content;
  const thumbLen = Math.max(1, Math.min(trackLen, Math.round(trackLen * ratio)));
  const scrollable = trackLen - thumbLen;
  const thumbStart = Math.min(Math.max(0, Math.round((offset / maxOffset) * scrollable)), scrollable);
  return { trackStart: 0, trackLen, thumbStart, thumbLen };
}

/**
 * Inverse mapping: given a thumb start position (in track cells), compute the
 * scroll offset it represents.
 */
export function offsetFromThumb(m: ScrollMetrics, trackLen: number, thumbStart: number): number {
  const maxOffset = Math.max(0, m.content - m.viewport);
  if (maxOffset === 0 || trackLen <= 0) return 0;
  const g = thumbGeometry(m, trackLen);
  const scrollable = Math.max(1, trackLen - g.thumbLen);
  const clamped = Math.min(Math.max(0, thumbStart), trackLen - g.thumbLen);
  return Math.round((clamped / scrollable) * maxOffset);
}

/** Where a click/drag at a track-relative cell position should scroll to. */
export function offsetFromTrackPos(m: ScrollMetrics, trackLen: number, pos: number): number {
  const g = thumbGeometry(m, trackLen);
  // Center the thumb under the pointer, clamped to the track.
  const target = Math.min(Math.max(0, pos - Math.floor(g.thumbLen / 2)), trackLen - g.thumbLen);
  return offsetFromThumb(m, trackLen, target);
}

export interface ScrollBarOptions {
  orientation?: Orientation;
  /** Show ▲/▼ (or ◀/▶) arrow cells at the ends of the track. */
  arrows?: boolean;
  /** Characters for track and thumb. */
  trackChar?: string;
  thumbChar?: string;
  /** Called whenever user interaction changes the desired offset. */
  onScroll?: (offset: number) => void;
}

const GLYPHS: Record<Orientation, { start: string; end: string }> = {
  vertical: { start: '▲', end: '▼' },
  horizontal: { start: '◀', end: '▶' },
};

/**
 * ScrollBar — renders a track + thumb and handles mouse interaction:
 *   - drag on thumb: proportional scrolling
 *   - click on track: page toward the click
 *   - click on arrows: line scroll
 *   - wheel events (scroll-up/down) anywhere in the rect: line scroll
 */
export class ScrollBar {
  rect: Rect = { x: 0, y: 0, w: 1, h: 10 };
  visible = true;
  orientation: Orientation;
  private arrows: boolean;
  private trackChar: string;
  private thumbChar: string;
  onScroll?: (offset: number) => void;
  private metrics: ScrollMetrics = { content: 0, viewport: 0, offset: 0 };
  private dragging = false;
  /** Track-relative grab position within the thumb when dragging. */
  private grabDelta = 0;

  constructor(opts: ScrollBarOptions = {}) {
    this.orientation = opts.orientation ?? 'vertical';
    this.arrows = opts.arrows ?? true;
    this.trackChar = opts.trackChar ?? (this.orientation === 'vertical' ? '│' : '─');
    this.thumbChar = opts.thumbChar ?? (this.orientation === 'vertical' ? '█' : '━');
    this.onScroll = opts.onScroll;
  }

  setRect(r: Rect): void {
    this.rect = r;
  }

  setMetrics(m: ScrollMetrics): void {
    this.metrics = {
      content: Math.max(0, m.content),
      viewport: Math.max(0, m.viewport),
      offset: Math.max(0, m.offset),
    };
  }

  currentMetrics(): ScrollMetrics {
    return { ...this.metrics };
  }

  /** Track length in cells after reserving arrow cells. */
  private trackLen(): number {
    const len = this.orientation === 'vertical' ? this.rect.h : this.rect.w;
    const reserved = this.arrows ? 2 : 0;
    return Math.max(0, len - reserved);
  }

  private trackOrigin(): number {
    return this.orientation === 'vertical' ? this.rect.y : this.rect.x;
  }

  /** Absolute cell coordinate of a track-relative position. */
  private absPos(pos: number): number {
    return this.trackOrigin() + (this.arrows ? 1 : 0) + pos;
  }

  render(buf: ScrollBuffer, theme?: { colors: Record<string, string> }): void {
    if (!this.visible) return;
    const trackStyle: Style = { fg: theme?.colors['muted'] ?? 'ansi8' };
    const thumbStyle: Style = { fg: theme?.colors['accent'] ?? 'ansi7', bold: true };
    const arrowStyle: Style = { fg: theme?.colors['border'] ?? 'ansi8' };

    const trackLen = this.trackLen();
    const g = thumbGeometry(this.metrics, trackLen);

    if (this.orientation === 'vertical') {
      const x = this.rect.x;
      if (this.arrows && this.rect.h >= 2) {
        buf.set(x, this.rect.y, GLYPHS.vertical.start, arrowStyle);
        buf.set(x, this.rect.y + this.rect.h - 1, GLYPHS.vertical.end, arrowStyle);
      }
      for (let i = 0; i < trackLen; i++) {
        buf.set(x, this.absPos(i), this.trackChar, trackStyle);
      }
      for (let i = g.thumbStart; i < g.thumbStart + g.thumbLen; i++) {
        buf.set(x, this.absPos(i), this.thumbChar, thumbStyle);
      }
    } else {
      const y = this.rect.y;
      if (this.arrows && this.rect.w >= 2) {
        buf.set(this.rect.x, y, GLYPHS.horizontal.start, arrowStyle);
        buf.set(this.rect.x + this.rect.w - 1, y, GLYPHS.horizontal.end, arrowStyle);
      }
      for (let i = 0; i < trackLen; i++) {
        buf.set(this.absPos(i), y, this.trackChar, trackStyle);
      }
      for (let i = g.thumbStart; i < g.thumbStart + g.thumbLen; i++) {
        buf.set(this.absPos(i), y, this.thumbChar, thumbStyle);
      }
    }
  }

  /** Max legal offset for current metrics. */
  maxOffset(): number {
    return Math.max(0, this.metrics.content - this.metrics.viewport);
  }

  private emit(offset: number): void {
    const clamped = Math.min(Math.max(0, Math.round(offset)), this.maxOffset());
    this.metrics = { ...this.metrics, offset: clamped };
    this.onScroll?.(clamped);
  }

  /** Line scroll; negative = up/left. */
  scrollLines(n: number): void {
    this.emit(this.metrics.offset + n);
  }

  /** Page scroll; negative = up/left. */
  scrollPages(n: number): void {
    this.emit(this.metrics.offset + n * Math.max(1, this.metrics.viewport));
  }

  /**
   * Mouse hit-testing + drag handling. Returns true if the event was consumed.
   * Coordinates are absolute (screen) coordinates, matching MouseEvent.
   */
  onMouse(e: MouseEvent): boolean {
    if (!this.visible) return false;
    const vertical = this.orientation === 'vertical';
    const pos = vertical ? e.y : e.x;
    const cross = vertical ? e.x : e.y;
    const crossStart = vertical ? this.rect.x : this.rect.y;
    const crossLen = vertical ? this.rect.w : this.rect.h;

    // Wheel anywhere within the (1-cell thick) bar strip scrolls.
    const inStrip = cross >= crossStart && cross < crossStart + Math.max(1, crossLen);
    if (e.kind === 'scroll-up' || e.kind === 'scroll-down') {
      if (!inStrip) return false;
      this.scrollLines(e.kind === 'scroll-up' ? -3 : 3);
      return true;
    }
    if (!inStrip) return false;

    const origin = this.trackOrigin();
    const len = vertical ? this.rect.h : this.rect.w;
    if (pos < origin || pos >= origin + len) return false;

    const trackLen = this.trackLen();
    const g = thumbGeometry(this.metrics, trackLen);
    const rel = pos - origin; // position within full bar (incl. arrows)

    if (this.arrows) {
      if (rel === 0) {
        if (e.kind === 'down') this.scrollLines(-1);
        return true;
      }
      if (rel === len - 1) {
        if (e.kind === 'down') this.scrollLines(1);
        return true;
      }
    }

    const trackPos = rel - (this.arrows ? 1 : 0);
    if (trackPos < 0 || trackPos >= trackLen) return true; // inside bar, outside track

    const thumbAbsStart = g.thumbStart;
    const thumbAbsEnd = g.thumbStart + g.thumbLen;

    if (e.kind === 'down') {
      if (trackPos >= thumbAbsStart && trackPos < thumbAbsEnd) {
        // Begin drag: remember grab point inside the thumb.
        this.dragging = true;
        this.grabDelta = trackPos - thumbAbsStart;
      } else {
        // Click on track: jump so the thumb centers under the pointer.
        this.emit(offsetFromTrackPos(this.metrics, trackLen, trackPos));
      }
      return true;
    }

    if (e.kind === 'drag' && this.dragging) {
      const target = trackPos - this.grabDelta;
      this.emit(offsetFromThumb(this.metrics, trackLen, target));
      return true;
    }

    if (e.kind === 'up') {
      this.dragging = false;
      return true;
    }

    return false;
  }

  isDragging(): boolean {
    return this.dragging;
  }
}
