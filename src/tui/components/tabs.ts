// Session tab bar for multiple sessions (§6 tabs).
// add/activate/close tabs, dirty indicator on background activity.
// Structurally compatible with the wave-2 ui-core Component contract
// (rect, visible, render(ctx), invalidate(), onKey, onMouse) without a hard
// dependency on the ui/component module, so it can be tested in isolation.

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface Cell {
  ch: string;
  style: Style;
  wide?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RenderCtx {
  buf: TabBuffer;
  theme: { colors: Record<string, string> };
  focused: boolean;
  now: number;
}

/** Minimal surface of CellBuffer used by the tab bar. */
export interface TabBuffer {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface TabInfo {
  id: string;
  title: string;
  dirty: boolean;
}

export interface TabMouseEvent {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number;
  y: number;
  button: number;
}

export interface TabKeyEvent {
  key: string;
  mods?: string[];
}

const DIRTY_GLYPH = '\u25CF'; // ● — paired with title text, not color-only
const CLOSE_GLYPH = '\u00D7'; // ×
const ELLIPSIS = '\u2026';

export class TabBar {
  rect: Rect = { x: 0, y: 0, w: 80, h: 1 };
  visible = true;

  private tabs: TabInfo[] = [];
  private active = '';
  private dirty = true;
  /** Layout of the last render, for hit-testing: [startX, endX, id] */
  private hitMap: Array<[number, number, string]> = [];
  private closeHits: Array<[number, number, string]> = [];

  onClose?: (id: string) => void;
  onActivate?: (id: string) => void;

  add(t: { id: string; title: string }): void {
    if (this.tabs.some((x) => x.id === t.id)) {
      this.rename(t.id, t.title);
      return;
    }
    this.tabs.push({ id: t.id, title: t.title, dirty: false });
    if (!this.active) this.active = t.id;
    this.invalidate();
  }

  activate(id: string): void {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) return;
    if (this.active !== id) {
      this.active = id;
      this.invalidate();
      this.onActivate?.(id);
    }
    // Viewing a tab acknowledges its background activity.
    if (t.dirty) {
      t.dirty = false;
      this.invalidate();
    }
  }

  activeId(): string {
    return this.active;
  }

  rename(id: string, title: string): void {
    const t = this.tabs.find((x) => x.id === id);
    if (t && t.title !== title) {
      t.title = title;
      this.invalidate();
    }
  }

  /** Mark a tab dirty (background activity) or clean it. */
  setDirty(id: string, isDirty: boolean): void {
    const t = this.tabs.find((x) => x.id === id);
    if (t && t.dirty !== isDirty) {
      t.dirty = isDirty;
      this.invalidate();
    }
  }

  dirtyTabs(): string[] {
    return this.tabs.filter((t) => t.dirty).map((t) => t.id);
  }

  close(id: string): void {
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i === -1) return;
    this.tabs.splice(i, 1);
    if (this.active === id) {
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      this.active = next ? next.id : '';
    }
    this.invalidate();
    this.onClose?.(id);
  }

  closeActive(): void {
    if (this.active) this.close(this.active);
  }

  cycle(dir: 1 | -1): void {
    if (this.tabs.length < 2) return;
    const i = this.tabs.findIndex((t) => t.id === this.active);
    const next = (i + dir + this.tabs.length) % this.tabs.length;
    const target = this.tabs[next];
    if (target) this.activate(target.id);
  }

  tabsList(): TabInfo[] {
    return this.tabs.map((t) => ({ ...t }));
  }

  invalidate(): void {
    this.dirty = true;
  }

  needsRender(): boolean {
    return this.dirty;
  }

  render(ctx: RenderCtx): void {
    if (!this.visible) return;
    const { buf, theme } = ctx;
    const { x, y, w } = this.rect;
    this.hitMap = [];
    this.closeHits = [];

    buf.fill(x, y, w, 1, ' ', { bg: theme.colors.bg });

    let cx = x;
    for (const t of this.tabs) {
      if (cx >= x + w) break;
      const isActive = t.id === this.active;
      const style: Style = isActive
        ? { fg: theme.colors.fg, bg: theme.colors.sel, bold: true }
        : { fg: theme.colors.muted, bg: theme.colors.bg };

      const closeW = 1;
      const maxTitle = w - (cx - x) - closeW - 3; // padding + dirty glyph room
      let label = t.title;
      if (label.length > maxTitle) label = label.slice(0, Math.max(0, maxTitle - 1)) + ELLIPSIS;

      const start = cx;
      buf.set(cx, y, ' ', style);
      cx++;
      if (t.dirty && cx < x + w) {
        buf.text(cx, y, DIRTY_GLYPH, isActive ? style : { fg: theme.colors.accent, bg: theme.colors.bg });
        cx++;
      }
      if (cx < x + w) {
        buf.text(cx, y, label, style);
        cx += label.length;
      }
      if (cx < x + w) {
        buf.set(cx, y, CLOSE_GLYPH, { fg: theme.colors.muted, bg: isActive ? theme.colors.sel : theme.colors.bg });
        this.closeHits.push([cx, cx, t.id]);
        cx++;
      }
      if (cx < x + w) {
        buf.set(cx, y, ' ', style);
        cx++;
      }
      this.hitMap.push([start, Math.min(cx - 1, x + w - 1), t.id]);
      if (cx < x + w) {
        buf.set(cx, y, '\u2502', { fg: theme.colors.border, bg: theme.colors.bg });
        cx++;
      }
    }
    this.dirty = false;
  }

  onMouse(e: TabMouseEvent): boolean {
    if (e.kind !== 'down') return false;
    for (const [x0, x1, id] of this.closeHits) {
      if (e.x >= x0 && e.x <= x1) {
        this.close(id);
        return true;
      }
    }
    for (const [x0, x1, id] of this.hitMap) {
      if (e.x >= x0 && e.x <= x1) {
        this.activate(id);
        return true;
      }
    }
    return false;
  }

  onKey(e: TabKeyEvent): boolean {
    if (e.key === 'left') {
      this.cycle(-1);
      return true;
    }
    if (e.key === 'right') {
      this.cycle(1);
      return true;
    }
    return false;
  }
}
