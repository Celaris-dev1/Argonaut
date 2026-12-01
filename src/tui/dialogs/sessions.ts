/**
 * dlg-sessions — the session list / resume dialog.
 *
 * Shows every known session as a tree: child sessions (forks, subagent runs)
 * are indented underneath their parent. The list is searchable, and the
 * selected session can be resumed, archived, deleted or renamed without
 * leaving the dialog.
 *
 * The dialog is deliberately I/O free: it renders into the CellBuffer it is
 * handed and reports intent through callbacks. That keeps it trivially
 * testable against a fake buffer and a fake theme.
 */

import type { SessionMeta } from '../../core/types.ts';
import type { Dialog, RenderCtx } from '../ui/component.ts';
import type { KeyEvent } from '../term/keys.ts';
import type { MouseEvent } from '../term/mouse.ts';
import type { Style } from '../term/buffer.ts';

/* ------------------------------------------------------------------ */
/* Public surface                                                      */
/* ------------------------------------------------------------------ */

export interface SessionListOptions {
  /** Called when the user archives a session (Ctrl+A). */
  onArchive?: (id: string) => void;
  /** Called when the user deletes a session (Ctrl+D). */
  onDelete?: (id: string) => void;
  /** Called when the user renames a session (Ctrl+R, then Enter). */
  onRename?: (id: string, title: string) => void;
  /** Start with archived sessions visible. Defaults to false. */
  showArchived?: boolean;
}

export interface SessionRow {
  id: string;
  title: string;
  depth: number;
  archived: boolean;
  agent: string;
  model: string;
  parentId?: string;
}

const SEARCH_LABEL = 'Search: ';
const RENAME_LABEL = 'Rename: ';
const HINTS = '↑↓ move · Enter resume · ^A archive · ^D delete · ^R rename · ^T archived · Esc close';

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Codepoint-aware truncation with an ellipsis when it actually cuts. */
function truncate(s: string, width: number): string {
  if (width <= 0) return '';
  const chars = Array.from(s);
  if (chars.length <= width) return s;
  if (width === 1) return '…';
  return chars.slice(0, width - 1).join('') + '…';
}

function pad(s: string, width: number): string {
  const len = Array.from(s).length;
  if (len >= width) return truncate(s, width);
  return s + ' '.repeat(width - len);
}

