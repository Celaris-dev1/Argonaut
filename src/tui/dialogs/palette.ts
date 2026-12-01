/**
 * Command palette (Ctrl+P).
 *
 * A single fuzzy-searchable list that merges two kinds of entries:
 *
 *   - slash commands (`/model`, `/compact`, …) sourced from the SlashRegistry
 *   - keybind actions (`cycle_mode`, `rewind`, …) with their key hints
 *
 * The dialog is deliberately self-contained: it declares the minimal
 * Component/Dialog surface from the wave-2 contract so it can be unit tested
 * with a fake cell buffer, and it never touches I/O. The caller supplies the
 * command list, the action list and the keybind map; the dialog only ranks,
 * renders and reports the selection back through a callback + promise.
 */

/* ------------------------------------------------------------------ */
/* Minimal UI surface (matches tui/ui/component.ts contract)           */
/* ------------------------------------------------------------------ */

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface CellBuffer {
  cols: number;
  rows: number;
  set(x: number, y: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface KeyEvent {
  key: string;
  char?: string;
  mods: string[];
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Theme {
  colors: Record<string, string>;
}

export interface RenderCtx {
  buf: CellBuffer;
  theme: Theme;
  focused: boolean;
  now: number;
}

export abstract class BaseComponent {
  rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  visible = true;
  abstract render(ctx: RenderCtx): void;
  invalidate(): void {}
}

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** Shape of a slash command as far as the palette cares. */
export interface PaletteCommandInput {
  name: string;
  description?: string;
  args?: string;
}

/** Shape of a keybind action as far as the palette cares. */
export interface PaletteActionInput {
  action: string;
  /** Human label; defaults to a humanized form of `action`. */
  label?: string;
  description?: string;
  /** Explicit key hint; overrides the keybind map. */
  hint?: string | string[];
}

export type PaletteResult =
  | { kind: 'command'; name: string; args: string; insert: string }
  | { kind: 'action'; action: string };

export interface PaletteOptions {
  /** Slash commands to offer. Defaults to none. */
  commands?: PaletteCommandInput[];
  /** Actions to offer. Defaults to the built-in action table. */
  actions?: PaletteActionInput[];
  /** Keybind map (`action -> 'ctrl+x u' | ['ctrl+x u', …]`) used for hints. */
  keybinds?: Record<string, string | string[]>;
  /** Called once when an entry is chosen. */
  onSelect?: (result: PaletteResult) => void;
  /** Dialog title; defaults to "Command palette". */
  title?: string;
}

export interface PaletteItem {
  kind: 'command' | 'action';
  /** Stable identifier: command name (no slash) or action id. */
  id: string;
  /** Display label, e.g. `/model` or `Cycle mode`. */
  label: string;
  description: string;
  /** Key hint, e.g. `ctrl+x m`; empty for commands without a binding. */
  hint: string;
  /** Text the caller may drop into the editor when this item is chosen. */
  insert: string;
}

/* ------------------------------------------------------------------ */
/* Built-in action table (hints only — keybinds.ts owns real dispatch) */
/* ------------------------------------------------------------------ */

/**
 * Default key hints per the §6 table. These are *display* hints: the palette
 * never dispatches keys itself, so a stale hint can never break behaviour.
 * Callers pass the live keybind map to override them.
 */
export const DEFAULT_ACTION_HINTS: Record<string, string> = {
  palette: 'ctrl+p',
  interrupt: 'esc',
  rewind: 'ctrl+x r',
  cycle_mode: 'shift+tab',
  cycle_agent: 'ctrl+x a',
  model_picker: 'ctrl+x m',
  model_cycle: 'ctrl+x c',
  new_session: 'ctrl+x n',
  session_list: 'ctrl+x s',
  undo: 'ctrl+x u',
  redo: 'ctrl+x y',
  compact: 'ctrl+x k',
  background_tool: 'ctrl+b',
  todo_panel: 'ctrl+x t',
  transcript: 'ctrl+x v',
  sidebar: 'ctrl+x b',
  diff_viewer: 'ctrl+x d',
  find: 'ctrl+f',
  toggle_thinking: 'alt+t',
  which_key: '?',
  quit: 'ctrl+c',
  external_editor: 'ctrl+x e',
  stash: 'ctrl+s',
};

const ACTION_DESCRIPTIONS: Record<string, string> = {
  palette: 'Open the command palette',
  interrupt: 'Interrupt the running turn',
  rewind: 'Rewind conversation and/or code',
  cycle_mode: 'Cycle permission mode',
  cycle_agent: 'Cycle active agent',
  model_picker: 'Choose a model',
  model_cycle: 'Cycle to the next model',
  new_session: 'Start a new session',
  session_list: 'Browse sessions',
  undo: 'Undo the last edit',
  redo: 'Redo the last undone edit',
  compact: 'Compact the conversation',
  background_tool: 'Send the running tool to the background',
  todo_panel: 'Toggle the todo panel',
  transcript: 'Toggle the full transcript view',
  sidebar: 'Toggle the sidebar',
  diff_viewer: 'Open the diff viewer',
  find: 'Find in the transcript',
  toggle_thinking: 'Show or hide thinking blocks',
  which_key: 'Show available keybindings',
  quit: 'Quit Argonaut',
  external_editor: 'Open the prompt in $EDITOR',
  stash: 'Stash or restore the draft prompt',
};

/** The full built-in action list, in the contract's declaration order. */
export const PALETTE_ACTIONS: PaletteActionInput[] = Object.keys(DEFAULT_ACTION_HINTS).map(
  (action) => ({
    action,
    label: humanize(action),
    description: ACTION_DESCRIPTIONS[action] ?? '',
  }),
);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** `cycle_mode` -> `Cycle mode`. */
export function humanize(action: string): string {
  const words = action.split(/[_\-\s]+/).filter((w) => w.length > 0);
  if (words.length === 0) return action;
  const first = words[0] ?? '';
  return [first.charAt(0).toUpperCase() + first.slice(1), ...words.slice(1)].join(' ');
}

/**
 * Case-insensitive subsequence fuzzy match with positional bonuses.
 *
 * Returns a score >= 0 on a match, or -1 when `query` is not a subsequence of
 * `target`. Consecutive runs, word-boundary hits and prefix hits score higher
 * so that `mod` ranks `/model` above `/compact`.
 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) return 0;
  if (q.length > t.length) return -1;

  let qi = 0;
  let score = 0;
  let streak = 0;
  let prevIndex = -2;

  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t.charAt(i) !== q.charAt(qi)) {
      streak = 0;
      continue;
    }
    let bonus = 1;
    if (i === prevIndex + 1) {
      streak++;
      bonus += streak * 2; // consecutive characters are a strong signal
    } else {
      streak = 0;
    }
    if (i === 0) bonus += 4; // prefix hit
    else {
      const prev = t.charAt(i - 1);
      if (prev === '/' || prev === ' ' || prev === '_' || prev === '-') bonus += 3; // word start
    }
    score += bonus;
    prevIndex = i;
    qi++;
  }

  if (qi !== q.length) return -1;
  // Prefer shorter targets when scores tie (more specific match).
  return score - Math.min(4, Math.floor(t.length / 40));
}

function hintOf(
  action: string,
  overrides: Record<string, string | string[]> | undefined,
  explicit: string | string[] | undefined,
): string {
  const raw = explicit ?? overrides?.[action] ?? DEFAULT_ACTION_HINTS[action];
  if (raw === undefined) return '';
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((s) => typeof s === 'string' && s.length > 0).join(' / ');
}

function padRight(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

function truncate(s: string, n: number): string {
  if (n <= 0) return '';
  return s.length <= n ? s : s.slice(0, Math.max(0, n - 1)) + '…';
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

const MIN_WIDTH = 40;
const MIN_HEIGHT = 6;

export class PaletteDialog extends BaseComponent {
  private readonly items: PaletteItem[];
  private readonly title: string;
  private readonly onSelect?: (result: PaletteResult) => void;

  private query = '';
  private cursor = 0;
  private scroll = 0;
  private done = false;

  private readonly _result: Promise<PaletteResult | null>;
  private resolveResult!: (v: PaletteResult | null) => void;

  constructor(opts: PaletteOptions = {}) {
    super();
    this.title = opts.title ?? 'Command palette';
    this.onSelect = opts.onSelect;

    const commands = opts.commands ?? [];
    const actions = opts.actions ?? PALETTE_ACTIONS;

    const items: PaletteItem[] = [];
    for (const c of commands) {
      const name = c.name.replace(/^\//, '');
      if (name.length === 0) continue;
      const args = c.args ?? '';
      items.push({
        kind: 'command',
        id: name,
        label: `/${name}`,
        description: c.description ?? '',
        hint: '',
        insert: args.length > 0 ? `/${name} ` : `/${name}`,
      });
    }
    for (const a of actions) {
      const action = a.action;
      if (action.length === 0) continue;
      items.push({
        kind: 'action',
        id: action,
        label: a.label ?? humanize(action),
        description: a.description ?? ACTION_DESCRIPTIONS[action] ?? '',
        hint: hintOf(action, opts.keybinds, a.hint),
        insert: '',
      });
    }
    this.items = items;

    this._result = new Promise<PaletteResult | null>((res) => {
      this.resolveResult = res;
    });
  }

  /** Convenience constructor for the app: pull commands from a registry. */
  static fromRegistry(
    registry: { list(): PaletteCommandInput[] },
    opts: Omit<PaletteOptions, 'commands'> = {},
  ): PaletteDialog {
    let commands: PaletteCommandInput[] = [];
    try {
      commands = registry.list();
    } catch {
      commands = [];
    }
    return new PaletteDialog({ ...opts, commands });
  }

  get result(): Promise<PaletteResult | null> {
    return this._result;
  }

  /** All entries, commands first then actions, in declaration order. */
  all(): PaletteItem[] {
    return this.items.slice();
  }

  /** Current query string. */
  get search(): string {
    return this.query;
  }

  /** Filtered + ranked entries for the current query. */
  filtered(): PaletteItem[] {
    if (this.query.length === 0) return this.all();
    const scored: Array<{ item: PaletteItem; score: number }> = [];
    for (const item of this.items) {
      const labelScore = fuzzyScore(this.query, item.label);
      const idScore = fuzzyScore(this.query, item.id);
      const descScore = fuzzyScore(this.query, item.description);
      const best = Math.max(labelScore, idScore, descScore >= 0 ? descScore - 6 : -1);
      if (best >= 0) scored.push({ item, score: best });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // Stable tie-break: commands before actions, then alphabetical.
      if (a.item.kind !== b.item.kind) return a.item.kind === 'command' ? -1 : 1;
      return a.item.label.localeCompare(b.item.label);
    });
    return scored.map((s) => s.item);
  }

  /** Highlighted entry, if any. */
  selected(): PaletteItem | undefined {
    const f = this.filtered();
    if (f.length === 0) return undefined;
    return f[Math.min(this.cursor, f.length - 1)];
  }

  dismiss(): void {
    if (this.done) return;
    this.done = true;
    this.visible = false;
    this.resolveResult(null);
  }

  private choose(item: PaletteItem): void {
    if (this.done) return;
    this.done = true;
    this.visible = false;
    const result: PaletteResult =
      item.kind === 'command'
        ? { kind: 'command', name: item.id, args: '', insert: item.insert }
        : { kind: 'action', action: item.id };
    this.onSelect?.(result);
    this.resolveResult(result);
  }

  private viewport(): number {
    return Math.max(1, this.rect.h - 5); // borders + search + header + footer
  }

  private clampScroll(): void {
    const total = this.filtered().length;
    const view = this.viewport();
    if (this.cursor < 0) this.cursor = 0;
    if (this.cursor > Math.max(0, total - 1)) this.cursor = Math.max(0, total - 1);
    if (this.cursor < this.scroll) this.scroll = this.cursor;
    if (this.cursor >= this.scroll + view) this.scroll = this.cursor - view + 1;
    const maxScroll = Math.max(0, total - view);
    if (this.scroll > maxScroll) this.scroll = maxScroll;
    if (this.scroll < 0) this.scroll = 0;
  }

  private resetCursor(): void {
    this.cursor = 0;
    this.scroll = 0;
  }

  onKey(e: KeyEvent): boolean | 'bubble' {
    const mods = e.mods ?? [];
    const ctrl = mods.includes('ctrl');
    const alt = mods.includes('alt');

    if (ctrl && e.key === 'c') {
      this.dismiss();
      return true;
    }
    if (e.key === 'esc') {
      this.dismiss();
      return true;
    }
    if (e.key === 'enter') {
      const sel = this.selected();
      if (sel) this.choose(sel);
      return true;
    }
    if (e.key === 'tab') {
      // Complete the query with the highlighted entry's identifier.
      const sel = this.selected();
      if (sel) {
        this.query = sel.kind === 'command' ? sel.id : sel.id;
        this.resetCursor();
      }
      return true;
    }
    if (e.key === 'up' || (ctrl && e.key === 'p')) {
      this.cursor = Math.max(0, this.cursor - 1);
      this.clampScroll();
      return true;
    }
    if (e.key === 'down' || (ctrl && e.key === 'n')) {
      this.cursor = Math.min(Math.max(0, this.filtered().length - 1), this.cursor + 1);
      this.clampScroll();
      return true;
    }
    if (e.key === 'pageup') {
      this.cursor = Math.max(0, this.cursor - this.viewport());
      this.clampScroll();
      return true;
    }
    if (e.key === 'pagedown') {
      this.cursor = Math.min(
        Math.max(0, this.filtered().length - 1),
        this.cursor + this.viewport(),
      );
      this.clampScroll();
      return true;
    }
    if (e.key === 'home') {
      this.cursor = 0;
      this.clampScroll();
      return true;
    }
    if (e.key === 'end') {
      this.cursor = Math.max(0, this.filtered().length - 1);
      this.clampScroll();
      return true;
    }
    if (e.key === 'backspace') {
      this.query = Array.from(this.query).slice(0, -1).join('');
      this.resetCursor();
      return true;
    }
    if (e.key === 'delete') {
      this.query = '';
      this.resetCursor();
      return true;
    }
    if (ctrl && e.key === 'u') {
      this.query = '';
      this.resetCursor();
      return true;
    }
    if (ctrl && e.key === 'w') {
      // Delete the trailing word.
      this.query = this.query.replace(/\s*\S+\s*$/, '');
      this.resetCursor();
      return true;
    }
    if (e.key === 'space' || e.char === ' ') {
      this.query += ' ';
      this.resetCursor();
      return true;
    }
    if (!ctrl && !alt && e.key === 'char' && typeof e.char === 'string' && e.char.length > 0) {
      this.query += e.char;
      this.resetCursor();
      return true;
    }
    return 'bubble';
  }

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const colors = theme.colors;
    const fg = colors.fg ?? 'ansi7';
    const muted = colors.muted ?? fg;
    const accent = colors.accent ?? fg;
    const border = colors.border ?? muted;
    const bg = colors.bg ?? 'ansi0';
    const sel = colors.sel ?? accent;

    const { x, y } = this.rect;
    const w = Math.max(MIN_WIDTH, this.rect.w);
    const h = Math.max(MIN_HEIGHT, this.rect.h);
    const inner = w - 4;

    // Background + frame.
    buf.fill(x, y, w, h, ' ', { bg });
    const borderStyle: Style = { fg: border, bg };
    for (let i = 0; i < w; i++) {
      buf.set(x + i, y, '─', borderStyle);
      buf.set(x + i, y + h - 1, '─', borderStyle);
    }
    for (let j = 0; j < h; j++) {
      buf.set(x, y + j, j === 0 ? '┌' : j === h - 1 ? '└' : '│', borderStyle);
      buf.set(x + w - 1, y + j, j === 0 ? '┐' : j === h - 1 ? '┘' : '│', borderStyle);
    }
    buf.text(x + 2, y, ` ${this.title} `, { fg: accent, bold: true, bg });

    // Search line.
    buf.text(x + 2, y + 1, `> ${this.query}▏`, { fg, bg });

    // Column header.
    buf.text(x + 2, y + 2, padRight('KIND', 5) + padRight('NAME', 24) + 'KEY', {
      fg: muted,
      dim: true,
      bg,
    });

    const rows = this.filtered();
    const view = Math.max(1, h - 5);
    this.clampScroll();

    for (let i = 0; i < view; i++) {
      const item = rows[this.scroll + i];
      const ly = y + 3 + i;
      if (!item) continue;
      const isSel = this.scroll + i === this.cursor;
      const style: Style = isSel ? { bg: sel, fg, bold: true } : { fg, bg };
      const kind = item.kind === 'command' ? 'cmd' : 'act';
      const nameWidth = Math.max(8, Math.min(24, inner - 12));
      const hint = item.hint.length > 0 ? item.hint : '';
      const line =
        padRight(kind, 5) +
        padRight(truncate(item.label, nameWidth), nameWidth) +
        hint;
      buf.text(x + 2, ly, truncate(line, inner), style);

      // Description on the same row when there is room and the row is selected.
      if (isSel && item.description.length > 0) {
        const used = Math.min(inner, line.length);
        const room = inner - used - 2;
        if (room > 8) {
          buf.text(x + 2 + used + 2, ly, truncate(item.description, room), {
            fg: muted,
            bg: sel,
            dim: true,
          });
        }
      }
    }

    if (rows.length === 0) {
      buf.text(x + 2, y + 3, 'no matching commands or actions', { fg: muted, dim: true, bg });
    }

    // Footer.
    buf.text(x + 2, y + h - 2, '↑/↓ move · enter run · tab complete · esc cancel', {
      fg: muted,
      dim: true,
      bg,
    });
  }
}

export default PaletteDialog;
