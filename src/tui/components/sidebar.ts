// Sidebar component — optional panel (Ctrl+X B) showing files changed,
// todos, and wave-3 placeholders for MCP / LSP sections.
//
// Self-contained: defines a minimal Component base structurally compatible
// with src/tui/ui/component.ts (RenderCtx / Rect / KeyEvent / MouseEvent /
// PasteEvent shapes from the wave-2 contract). When ui-core lands, the App
// can treat Sidebar as a Component via structural typing.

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

export interface Rect { x: number; y: number; w: number; h: number }

export interface KeyEvent {
  key: string;
  char?: string;
  mods: Array<'ctrl' | 'alt' | 'shift'>;
  raw?: string;
}

export interface MouseEvent {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number;
  y: number;
  button: number;
}

export interface PasteEvent { text?: string; image?: { mime: string; data: Uint8Array } }

export interface CellBuffer {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface RenderCtx {
  buf: CellBuffer;
  theme: Theme;
  focused: boolean;
  now: number;
}

export abstract class Component {
  rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  visible: boolean = true;
  abstract render(ctx: RenderCtx): void;
  onKey?(e: KeyEvent): boolean | 'bubble';
  onMouse?(e: MouseEvent): boolean;
  onPaste?(p: PasteEvent): boolean;
  invalidate(): void { /* dirty-flag hook; renderer polls */ }
}

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

export interface FileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
}

type SectionId = 'files' | 'todos' | 'mcp' | 'lsp';

const STATUS_GLYPH: Record<TodoItem['status'], string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
};

const FILE_GLYPH: Record<FileChange['status'], string> = {
  added: '+',
  modified: '~',
  deleted: '-',
};

function truncate(s: string, max: number): string {
  if (max <= 1) return s.length > 0 ? s.slice(0, max) : '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export class Sidebar extends Component {
  private todos: TodoItem[] = [];
  private files: FileChange[] = [];
  private collapsedSections = new Set<SectionId>();
  private scroll = 0;

  constructor() {
    super();
    this.visible = false; // optional panel: hidden until toggled
  }

  setTodos(t: TodoItem[]): void {
    this.todos = t.map((x) => ({ ...x }));
    this.invalidate();
  }

  setFilesChanged(f: Array<string | FileChange>): void {
    this.files = f.map((x) =>
      typeof x === 'string'
        ? { path: x, status: 'modified' as const }
        : { ...x },
    );
    this.invalidate();
  }

  toggle(): void {
    this.visible = !this.visible;
    this.invalidate();
  }

  /** Toggle a section open/closed. Returns new collapsed state. */
  toggleSection(id: SectionId): boolean {
    if (this.collapsedSections.has(id)) this.collapsedSections.delete(id);
    else this.collapsedSections.add(id);
    this.invalidate();
    return !this.collapsedSections.has(id);
  }

  isSectionOpen(id: SectionId): boolean {
    return !this.collapsedSections.has(id);
  }

  scrollBy(delta: number): void {
    const max = Math.max(0, this.contentHeight() - Math.max(0, this.rect.h));
    this.scroll = Math.min(max, Math.max(0, this.scroll + delta));
    this.invalidate();
  }

  private contentHeight(): number {
    let h = 0;
    for (const id of ['files', 'todos', 'mcp', 'lsp'] as SectionId[]) {
      h += 1; // header
      if (this.collapsedSections.has(id)) continue;
      if (id === 'files') h += this.files.length;
      else if (id === 'todos') h += this.todos.length;
      else h += 1; // placeholder line
    }
    return h;
  }

  /** Build the visible lines (pure; used by render and tests). */
  lines(width: number): Array<{ text: string; style: Style }> {
    const out: Array<{ text: string; style: Style }> = [];
    const w = Math.max(1, width);

    const push = (text: string, style: Style = {}) => {
      out.push({ text: truncate(text, w), style });
    };

    const header = (label: string, count: number, open: boolean) => {
      const arrow = open ? '▾' : '▸';
      push(`${arrow} ${label} (${count})`, { bold: true });
    };

    // Files changed
    const filesOpen = this.isSectionOpen('files');
    header('Files', this.files.length, filesOpen);
    if (filesOpen) {
      if (this.files.length === 0) push('  no changes', { dim: true });
      for (const f of this.files) {
        push(`  ${FILE_GLYPH[f.status]} ${f.path}`, {
          fg: f.status === 'added' ? 'diffAdd' : f.status === 'deleted' ? 'diffDel' : undefined,
        });
      }
    }

    // Todos
    const todosOpen = this.isSectionOpen('todos');
    const done = this.todos.filter((t) => t.status === 'completed').length;
    header(`Todos ${done}/${this.todos.length}`, this.todos.length, todosOpen);
    if (todosOpen) {
      if (this.todos.length === 0) push('  no todos', { dim: true });
      for (const t of this.todos) {
        const label = t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content;
        push(`  ${STATUS_GLYPH[t.status]} ${label}`, {
          dim: t.status === 'completed',
          bold: t.status === 'in_progress',
        });
      }
    }

    // Wave-3 placeholders
    const mcpOpen = this.isSectionOpen('mcp');
    header('MCP', 0, mcpOpen);
    if (mcpOpen) push('  available in wave 3', { dim: true });

    const lspOpen = this.isSectionOpen('lsp');
    header('LSP', 0, lspOpen);
    if (lspOpen) push('  available in wave 3', { dim: true });

    return out;
  }

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (w <= 0 || h <= 0) return;

    const border = theme.colors.border ?? theme.colors.fg ?? '#888888';
    const bg = theme.colors.bg;

    // Panel background + right border
    buf.fill(x, y, w, h, ' ', { bg });
    for (let row = y; row < y + h; row++) {
      buf.set(x + w - 1, row, '│', { fg: border, bg });
    }

    const innerW = w - 2; // left pad + border column
    if (innerW <= 0) return;

    const all = this.lines(innerW);
    const maxVisible = h;
    const start = Math.min(this.scroll, Math.max(0, all.length - maxVisible));

    for (let i = 0; i < maxVisible && start + i < all.length; i++) {
      const line = all[start + i];
      if (!line) continue;
      const style: Style = { ...line.style, bg };
      if (style.fg && theme.colors[style.fg]) style.fg = theme.colors[style.fg];
      buf.text(x + 1, y + i, line.text, style);
    }
  }
}