function isPrintable(e: KeyEvent): string | null {
  if (e.mods.includes('ctrl') || e.mods.includes('alt')) return null;
  if (e.key === 'char') return e.char ?? null;
  if (e.key.length === 1) return e.key;
  return null;
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

export class SessionListDialog implements Dialog {
  rect = { x: 0, y: 0, w: 60, h: 20 };
  visible = true;
  result: Promise<string | null>;

  private readonly sessions: SessionMeta[];
  private readonly cb: (id: string | null) => void;
  private readonly opts: SessionListOptions;

  private query = '';
  private sel = 0;
  private scroll = 0;
  private showArchived: boolean;
  private renaming: { id: string; buffer: string } | null = null;
  private closed = false;

  private resolveResult!: (id: string | null) => void;

  constructor(sessions: SessionMeta[], cb: (id: string | null) => void, opts: SessionListOptions = {}) {
    // Copy so local mutations (archive/delete/rename) never leak back.
    this.sessions = sessions.map((s) => ({ ...s }));
    this.cb = cb;
    this.opts = opts;
    this.showArchived = opts.showArchived ?? false;
    this.result = new Promise<string | null>((resolve) => {
      this.resolveResult = resolve;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Introspection (also used by tests)                                */
  /* ---------------------------------------------------------------- */

  /** Visible rows in display order, children after their parent. */
  rows(): SessionRow[] {
    return this.buildRows().map((r) => ({
      id: r.meta.id,
      title: r.meta.title,
      depth: r.depth,
      archived: r.meta.archived,
      agent: r.meta.agent,
      model: r.meta.model,
      parentId: r.meta.parentId,
    }));
  }

  query_(): string {
    return this.query;
  }

  setQuery(q: string): void {
    this.query = q;
    this.clampSelection();
  }

  selectedId(): string | null {
    const rows = this.rows();
    const row = rows[this.sel];
    return row ? row.id : null;
  }

  isRenaming(): boolean {
    return this.renaming !== null;
  }

  archivedVisible(): boolean {
    return this.showArchived;
  }

  invalidate(): void {
    /* stateless render — nothing cached */
  }

  /* ---------------------------------------------------------------- */
  /* Rendering                                                         */
  /* ---------------------------------------------------------------- */

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (w < 10 || h < 5) return;

    const colors = theme.colors;
    const bg = colors.bg ?? 'ansi0';
    const fg = colors.fg ?? 'ansi7';
    const border = colors.border ?? 'ansi8';
    const accent = colors.accent ?? 'ansi6';
    const muted = colors.muted ?? 'ansi8';
    const selBg = colors.sel ?? 'ansi4';

    buf.fill(x, y, w, h, ' ', { bg });

    const innerW = w - 4;
    const rows = this.buildRows();

    /* --- top border with title ------------------------------------ */
    const count = rows.length;
    const title = ` Sessions (${count}) `;
    const top = '┌' + '─'.repeat(Math.max(0, w - 2)) + '┐';
    buf.text(x, y, top, { fg: border, bg });
    buf.text(x + 2, y, truncate(title, Math.max(0, w - 4)), { fg: accent, bg, bold: true });

    /* --- search / rename line ------------------------------------- */
    const editing = this.renaming;
    const label = editing ? RENAME_LABEL : SEARCH_LABEL;
    const value = editing ? editing.buffer : this.query;
    const line = truncate(label + value, innerW);
    buf.text(x + 2, y + 1, pad(line, innerW), { fg: editing ? accent : fg, bg });
    // Cursor block right after the text.
    const cursorX = x + 2 + Math.min(innerW - 1, Array.from(label + value).length);
    buf.set(cursorX, y + 1, ' ', { bg: accent, fg: bg });

    /* --- separator ------------------------------------------------- */
    buf.text(x, y + 2, '├' + '─'.repeat(Math.max(0, w - 2)) + '┤', { fg: border, bg });

    /* --- rows ------------------------------------------------------ */
    const listTop = y + 3;
    const listBottom = y + h - 2; // exclusive
    const listH = Math.max(0, listBottom - listTop);

    this.ensureVisible(listH);

    if (rows.length === 0) {
      const msg = this.query.trim() ? 'No sessions match your search.' : 'No sessions yet.';
      buf.text(x + 2, listTop, truncate(msg, innerW), { fg: muted, bg });
    } else {
      for (let i = 0; i < listH; i++) {
        const idx = this.scroll + i;
        const row = rows[idx];
        if (!row) break;
        const selected = idx === this.sel;
        const rowY = listTop + i;
        const style: Style = selected ? { fg: bg, bg: selBg, bold: true } : { fg, bg };
        if (selected) buf.fill(x + 1, rowY, w - 2, 1, ' ', style);

        const cursor = selected ? '▸ ' : '  ';
        const indent = '  '.repeat(row.depth);
        const branch = row.depth > 0 ? '└ ' : '';
        const archived = row.meta.archived ? ' [archived]' : '';
        const meta = ` · ${row.meta.agent}`;
        const body = `${cursor}${indent}${branch}${row.meta.title || '(untitled)'}${archived}${meta}`;
        buf.text(x + 2, rowY, truncate(body, innerW), style);
      }
    }

    /* --- scrollbar ------------------------------------------------- */
    if (rows.length > listH && listH > 0) {
      const trackX = x + w - 2;
      const thumbH = Math.max(1, Math.floor((listH * listH) / rows.length));
      const maxScroll = Math.max(1, rows.length - listH);
      const thumbY = listTop + Math.floor((this.scroll * (listH - thumbH)) / maxScroll);
      for (let i = 0; i < listH; i++) {
        const isThumb = i >= thumbY - listTop && i < thumbY - listTop + thumbH;
        buf.set(trackX, listTop + i, isThumb ? '█' : '│', { fg: isThumb ? accent : border, bg });
      }
    }

    /* --- bottom border with hints ---------------------------------- */
    const hint = truncate(' ' + HINTS + ' ', Math.max(0, w - 2));
    const hintLen = Array.from(hint).length;
    const bottom = '└' + hint + '─'.repeat(Math.max(0, w - 2 - hintLen)) + '┘';
    buf.text(x, y + h - 1, bottom, { fg: border, bg });
  }

  /* ---------------------------------------------------------------- */
  /* Input                                                             */
  /* ---------------------------------------------------------------- */

  onKey(e: KeyEvent): boolean {
    if (this.closed) return true;

    /* Rename mode owns most keys. */
    if (this.renaming) {
      if (e.key === 'enter') {
        this.commitRename();
        return true;
      }
      if (e.key === 'esc') {
        this.renaming = null;
        return true;
      }
      if (e.key === 'backspace') {
        this.renaming.buffer = Array.from(this.renaming.buffer).slice(0, -1).join('');
        return true;
      }
      const ch = isPrintable(e);
      if (ch) {
        this.renaming.buffer += ch;
        return true;
      }
      return true;
    }

    switch (e.key) {
      case 'esc':
        this.dismiss();
        return true;
      case 'enter':
        this.choose();
        return true;
      case 'up':
        this.move(-1);
        return true;
      case 'down':
        this.move(1);
        return true;
      case 'pageup':
        this.move(-Math.max(1, this.pageSize()));
        return true;
      case 'pagedown':
        this.move(Math.max(1, this.pageSize()));
        return true;
      case 'home':
        this.sel = 0;
        this.clampSelection();
        return true;
      case 'end':
        this.sel = Math.max(0, this.rows().length - 1);
        this.clampSelection();
        return true;
      case 'backspace':
        this.query = Array.from(this.query).slice(0, -1).join('');
        this.clampSelection();
        return true;
      default:
        break;
    }

    if (e.mods.includes('ctrl')) {
      switch (e.key) {
        case 'n':
          this.move(1);
          return true;
        case 'p':
          this.move(-1);
          return true;
        case 'a':
          this.archiveSelected();
          return true;
        case 'd':
          this.deleteSelected();
          return true;
        case 'r':
          this.startRename();
          return true;
        case 't':
          this.showArchived = !this.showArchived;
          this.clampSelection();
          return true;
        case 'u':
          this.query = '';
          this.clampSelection();
          return true;
        default:
          return false;
      }
    }

    const ch = isPrintable(e);
    if (ch) {
      this.query += ch;
      this.clampSelection();
      return true;
    }
    return false;
  }

  onMouse(e: MouseEvent): boolean {
    if (this.closed) return false;
    const { x, y, h } = this.rect;
    const listTop = y + 3;
    const listBottom = y + h - 2;
    if (e.x < x || e.x >= x + this.rect.w) return false;

    if (e.kind === 'scroll-up') {
      this.move(-1);
      return true;
    }
    if (e.kind === 'scroll-down') {
      this.move(1);
      return true;
    }
    if (e.kind === 'down' && e.y >= listTop && e.y < listBottom) {
      const idx = this.scroll + (e.y - listTop);
      const rows = this.rows();
      if (idx >= 0 && idx < rows.length) {
        this.sel = idx;
        this.clampSelection();
        return true;
      }
    }
    return false;
  }

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */

  dismiss(): void {
    if (this.closed) return;
    this.closed = true;
    this.cb(null);
    this.resolveResult(null);
  }

  private choose(): void {
    const id = this.selectedId();
    if (id === null) return;
    this.closed = true;
    this.cb(id);
    this.resolveResult(id);
  }

  private archiveSelected(): void {
    const id = this.selectedId();
    if (id === null) return;
    const meta = this.sessions.find((s) => s.id === id);
    if (!meta) return;
    meta.archived = true;
    this.opts.onArchive?.(id);
    this.clampSelection();
  }

  private deleteSelected(): void {
    const id = this.selectedId();
    if (id === null) return;
    const idx = this.sessions.findIndex((s) => s.id === id);
    if (idx < 0) return;
    this.sessions.splice(idx, 1);
    // Orphaned children become roots, which buildRows handles naturally.
    this.opts.onDelete?.(id);
    this.clampSelection();
  }

  private startRename(): void {
    const id = this.selectedId();
    if (id === null) return;
    const meta = this.sessions.find((s) => s.id === id);
    if (!meta) return;
    this.renaming = { id, buffer: meta.title };
  }

  private commitRename(): void {
    const r = this.renaming;
    if (!r) return;
    const title = r.buffer.trim();
    this.renaming = null;
    if (!title) return;
    const meta = this.sessions.find((s) => s.id === r.id);
    if (!meta) return;
    meta.title = title;
    this.opts.onRename?.(r.id, title);
  }

  private move(delta: number): void {
    const rows = this.rows();
    if (rows.length === 0) return;
    this.sel = Math.max(0, Math.min(rows.length - 1, this.sel + delta));
  }

  private pageSize(): number {
    return Math.max(1, this.rect.h - 5);
  }

  private clampSelection(): void {
    const n = this.rows().length;
    if (n === 0) {
      this.sel = 0;
      this.scroll = 0;
      return;
    }
    if (this.sel >= n) this.sel = n - 1;
    if (this.sel < 0) this.sel = 0;
  }

  private ensureVisible(listH: number): void {
    if (listH <= 0) return;
    if (this.sel < this.scroll) this.scroll = this.sel;
    if (this.sel >= this.scroll + listH) this.scroll = this.sel - listH + 1;
    const maxScroll = Math.max(0, this.rows().length - listH);
    if (this.scroll > maxScroll) this.scroll = maxScroll;
    if (this.scroll < 0) this.scroll = 0;
  }

  /* ---------------------------------------------------------------- */
  /* Tree building                                                     */
  /* ---------------------------------------------------------------- */

  private buildRows(): Array<{ meta: SessionMeta; depth: number }> {
    const q = this.query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/) : [];

    const matches = (m: SessionMeta): boolean => {
      if (!this.showArchived && m.archived) return false;
      if (tokens.length === 0) return true;
      const hay = `${m.title} ${m.id} ${m.agent} ${m.model}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    };

    const pool = this.sessions.filter(matches);
    const byId = new Map<string, SessionMeta>();
    for (const m of pool) byId.set(m.id, m);

    const children = new Map<string, SessionMeta[]>();
    const roots: SessionMeta[] = [];
    for (const m of pool) {
      if (m.parentId && byId.has(m.parentId)) {
        const arr = children.get(m.parentId);
        if (arr) arr.push(m);
        else children.set(m.parentId, [m]);
      } else {
        roots.push(m);
      }
    }

    const sortFn = (a: SessionMeta, b: SessionMeta): number =>
      b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
    roots.sort(sortFn);

    const out: Array<{ meta: SessionMeta; depth: number }> = [];
    const seen = new Set<string>();
    const walk = (m: SessionMeta, depth: number): void => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      out.push({ meta: m, depth });
      const kids = children.get(m.id);
      if (!kids) return;
      kids.sort(sortFn);
      for (const k of kids) walk(k, depth + 1);
    };

    for (const r of roots) walk(r, 0);
    // Defensive: cycles or orphans that never got reached.
    for (const m of pool) if (!seen.has(m.id)) walk(m, 0);

    return out;
  }
}
