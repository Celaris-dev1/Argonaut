/**
 * dlg-whichkey — the "which key" help grid.
 *
 * Pressing `?` on an empty input opens a compact cheat-sheet of every bound
 * action. The grid is *generated* from the live keybind map, so user overrides
 * in `tui.jsonc` show up immediately and nothing here duplicates the §6 table.
 *
 * Behaviour
 *   - type printable characters to fuzzy-filter by key, action or description
 *   - arrows / tab / h j k l move the selection
 *   - enter (or a mouse click) runs the highlighted action
 *   - esc, `?` or ctrl+c closes without running anything
 *   - backspace edits the filter, ctrl+u clears it
 *
 * The dialog is I/O free: it renders into the CellBuffer it is handed and
 * reports intent through callbacks / its `result` promise. That keeps it
 * trivially testable with a fake buffer and a fake theme.
 */

import type { Dialog, RenderCtx } from '../ui/component.ts';
import type { KeyEvent } from '../term/keys.ts';
import type { MouseEvent } from '../term/mouse.ts';
import type { Style } from '../term/buffer.ts';

/* ------------------------------------------------------------------ */
/* Public surface                                                      */
/* ------------------------------------------------------------------ */

/** One row of the cheat sheet. */
export interface WhichKeyEntry {
  /** Canonical action id, e.g. `model_picker`. */
  action: string;
  /** Every key sequence bound to the action, e.g. `['ctrl+p']`. */
  keys: string[];
  /** Human readable description shown next to the keys. */
  description: string;
}

/**
 * Anything that can describe the current bindings. A `KeybindMap` from
 * `keybinds.ts` satisfies this structurally; a plain record of
 * `action -> 'key' | ['key', ...]` works too (handy in tests).
 */
export type KeybindSource =
  | Record<string, string | string[]>
  | { list(): Array<{ action: string; keys: string[] }> }
  | { entries(): Array<{ action: string; keys: string[] }> }
  | { all(): Array<{ action: string; keys: string[] }> }
  | { bindings: Record<string, string | string[]> };

export interface WhichKeyOptions {
  /** Invoked when the user runs an action (enter / click). */
  onAction?: (action: string) => void;
  /** Invoked exactly once when the dialog closes, whatever the reason. */
  onClose?: () => void;
  /** Override the dialog title. */
  title?: string;
}

/** Short descriptions for the §6 action set. Unknown actions fall back to the id. */
export const ACTION_DESCRIPTIONS: Record<string, string> = {
  palette: 'Command palette',
  interrupt: 'Interrupt the agent',
  rewind: 'Rewind conversation / code',
  cycle_mode: 'Cycle permission mode',
  cycle_agent: 'Cycle agent',
  model_picker: 'Choose a model',
  model_cycle: 'Cycle to next model',
  new_session: 'Start a new session',
  session_list: 'Browse sessions',
  undo: 'Undo last change',
  redo: 'Redo last change',
  compact: 'Compact context',
  background_tool: 'Send tool to background',
  todo_panel: 'Toggle todo panel',
  transcript: 'Toggle transcript view',
  sidebar: 'Toggle sidebar',
  diff_viewer: 'Open diff viewer',
  find: 'Find in transcript',
  toggle_thinking: 'Toggle thinking blocks',
  which_key: 'Show this help',
  quit: 'Quit Argonaut',
  external_editor: 'Open external editor',
  stash: 'Stash / restore input',
};

/**
 * Fallback bindings used only when the dialog is constructed without a source.
 * The real table lives in `keybinds.ts`; this keeps the dialog usable in
 * isolation (and in tests) without importing a sibling module.
 */
export const FALLBACK_BINDINGS: Record<string, string[]> = {
  palette: ['ctrl+p'],
  interrupt: ['esc'],
  rewind: ['ctrl+r'],
  cycle_mode: ['shift+tab'],
  cycle_agent: ['ctrl+x a'],
  model_picker: ['ctrl+x m'],
  model_cycle: ['ctrl+x M'],
  new_session: ['ctrl+x n'],
  session_list: ['ctrl+x s'],
  undo: ['ctrl+x u'],
  redo: ['ctrl+x R'],
  compact: ['ctrl+x c'],
  background_tool: ['ctrl+b'],
  todo_panel: ['ctrl+x t'],
  transcript: ['ctrl+x T'],
  sidebar: ['ctrl+x b'],
  diff_viewer: ['ctrl+x d'],
  find: ['ctrl+f'],
  toggle_thinking: ['alt+t'],
  which_key: ['?'],
  quit: ['ctrl+c', 'ctrl+d'],
  external_editor: ['ctrl+x e'],
  stash: ['ctrl+s'],
};

