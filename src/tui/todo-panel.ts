/**
 * tui-todo — the Ctrl+T todo panel.
 *
 * Live-renders the session todo checklist by listening to `tool.start` /
 * `tool.end` bus events for the `todo` tool (§2). The tool always sends the
 * complete list, so the panel simply replaces its state on every event.
 *
 * The panel is a plain Component-shaped class (rect/visible/render/onKey/
 * invalidate) so it composes with the shared ui-core `Component` base via
 * structural typing without importing wave-2 modules that may still be landing
 * in parallel. All colors go through the Theme; status is never color-only
 * (every glyph is paired with a text label).
 */

// ---------------------------------------------------------------------------
// Contract-shaped local types (structurally identical to ui-core / term-buffer)
// ---------------------------------------------------------------------------

export interface TodoStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
  link?: string;
}

export interface TodoCell {
  ch: string;
  style: TodoStyle;
  wide?: boolean;
}

export interface TodoBuffer {
  set(x: number, y: number, ch: string, style?: TodoStyle): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: TodoStyle): void;
  text(x: number, y: number, s: string, style?: TodoStyle): void;
  clear(style?: TodoStyle): void;
}

export interface TodoTheme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface TodoRenderCtx {
  buf: TodoBuffer;
  theme: TodoTheme;
  focused: boolean;
  now: number;
}

export interface TodoKeyEvent {
  key: string;
  char?: string;
  mods: string[];
}

/** Minimal surface of EventBus the panel needs. */
export interface TodoBus {
  on(name: string, fn: (payload: any) => void): () => void;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export interface TodoItem {
  content: string;
  status: TodoStatus;
  activeForm?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GLYPHS: Record<TodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
  cancelled: '[-]',
};

const LABELS: Record<TodoStatus, string> = {
  pending: 'pending',
  in_progress: 'in progress',
  completed: 'done',
  cancelled: 'cancelled',
};

const STATUS_KEYS: readonly TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled'];

function isStatus(v: unknown): v is TodoStatus {
  return typeof v === 'string' && (STATUS_KEYS as readonly string[]).includes(v);
}

function clampText(s: string, width: number): string {
  if (width <= 0) return '';
  return s.length <= width ? s : s.slice(0, Math.max(0, width - 1)) + '…';
}

/**
 * Extract a validated todo list from a `todo` tool input payload.
 * Returns null when the payload is not a todo tool call shape.
 */
export function todosFromToolInput(input: unknown): TodoItem[] | null {
  if (typeof input !== 'object' || input === null) return null;
  const items = (input as Record<string, unknown>).items;
  if (!Array.isArray(items)) return null;
  const out: TodoItem[] = [];
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.content !== 'string' || rec.content.trim() === '') continue;
    if (!isStatus(rec.status)) continue;
    const activeForm =
      typeof rec.activeForm === 'string' && rec.activeForm.trim() !== '' ? rec.activeForm : rec.content;
    out.push({ content: rec.content, status: rec.status, activeForm });
  }
  return out;
}

export interface TodoLine {
  text: string;
  style: TodoStyle;
}

