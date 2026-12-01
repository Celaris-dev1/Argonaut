import { describe, expect, test } from 'bun:test';
import {
  ScrollBar,
  offsetFromThumb,
  offsetFromTrackPos,
  thumbGeometry,
  type ScrollBuffer,
  type ScrollMetrics,
} from '../src/tui/components/scrollbar';

// ---- tiny in-memory cell buffer -------------------------------------------

class FakeBuffer implements ScrollBuffer {
  cells = new Map<string, { ch: string; style?: Record<string, unknown> }>();
  set(x: number, y: number, ch: string, style?: Record<string, unknown>): void {
    this.cells.set(`${x},${y}`, { ch, style });
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Record<string, unknown>): void {
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, ch, style);
  }
  text(x: number, y: number, s: string, style?: Record<string, unknown>): void {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i]!, style);
  }
  clear(): void {
    this.cells.clear();
  }
  at(x: number, y: number): string | undefined {
    return this.cells.get(`${x},${y}`)?.ch;
  }
  styleAt(x: number, y: number): Record<string, unknown> | undefined {
    return this.cells.get(`${x},${y}`)?.style;
  }
}

const metrics = (content: number, viewport: number, offset: number): ScrollMetrics => ({
  content,
  viewport,
  offset,
});

// ---- geometry math ---------------------------------------------------------

describe('thumbGeometry', () => {
  test('full track when content fits viewport', () => {
    const g = thumbGeometry(metrics(10, 10, 0), 20);
    expect(g.thumbLen).toBe(20);
    expect(g.thumbStart).toBe(0);
  });

  test('proportional thumb size and position', () => {
    // content 100, viewport 10 → ratio 0.1 → thumb 2 cells on a 20 track
    const g = thumbGeometry(metrics(100, 10, 0), 20);
    expect(g.thumbLen).toBe(2);
    expect(g.thumbStart).toBe(0);
    const gEnd = thumbGeometry(metrics(100, 10, 90), 20);
    expect(gEnd.thumbStart).toBe(18); // 20 - 2
  });

  test('thumb never smaller than 1 cell', () => {
    const g = thumbGeometry(metrics(10_000, 10, 0), 5);
    expect(g.thumbLen).toBe(1);
  });

  test('offset clamped to max', () => {
    const g = thumbGeometry(metrics(50, 10, 999), 10);
    expect(g.thumbStart).toBe(8); // trackLen - thumbLen
  });
});

describe('offsetFromThumb / offsetFromTrackPos', () => {
  test('round-trips offset → thumb → offset', () => {
    const m = metrics(100, 10, 45);
    const g = thumbGeometry(m, 20);
    const back = offsetFromThumb(m, 20, g.thumbStart);
    expect(Math.abs(back - 45)).toBeLessThanOrEqual(3); // rounding tolerance
  });

  test('zero and max offsets map to track ends', () => {
    expect(offsetFromThumb(metrics(100, 10, 0), 20, 0)).toBe(0);
    expect(offsetFromThumb(metrics(100, 10, 90), 20, 18)).toBe(90);
  });

  test('track click centers thumb under pointer', () => {
    // content 100, viewport 10, track 20. Clicking middle of track (~pos 10)
    // should land near the middle of the scroll range.
    const off = offsetFromTrackPos(metrics(100, 10, 0), 20, 10);
    expect(off).toBeGreaterThan(30);
    expect(off).toBeLessThan(60);
  });
});

// ---- rendering ------------------------------------------------------------

describe('ScrollBar render', () => {
  test('draws arrows, track and thumb vertically', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar();
    sb.setRect({ x: 5, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.render(buf);

    expect(buf.at(5, 0)).toBe('▲');
    expect(buf.at(5, 9)).toBe('▼');
    // track cells between arrows
    // thumb is 1 cell (track 8, ratio 0.1) at top (offset 0)
    expect(buf.at(5, 1)).toBe('█');
    // further down is track
    expect(buf.at(5, 2)).toBe('│');
    expect(buf.at(5, 8)).toBe('│');
  });

  test('thumb moves to bottom at max offset', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 90));
    sb.render(buf);
    expect(buf.at(0, 8)).toBe('█');
    expect(buf.at(0, 1)).toBe('│');
  });

  test('horizontal orientation renders along a row', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar({ orientation: 'horizontal' });
    sb.setRect({ x: 0, y: 3, w: 10, h: 1 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.render(buf);
    expect(buf.at(0, 3)).toBe('◀');
    expect(buf.at(9, 3)).toBe('▶');
    expect(buf.at(1, 3)).toBe('━'); // thumb is 1 cell (track 8, ratio 0.1)
    expect(buf.at(2, 3)).toBe('─');
    expect(buf.at(5, 3)).toBe('─');
  });

  test('invisible scrollbar draws nothing', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.visible = false;
    sb.render(buf);
    expect(buf.cells.size).toBe(0);
  });

  test('no-scrollbar case fills whole track with thumb', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar({ arrows: false });
    sb.setRect({ x: 0, y: 0, w: 1, h: 5 });
    sb.setMetrics(metrics(10, 10, 0));
    sb.render(buf);
    for (let y = 0; y < 5; y++) expect(buf.at(0, y)).toBe('█');
  });

  test('uses theme colors when provided', () => {
    const buf = new FakeBuffer();
    const sb = new ScrollBar({ arrows: false });
    sb.setRect({ x: 0, y: 0, w: 1, h: 4 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.render(buf, { colors: { muted: '#555555', accent: '#ff0000' } });
    expect(buf.styleAt(0, 3)?.['fg']).toBe('#555555');
    expect(buf.styleAt(0, 0)?.['fg']).toBe('#ff0000');
  });
});