const MIN_WIDTH = 34;
const MAX_DESC = 30;
const MAX_KEY = 22;

const BOX = {
  tl: '┌',
  tr: '┐',
  bl: '└',
  br: '┘',
  h: '─',
  v: '│',
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toKeyList(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}

function fromRecord(rec: Record<string, unknown>): WhichKeyEntry[] {
  const out: WhichKeyEntry[] = [];
  for (const [action, value] of Object.entries(rec)) {
    const keys = toKeyList(value);
    if (keys.length === 0) continue;
    out.push({ action, keys, description: ACTION_DESCRIPTIONS[action] ?? action });
  }
  return out;
}

/** Normalise any supported binding source into a flat entry list. */
export function readBindings(source?: KeybindSource): WhichKeyEntry[] {
  return sortEntries(readBindingsRaw(source));
}

function readBindingsRaw(source?: KeybindSource): WhichKeyEntry[] {
  if (!source) return fromRecord(FALLBACK_BINDINGS as unknown as Record<string, unknown>);

  if (isRecord(source)) {
    for (const method of ['list', 'entries', 'all'] as const) {
      const fn = (source as Record<string, unknown>)[method];
      if (typeof fn === 'function') {
        const rows = (fn as () => unknown).call(source);
        if (Array.isArray(rows)) {
          const out: WhichKeyEntry[] = [];
          for (const row of rows) {
            if (!isRecord(row)) continue;
            const action = typeof row.action === 'string' ? row.action : undefined;
            const keys = toKeyList(row.keys);
            if (!action || keys.length === 0) continue;
            const desc =
              typeof row.description === 'string'
                ? row.description
                : ACTION_DESCRIPTIONS[action] ?? action;
            out.push({ action, keys, description: desc });
          }
          if (out.length > 0) return out;
        }
      }
    }
    const nested = (source as { bindings?: unknown }).bindings;
    if (isRecord(nested)) return fromRecord(nested);
    return fromRecord(source as Record<string, unknown>);
  }

  return fromRecord(FALLBACK_BINDINGS as unknown as Record<string, unknown>);
}

/** Stable display order: by first key, then action id. */
function sortEntries(entries: WhichKeyEntry[]): WhichKeyEntry[] {
  return [...entries].sort((a, b) => {
    const ka = a.keys[0] ?? '';
    const kb = b.keys[0] ?? '';
    if (ka !== kb) return ka < kb ? -1 : 1;
    return a.action < b.action ? -1 : a.action > b.action ? 1 : 0;
  });
}

function displayKeys(e: WhichKeyEntry): string {
  return e.keys.join(' / ');
}

function truncate(s: string, width: number): string {
  if (width <= 0) return '';
  const chars = Array.from(s);
  if (chars.length <= width) return s;
  if (width === 1) return '…';
  return chars.slice(0, width - 1).join('') + '…';
}

function clamp(n: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return n < lo ? lo : n > hi ? hi : n;
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

interface Layout {
  x0: number;
  y0: number;
  inner: number;
  keyW: number;
  descW: number;
  colW: number;
  cols: number;
  headerLines: number;
  scroll: number;
  entries: WhichKeyEntry[];
}

export class WhichKeyDialog implements Dialog {
  rect = { x: 0, y: 0, w: 0, h: 0 };
  visible = true;
  result?: Promise<unknown>;

  private readonly opts: WhichKeyOptions;
  private readonly all: WhichKeyEntry[];
  private query = '';
  private cursor = 0;
  private scroll = 0;
  private layout: Layout | null = null;
  private settled = false;
  private resolveResult: ((v: unknown) => void) | null = null;

  constructor(bindings?: KeybindSource, opts: WhichKeyOptions = {}) {
    this.opts = opts;
    this.all = sortEntries(readBindings(bindings));
    this.result = new Promise<unknown>((resolve) => {
      this.resolveResult = resolve;
    });
  }

  /* ---- introspection (also used by tests) ---- */

  /** Every binding known to the dialog, sorted for display. */
  entries(): WhichKeyEntry[] {
    return this.all;
  }

  /** Entries matching the current filter. */
  filtered(): WhichKeyEntry[] {
    const q = this.query.trim().toLowerCase();
    if (!q) return this.all;
    return this.all.filter((e) => {
      const hay = `${e.action} ${e.keys.join(' ')} ${e.description}`.toLowerCase();
      return hay.includes(q);
    });
  }

  /** Current filter text. */
  filter(): string {
    return this.query;
  }

  /** Index of the highlighted entry within `filtered()`. */
  selectedIndex(): number {
    return this.cursor;
  }

  /** The highlighted entry, if any. */
  selected(): WhichKeyEntry | null {
    return this.filtered()[this.cursor] ?? null;
  }

  invalidate(): void {
    /* rendering is stateless; nothing cached beyond layout */
  }

  /* ---- lifecycle ---- */

  dismiss(): void {
    if (this.settled) return;
    this.settled = true;
    this.visible = false;
    this.resolveResult?.(null);
    this.opts.onClose?.();
  }

  private activate(entry: WhichKeyEntry): void {
    if (this.settled) return;
    this.settled = true;
    this.visible = false;
    this.opts.onAction?.(entry.action);
    this.resolveResult?.(entry.action);
    this.opts.onClose?.();
  }

  /* ---- input ---- */

  onKey(e: KeyEvent): boolean {
    const ctrl = e.mods.includes('ctrl');
    const key = e.key;

    if (key === 'esc') {
      this.dismiss();
      return true;
    }
    if (key === 'enter') {
      const entry = this.selected();
      if (entry) this.activate(entry);
      else this.dismiss();
      return true;
    }
    if (key === 'up' || (ctrl && key === 'p')) {
      this.move(-1);
      return true;
    }
    if (key === 'down' || (ctrl && key === 'n')) {
      this.move(1);
      return true;
    }
    if (key === 'left') {
      this.move(-this.cols());
      return true;
    }
    if (key === 'right') {
      this.move(this.cols());
      return true;
    }
    if (key === 'tab') {
      this.move(e.mods.includes('shift') ? -1 : 1);
      return true;
    }
    if (key === 'pageup') {
      this.move(-this.pageSize());
      return true;
    }
    if (key === 'pagedown') {
      this.move(this.pageSize());
      return true;
    }
    if (key === 'home') {
      this.cursor = 0;
      return true;
    }
    if (key === 'end') {
      this.cursor = Math.max(0, this.filtered().length - 1);
      return true;
    }
    if (key === 'backspace') {
      this.setQuery(Array.from(this.query).slice(0, -1).join(''));
      return true;
    }
    if (ctrl && key === 'u') {
      this.setQuery('');
      return true;
    }
    if (key === 'char' && e.char !== undefined) {
      if (e.char === '?' && this.query.length === 0) {
        this.dismiss();
        return true;
      }
      this.setQuery(this.query + e.char);
      return true;
    }
    if (key === 'space') {
      this.setQuery(this.query + ' ');
      return true;
    }
    // Swallow everything else so stray keys never leak into the editor.
    return true;
  }

  onMouse(e: MouseEvent): boolean {
    const layout = this.layout;
    if (!layout) return false;
    if (e.kind === 'scroll-up') {
      this.move(-1);
      return true;
    }
    if (e.kind === 'scroll-down') {
      this.move(1);
      return true;
    }
    if (e.kind !== 'down' || e.button !== 0) return false;

    const row = e.y - layout.y0 - 1 - layout.headerLines;
    const col = e.x - layout.x0 - 1;
    if (row < 0 || col < 0 || col >= layout.inner) return false;
    const colIndex = Math.floor(col / layout.colW);
    if (colIndex < 0 || colIndex >= layout.cols) return false;
    const index = (row + layout.scroll) * layout.cols + colIndex;
    const entries = this.filtered();
    const entry = entries[index];
    if (!entry) return false;
    this.cursor = index;
    this.activate(entry);
    return true;
  }

  /* ---- internals ---- */

  private setQuery(q: string): void {
    this.query = q;
    this.cursor = 0;
    this.scroll = 0;
  }

  private cols(): number {
    return this.layout?.cols ?? 1;
  }

  private pageSize(): number {
    const layout = this.layout;
    if (!layout) return 1;
    const visible = Math.max(1, this.rect.h - 2 - layout.headerLines - 1);
    return visible * layout.cols;
  }

  private move(delta: number): void {
    const n = this.filtered().length;
    if (n === 0) {
      this.cursor = 0;
      return;
    }
    this.cursor = clamp(this.cursor + delta, 0, n - 1);
  }

  /* ---- rendering ---- */

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const colors = theme.colors;
    const fg = colors.fg ?? 'ansi7';
    const muted = colors.muted ?? fg;
    const accent = colors.accent ?? fg;
    const border = colors.border ?? muted;
    const bg = colors.bg ?? 'ansi0';
    const sel = colors.sel ?? accent;

    const entries = this.filtered();
    if (this.cursor >= entries.length) this.cursor = Math.max(0, entries.length - 1);

    const width = Math.max(MIN_WIDTH, this.rect.w || MIN_WIDTH);
    const inner = width - 2;

    const keyW = Math.min(
      MAX_KEY,
      Math.max(3, ...entries.map((e) => displayKeys(e).length), 3),
    );
    const descW = Math.min(
      MAX_DESC,
      Math.max(0, ...entries.map((e) => Math.min(MAX_DESC, e.description.length))),
    );
    const colW = keyW + 2 + descW + 2;
    const cols = Math.max(1, Math.floor(inner / colW));
    const totalRows = Math.max(1, Math.ceil(entries.length / cols));

    const headerLines = 2; // filter line + spacer
    const footerLines = 1;
    const height =
      this.rect.h > 0
        ? this.rect.h
        : Math.min(totalRows + headerLines + footerLines + 2, 30);

    const x0 = this.rect.x;
    const y0 = this.rect.y;

    // Keep the cursor row visible.
    const visibleRows = Math.max(1, height - 2 - headerLines - footerLines);
    const cursorRow = Math.floor(this.cursor / cols);
    if (cursorRow < this.scroll) this.scroll = cursorRow;
    else if (cursorRow >= this.scroll + visibleRows) this.scroll = cursorRow - visibleRows + 1;
    this.scroll = clamp(this.scroll, 0, Math.max(0, totalRows - visibleRows));

    this.layout = {
      x0,
      y0,
      inner,
      keyW,
      descW,
      colW,
      cols,
      headerLines,
      scroll: this.scroll,
      entries,
    };

    // Frame.
    buf.fill(x0, y0, width, height, ' ', { bg });
    const borderStyle: Style = { fg: border, bg };
    buf.set(x0, y0, BOX.tl, borderStyle);
    buf.set(x0 + width - 1, y0, BOX.tr, borderStyle);
    buf.set(x0, y0 + height - 1, BOX.bl, borderStyle);
    buf.set(x0 + width - 1, y0 + height - 1, BOX.br, borderStyle);
    for (let x = 1; x < width - 1; x++) {
      buf.set(x0 + x, y0, BOX.h, borderStyle);
      buf.set(x0 + x, y0 + height - 1, BOX.h, borderStyle);
    }
    for (let y = 1; y < height - 1; y++) {
      buf.set(x0, y0 + y, BOX.v, borderStyle);
      buf.set(x0 + width - 1, y0 + y, BOX.v, borderStyle);
    }

    // Title, embedded in the top border.
    const title = this.opts.title ?? 'Which key';
    const titleText = ` ${title} `;
    buf.text(x0 + 2, y0, truncate(titleText, Math.max(0, width - 4)), {
      fg: accent,
      bg,
      bold: true,
    });

    // Filter line.
    const count = entries.length;
    const total = this.all.length;
    const filterLabel = this.query
      ? `filter: ${this.query}`
      : 'type to filter · enter run · esc close';
    buf.text(x0 + 1, y0 + 1, truncate(filterLabel, Math.max(0, inner - 12)), {
      fg: this.query ? fg : muted,
      bg,
      dim: !this.query,
    });
    const counter = `${count}/${total}`;
    buf.text(x0 + width - 1 - counter.length, y0 + 1, counter, { fg: muted, bg });

    // Entries.
    const startY = y0 + 1 + headerLines;
    const maxRows = Math.min(visibleRows, height - 2 - headerLines - footerLines);
    for (let r = 0; r < maxRows; r++) {
      const rowIndex = this.scroll + r;
      for (let c = 0; c < cols; c++) {
        const index = rowIndex * cols + c;
        const entry = entries[index];
        if (!entry) continue;
        const selected = index === this.cursor;
        const cx = x0 + 1 + c * colW;
        const cy = startY + r;
        const marker = selected ? '>' : ' ';
        const keyText = truncate(displayKeys(entry), keyW);
        const descText = truncate(entry.description, Math.max(0, inner - (c * colW + keyW + 3)));

        const keyStyle: Style = selected
          ? { fg: sel, bg, bold: true }
          : { fg: accent, bg };
        const descStyle: Style = selected
          ? { fg: sel, bg, bold: true }
          : { fg: fg, bg };

        buf.text(cx, cy, marker, { fg: selected ? sel : muted, bg });
        buf.text(cx + 1, cy, keyText, keyStyle);
        buf.text(cx + 1 + keyW + 1, cy, descText, descStyle);
      }
    }

    if (entries.length === 0) {
      buf.text(x0 + 1, startY, truncate('no matching bindings', inner), {
        fg: muted,
        bg,
        dim: true,
      });
    }

    // Footer hint.
    const footer = '↑↓←→ move · enter run · esc close';
    buf.text(x0 + 1, y0 + height - 1, truncate(footer, Math.max(0, inner)), {
      fg: muted,
      bg,
      dim: true,
    });
  }
}

export default WhichKeyDialog;