/** Pure line-builder used by render() and tests. */
export function renderTodoLines(
  items: readonly TodoItem[],
  width: number,
  theme: TodoTheme,
  selected: number,
): TodoLine[] {
  const c = theme.colors;
  const lines: TodoLine[] = [];

  const total = items.length;
  const done = items.filter((i) => i.status === 'completed').length;
  const inProgress = items.filter((i) => i.status === 'in_progress').length;
  lines.push({
    text: clampText(`Todos (${done}/${total} done)`, width),
    style: { fg: c.border, bold: true },
  });

  if (total === 0) {
    lines.push({ text: clampText('No todos.', width), style: { fg: c.muted } });
    return lines;
  }

  items.forEach((item, i) => {
    const glyph = GLYPHS[item.status];
    const label = LABELS[item.status];
    let text = `${glyph} ${item.content}`;
    if (item.status === 'in_progress' && item.activeForm && item.activeForm !== item.content) {
      text = `${glyph} ${item.content} (${item.activeForm})`;
    }
    const base: TodoStyle = { fg: c.fg };
    if (item.status === 'completed') base.fg = c.success;
    else if (item.status === 'in_progress') base.fg = c.accent;
    else if (item.status === 'cancelled') base.fg = c.muted;
    else base.fg = c.muted;

    const style: TodoStyle =
      selected === i ? { ...base, bg: c.sel, bold: true } : base;

    // A11y: the glyph alone is not enough — append the status label for the
    // selected row so screen readers announce state, not just shape.
    if (selected === i) text = `${text} — ${label}`;

    lines.push({ text: clampText(text, width), style });
  });

  if (inProgress > 1) {
    lines.push({
      text: clampText(`warning: ${inProgress} items in progress`, width),
      style: { fg: c.warn, italic: true },
    });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export class TodoPanel {
  rect = { x: 0, y: 0, w: 0, h: 0 };
  visible = false;
  focused = false;

  private items: TodoItem[] = [];
  private selected = 0;
  private dirty = true;
  private unsubs: Array<() => void> = [];

  constructor(private readonly bus?: TodoBus) {}

  /** Subscribe to todo tool events on the bus. Returns a detach function. */
  attach(bus: TodoBus): () => void {
    this.detach();
    const onStart = (payload: any): void => {
      if (!payload || payload.name !== 'todo') return;
      const items = todosFromToolInput(payload.input);
      if (items) this.setTodos(items);
    };
    const onEnd = (payload: any): void => {
      // tool.end payloads carry callId/output but not the tool name, so any
      // tool completion marks dirty; the authoritative list arrived via
      // tool.start. Re-rendering is cheap and keeps the panel live.
      this.invalidate();
    };
    this.unsubs = [bus.on('tool.start', onStart), bus.on('tool.end', onEnd)];
    return () => this.detach();
  }

  detach(): void {
    for (const off of this.unsubs) off();
    this.unsubs = [];
  }

  setTodos(items: readonly TodoItem[]): void {
    this.items = items.map((i) => ({
      content: i.content,
      status: i.status,
      activeForm: i.activeForm ?? i.content,
    }));
    if (this.selected >= this.items.length) this.selected = Math.max(0, this.items.length - 1);
    this.invalidate();
  }

  todos(): TodoItem[] {
    return this.items.map((i) => ({ ...i }));
  }

  open(): void {
    this.visible = true;
    this.invalidate();
  }

  close(): void {
    this.visible = false;
    this.focused = false;
    this.invalidate();
  }

  toggle(): void {
    this.visible ? this.close() : this.open();
  }

  invalidate(): void {
    this.dirty = true;
  }

  /** Consume dirty state (the frame loop calls this before rendering). */
  takeDirty(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  moveSelection(delta: number): void {
    if (this.items.length === 0) return;
    const next = this.selected + delta;
    this.selected = Math.max(0, Math.min(this.items.length - 1, next));
    this.invalidate();
  }

  /** Cycle the selected item's status forward (space / enter). */
  cycleSelected(): void {
    const item = this.items[this.selected];
    if (!item) return;
    const idx = STATUS_KEYS.indexOf(item.status);
    const next = STATUS_KEYS[(idx + 1) % STATUS_KEYS.length];
    if (next) item.status = next;
    this.invalidate();
  }

  onKey(e: TodoKeyEvent): boolean {
    if (!this.visible) return false;
    const hasCtrl = e.mods.includes('ctrl');
    if (e.key === 'esc') {
      this.close();
      return true;
    }
    if (!this.focused) return false;
    if (e.key === 'up') {
      this.moveSelection(-1);
      return true;
    }
    if (e.key === 'down') {
      this.moveSelection(1);
      return true;
    }
    if ((e.key === 'space' || e.key === 'enter') && !hasCtrl) {
      this.cycleSelected();
      return true;
    }
    return false;
  }

  render(ctx: TodoRenderCtx): void {
    this.dirty = false;
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (!this.visible || w <= 0 || h <= 0) return;

    // Panel background + border.
    buf.fill(x, y, w, h, ' ', { bg: theme.colors.bg });
    for (let i = 0; i < w; i++) {
      buf.set(x + i, y, '─', { fg: theme.colors.border, bg: theme.colors.bg });
      if (h > 1) buf.set(x + i, y + h - 1, '─', { fg: theme.colors.border, bg: theme.colors.bg });
    }
    for (let j = 1; j < h - 1; j++) {
      buf.set(x, y + j, '│', { fg: theme.colors.border, bg: theme.colors.bg });
      if (w > 1) buf.set(x + w - 1, y + j, '│', { fg: theme.colors.border, bg: theme.colors.bg });
    }

    const innerX = x + 1;
    const innerW = Math.max(0, w - 2);
    const lines = renderTodoLines(this.items, innerW, theme, this.focused ? this.selected : -1);
    const maxLines = Math.max(0, h - 2);
    const count = Math.min(lines.length, maxLines);
    for (let i = 0; i < count; i++) {
      const line = lines[i];
      if (!line) continue;
      buf.text(innerX, y + 1 + i, line.text, line.style);
    }
  }
}

export default TodoPanel;
