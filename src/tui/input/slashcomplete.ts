/**
 * Slash command completion popup (§6).
 *
 * Driven by a SlashRegistry: as the user types `/...` in the input editor,
 * this popup lists matching commands with their descriptions and argument
 * hints, supports fuzzy filtering + keyboard navigation, and completes the
 * input on accept.
 *
 * Deliberately self-contained: the registry, key events and cell buffer are
 * consumed structurally so this module works against the real wave-2
 * SlashRegistry / Component / CellBuffer types without importing them.
 */

/** Structural subset of the wave-2 SlashCommand. */
export interface SlashCommandLike {
  name: string;
  description: string;
  args?: string;
}

/** Structural subset of the wave-2 SlashRegistry. */
export interface SlashRegistryLike {
  list(): SlashCommandLike[];
}

/** Structural subset of a term KeyEvent. */
export interface SlashKeyEvent {
  key: string;
  char?: string;
  mods?: string[];
}

/** One row shown in the popup. */
export interface SlashCompleteItem {
  name: string;
  description: string;
  /** Argument hint, e.g. "<file> [--force]" — absent when the command takes none. */
  args?: string;
  /** Full text that should replace the typed token on accept. */
  insert: string;
}

/** Minimal drawing surface (CellBuffer-shaped). */
export interface SlashBuffer {
  text(x: number, y: number, s: string, style?: unknown): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: unknown): void;
}

export interface SlashCompleteOptions {
  /** Max rows shown before scrolling. Default 10. */
  maxRows?: number;
  /** Width of the popup in cells. Default 60. */
  width?: number;
}

const DEFAULT_MAX_ROWS = 10;
const DEFAULT_WIDTH = 60;

/** Subsequence match with contiguity/prefix bonuses; returns score or -1. */
export function slashFuzzyScore(query: string, candidate: string): number {
  if (query.length === 0) return 0;
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (!c.includes(q)) {
    // fall back to plain subsequence
    let ci = 0;
    let score = 0;
    let streak = 0;
    for (let i = 0; i < q.length; i++) {
      const found = c.indexOf(q[i], ci);
      if (found === -1) return -1;
      if (found === ci && i > 0) streak++;
      else streak = 1;
      score += streak;
      ci = found + 1;
    }
    return score;
  }
  const idx = c.indexOf(q);
  let score = 100 - idx * 2;
  if (idx === 0) score += 50; // prefix match
  if (c.length === q.length) score += 25; // exact match
  score += Math.round(20 * (q.length / c.length)); // coverage: longer matched prefix wins
  // prefer commands that share a word boundary with the query (e.g. 'm' -> 'model' over 'mcp')
  if (c[idx + q.length] === undefined) score += 8;
  return score;
}

/** True while the caret sits in the first token of the input and it starts with '/'. */
export function inSlashToken(input: string): boolean {
  if (!input.startsWith('/')) return false;
  // popup stays open while typing the command name (no space yet),
  // and also right after a single trailing space (to show the arg hint).
  const trimmed = input.endsWith(' ') ? input.slice(0, -1) : input;
  if (trimmed.slice(1).includes(' ')) return false;
  return true;
}

export class SlashComplete {
  private registry: SlashRegistryLike;
  private maxRows: number;
  private width: number;
  private open = false;
  private rows: SlashCompleteItem[] = [];
  private sel = 0;
  private hint: SlashCompleteItem | null = null;

  constructor(registry: SlashRegistryLike, opts: SlashCompleteOptions = {}) {
    this.registry = registry;
    this.maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
    this.width = opts.width ?? DEFAULT_WIDTH;
  }