// ---- interaction ----------------------------------------------------------

describe('ScrollBar interaction', () => {
  test('arrow clicks line-scroll and call onScroll', () => {
    const seen: number[] = [];
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 5));
    sb.onScroll = (o) => seen.push(o);

    expect(sb.onMouse({ kind: 'down', x: 0, y: 0, button: 0 })).toBe(true); // ▲
    expect(seen).toEqual([4]);
    sb.onMouse({ kind: 'down', x: 0, y: 9, button: 0 }); // ▼
    expect(seen).toEqual([4, 5]);
  });

  test('wheel events scroll by 3 lines', () => {
    const seen: number[] = [];
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 10));
    sb.onScroll = (o) => seen.push(o);
    expect(sb.onMouse({ kind: 'scroll-up', x: 0, y: 4, button: 0 })).toBe(true);
    expect(seen).toEqual([7]);
    sb.onMouse({ kind: 'scroll-down', x: 0, y: 4, button: 0 });
    expect(seen).toEqual([7, 10]);
  });

  test('wheel outside the bar is not consumed', () => {
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 0));
    expect(sb.onMouse({ kind: 'scroll-up', x: 3, y: 4, button: 0 })).toBe(false);
  });

  test('track click jumps proportionally', () => {
    const seen: number[] = [];
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 11 }); // arrows at 0 and 10, track 1..9 (len 9)
    sb.setMetrics(metrics(100, 10, 0));
    sb.onScroll = (o) => seen.push(o);
    // click near bottom of track
    sb.onMouse({ kind: 'down', x: 0, y: 9, button: 0 });
    expect(seen[0]!).toBeGreaterThan(50);
  });

  test('drag on thumb scrolls proportionally', () => {
    const seen: number[] = [];
    const sb = new ScrollBar({ arrows: false });
    sb.setRect({ x: 0, y: 0, w: 1, h: 20 }); // track len 20
    sb.setMetrics(metrics(100, 10, 0)); // thumb len 2 at start
    sb.onScroll = (o) => seen.push(o);

    // grab thumb at its first cell (y=0)
    expect(sb.onMouse({ kind: 'down', x: 0, y: 0, button: 0 })).toBe(true);
    expect(sb.isDragging()).toBe(true);
    // drag to middle of track (y=10) → grabDelta 0 → thumbStart 10 → ~offset 55
    sb.onMouse({ kind: 'drag', x: 0, y: 10, button: 0 });
    expect(seen[0]).toBeGreaterThan(40);
    expect(seen[0]).toBeLessThan(70);
    // drag to bottom (y=19) → max offset
    sb.onMouse({ kind: 'drag', x: 0, y: 19, button: 0 });
    expect(seen[seen.length - 1]).toBe(90);
    // release
    sb.onMouse({ kind: 'up', x: 0, y: 19, button: 0 });
    expect(sb.isDragging()).toBe(false);
  });

  test('drag preserves grab point inside thumb', () => {
    const seen: number[] = [];
    const sb = new ScrollBar({ arrows: false });
    sb.setRect({ x: 0, y: 0, w: 1, h: 20 });
    sb.setMetrics(metrics(100, 10, 0)); // thumb len 2, grab at second cell → grabDelta 1
    sb.onScroll = (o) => seen.push(o);

    sb.onMouse({ kind: 'down', x: 0, y: 1, button: 0 });
    // dragging so pointer is at y=10 → thumbStart = 10 - 1 = 9
    sb.onMouse({ kind: 'drag', x: 0, y: 10, button: 0 });
    const g = thumbGeometry({ ...sb.currentMetrics(), offset: seen[0]! }, 20);
    expect(g.thumbStart).toBe(9);
  });

  test('drag without prior down is ignored', () => {
    const seen: number[] = [];
    const sb = new ScrollBar({ arrows: false });
    sb.setRect({ x: 0, y: 0, w: 1, h: 20 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.onScroll = (o) => seen.push(o);
    sb.onMouse({ kind: 'drag', x: 0, y: 10, button: 0 });
    expect(seen).toEqual([]);
  });

  test('offset is clamped to valid range', () => {
    const seen: number[] = [];
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 85));
    sb.onScroll = (o) => seen.push(o);
    sb.onMouse({ kind: 'down', x: 0, y: 9, button: 0 }); // ▼ at near-max
    expect(seen).toEqual([86]);
    sb.scrollLines(100);
    expect(seen).toEqual([86, 90]);
    sb.scrollLines(-500);
    expect(seen).toEqual([86, 90, 0]);
  });

  test('events outside the bar are not consumed', () => {
    const sb = new ScrollBar();
    sb.setRect({ x: 0, y: 0, w: 1, h: 10 });
    sb.setMetrics(metrics(100, 10, 0));
    expect(sb.onMouse({ kind: 'down', x: 0, y: 20, button: 0 })).toBe(false);
    expect(sb.onMouse({ kind: 'down', x: 5, y: 3, button: 0 })).toBe(false);
  });

  test('horizontal drag works along x axis', () => {
    const seen: number[] = [];
    const sb = new ScrollBar({ orientation: 'horizontal', arrows: false });
    sb.setRect({ x: 0, y: 0, w: 20, h: 1 });
    sb.setMetrics(metrics(100, 10, 0));
    sb.onScroll = (o) => seen.push(o);
    sb.onMouse({ kind: 'down', x: 0, y: 0, button: 0 });
    sb.onMouse({ kind: 'drag', x: 19, y: 0, button: 0 });
    expect(seen[seen.length - 1]).toBe(90);
  });
});