  /** Re-evaluate against the current editor input. Returns whether visible. */
  update(input: string): boolean {
    this.hint = null;
    if (!inSlashToken(input)) {
      this.close();
      return false;
    }
    const query = input.slice(1).trimEnd();
    const scored: Array<{ item: SlashCompleteItem; score: number }> = [];
    for (const cmd of this.registry.list()) {
      const score = slashFuzzyScore(query, cmd.name);
      if (score < 0) continue;
      scored.push({
        item: {
          name: cmd.name,
          description: cmd.description,
          args: cmd.args,
          insert: `/${cmd.name}`,
        },
        score,
      });
    }
    scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
    this.rows = scored.map((s) => s.item);

    if (this.rows.length === 0) {
      this.close();
      return false;
    }
    // Argument hint: exact command typed (with or without trailing space).
    const exact = this.registry.list().find((c) => c.name === query);
    if (exact && input.endsWith(' ')) {
      this.hint = {
        name: exact.name,
        description: exact.description,
        args: exact.args,
        insert: `/${exact.name}`,
      };
    }
    this.open = true;
    if (this.sel >= this.visibleRows()) this.sel = 0;
    return true;
  }

  close(): void {
    this.open = false;
    this.rows = [];
    this.sel = 0;
    this.hint = null;
  }

  get visible(): boolean {
    return this.open;
  }

  items(): SlashCompleteItem[] {
    return this.rows.slice();
  }

  selectedIndex(): number {
    return this.sel;
  }

  selected(): SlashCompleteItem | null {
    return this.rows[this.sel] ?? null;
  }

  visibleRows(): number {
    return Math.min(this.maxRows, this.rows.length);
  }

  /** Argument hint row (exact command + trailing space), if any. */
  argHint(): SlashCompleteItem | null {
    return this.hint;
  }

  move(delta: number): void {
    if (this.rows.length === 0) return;
    const n = this.rows.length;
    this.sel = ((this.sel + delta) % n + n) % n;
  }

  /**
   * Accept the current selection: returns the replacement text for the
   * editor (the completed command plus a trailing space when the command
   * takes arguments), or null when nothing is selected.
   */
  accept(): string | null {
    const item = this.selected();
    if (!item) return null;
    const cmd = this.registry.list().find((c) => c.name === item.name);
    const suffix = cmd?.args ? ' ' : '';
    this.close();
    return item.insert + suffix;
  }

  /**
   * Handle a key event while the popup is open.
   * Returns true when the key was consumed (up/down/tab/enter/esc).
   */
  onKey(e: SlashKeyEvent): boolean {
    if (!this.open) return false;
    const mods = e.mods ?? [];
    switch (e.key) {
      case 'up':
        if (mods.includes('ctrl') || mods.length === 0) {
          this.move(-1);
          return true;
        }
        return false;
      case 'down':
        if (mods.includes('ctrl') || mods.length === 0) {
          this.move(1);
          return true;
        }
        return false;
      case 'tab':
        this.move(1);
        return true;
      case 'enter':
        return false; // enter submits; completion is applied by the editor via accept()
      case 'esc':
        this.close();
        return true;
      default:
        return false;
    }
  }

  /**
   * Render the popup with its top-left corner at (x, y).
   * Rows: "  /name  <args>" padded, description right-aligned/truncated;
   * selected row is marked with '›'. An argument hint row is appended when
   * an exact command has been typed followed by a space.
   */
  render(buf: SlashBuffer, x: number, y: number, selStyle?: unknown, style?: unknown): void {
    if (!this.open) return;
    const w = this.width;
    const rows = this.rows.slice(0, this.visibleRows());
    let row = 0;
    for (const item of rows) {
      const isSel = row === this.sel;
      const st = isSel ? selStyle : style;
      buf.fill(x, y + row, w, 1, ' ', st);
      const marker = isSel ? '› ' : '  ';
      const left = `${marker}/${item.name}${item.args ? ' ' + item.args : ''}`;
      const desc = item.description;
      const descWidth = Math.max(0, w - Math.min(left.length, w - 1) - 1);
      const descTrim = desc.length > descWidth ? desc.slice(0, Math.max(0, descWidth - 1)) + '…' : desc;
      const padded = left.length < w ? left + ' '.repeat(w - left.length) : left.slice(0, w);
      const line = padded.slice(0, Math.max(0, w - descTrim.length)) + descTrim;
      buf.text(x, y + row, line.slice(0, w), st);
      row++;
    }
    if (this.hint) {
      const st = style;
      buf.fill(x, y + row, w, 1, ' ', st);
      const hint = `  args: ${this.hint.args ?? '(none)'}`;
      buf.text(x, y + row, hint.slice(0, w), st);
      row++;
    }
  }
}
