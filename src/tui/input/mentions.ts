/**
 * editor-mentions — @file fuzzy mention popup.
 *
 * Responsibilities:
 *  - Detect an active `@` mention token in the editor buffer (with optional
 *    `#L10-20` / `#L10` / `#L10-` line-range suffix).
 *  - Pull candidate paths from `client.listFiles(query, limit)` and fuzzy-rank
 *    them (folders included, trailing `/`).
 *  - Render a popup component (contract `Component` shape) with a selection
 *    cursor, scrolling, and keyboard handling.
 *  - Produce the text to insert when a candidate is accepted, preserving any
 *    line-range suffix the user already typed.
 *  - Stub MCP resource entries (§6): `mcp://server/resource` style entries are
 *    surfaced as a separate, clearly-labelled group.
 *
 * The module is deliberately dependency-free (structural typing only) so it can
 * be unit-tested in isolation before the rest of the TUI lands.
 */

// ---------------------------------------------------------------------------
// Structural types (mirror the shared contract without importing it)
// ---------------------------------------------------------------------------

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

export interface CellBufferLike {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
}

export interface ThemeLike {
  name?: string;
  mode?: string;
  colors: Record<string, string>;
}

export interface RenderCtxLike {
  buf: CellBufferLike;
  theme: ThemeLike;
  focused: boolean;
  now: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KeyEventLike {
  key: string;
  char?: string;
  mods: string[];
  raw?: string;
}

/** Minimal slice of TuiClient that mentions needs. */
export interface FileLister {
  listFiles(q: string, limit?: number): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Line-range parsing
// ---------------------------------------------------------------------------

export interface LineRange {
  /** 1-based inclusive start. */
  start: number;
  /** 1-based inclusive end; `null` means "to end of file" (open range). */
  end: number | null;
}

/**
 * Parse a `#L…` suffix. Accepted forms:
 *   `#L10`      -> {start:10,end:10}
 *   `#L10-20`   -> {start:10,end:20}
 *   `#L10-`     -> {start:10,end:null}
 *   `#L10:20`   -> {start:10,end:20}   (colon tolerated)
 * Returns null when the text does not carry a valid range.
 */
export function parseLineRange(suffix: string): LineRange | null {
  if (!suffix) return null;
  const m = /^#L(\d+)(?:[-:](\d*))?$/.exec(suffix);
  if (!m) return null;
  const start = Number(m[1]);
  if (!Number.isFinite(start) || start < 1) return null;
  const endRaw = m[2];
  if (endRaw === undefined) return { start, end: start };
  if (endRaw === '') return { start, end: null };
  const end = Number(endRaw);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
}

/** Render a LineRange back to canonical `#L…` form. */
export function formatLineRange(r: LineRange): string {
  if (r.end === null) return `#L${r.start}-`;
  if (r.end === r.start) return `#L${r.start}`;
  return `#L${r.start}-${r.end}`;
}

// ---------------------------------------------------------------------------
// Mention token detection
// ---------------------------------------------------------------------------

export interface MentionToken {
  /** Index of the `@` in the buffer. */
  start: number;
  /** Index just past the token (exclusive). */
  end: number;
  /** Raw text after `@`, e.g. `src/foo.ts#L10-20`. */
  raw: string;
  /** Path portion (no line range). */
  query: string;
  /** Parsed line range, if present. */
  range: LineRange | null;
  /** Raw `#…` suffix text (empty when absent). */
  rangeText: string;
}

const MENTION_CHAR = /[A-Za-z0-9_./\\@~#:-]/;

/**
 * Find the mention token that the cursor sits inside.
 *
 * A mention starts at an `@` that is either at buffer start or preceded by
 * whitespace / `(` / `[` / `"` / `'`. It extends over path-ish characters and
 * an optional `#L…` range. Returns null when the cursor is not in a mention.
 */
export function findMention(text: string, cursor: number): MentionToken | null {
  if (cursor < 0 || cursor > text.length) return null;

  // Walk backwards to the nearest `@` that could start a mention.
  let at = -1;
  for (let i = cursor - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === '@') {
      const prev = i > 0 ? text[i - 1]! : '';
      if (prev === '' || /\s/.test(prev) || '([{"\''.includes(prev)) {
        at = i;
        break;
      }
      // An `@` glued to a word (e.g. email) is not a mention start.
      return null;
    }
    if (!MENTION_CHAR.test(ch)) return null;
  }
  if (at < 0) return null;

  // Walk forwards to the end of the token.
  let end = at + 1;
  while (end < text.length && MENTION_CHAR.test(text[end]!)) end++;

  const raw = text.slice(at + 1, end);
  if (raw.length === 0) {
    return { start: at, end, raw: '', query: '', range: null, rangeText: '' };
  }

  // Split off a trailing `#L…` range if present.
  const hashIdx = raw.lastIndexOf('#');
  if (hashIdx >= 0) {
    const rangeText = raw.slice(hashIdx);
    const range = parseLineRange(rangeText);
    if (range) {
      return {
        start: at,
        end,
        raw,
        query: raw.slice(0, hashIdx),
        range,
        rangeText,
      };
    }
  }

  return { start: at, end, raw, query: raw, range: null, rangeText: '' };
}

// ---------------------------------------------------------------------------
// Fuzzy matching
// ---------------------------------------------------------------------------

export interface FuzzyMatch {
  score: number;
  /** Indices in the haystack that matched, ascending. */
  indices: number[];
}

/**
 * Subsequence fuzzy match with bonuses for:
 *  - consecutive matches
 *  - matches at path-segment boundaries (`/`, `-`, `_`, `.`)
 *  - matches in the basename
 *  - prefix matches
 * Returns null when the query is not a subsequence of the haystack.
 */
export function fuzzyMatch(query: string, haystack: string): FuzzyMatch | null {
  if (query.length === 0) return { score: 0, indices: [] };
  const q = query.toLowerCase();
  const h = haystack.toLowerCase();
  if (q.length > h.length) return null;

  const indices: number[] = [];
  let score = 0;
  let hi = 0;
  let prevMatch = -2;

  const basenameStart = h.lastIndexOf('/') + 1;

  for (let qi = 0; qi < q.length; qi++) {
    const qc = q[qi]!;
    let found = -1;
    while (hi < h.length) {
      if (h[hi] === qc) {
        found = hi;
        break;
      }
      hi++;
    }
    if (found < 0) return null;

    indices.push(found);
    score += 1;
    if (found === prevMatch + 1) score += 4; // consecutive
    if (found === 0) score += 4; // start of string
    else {
      const prevCh = h[found - 1]!;
      if (prevCh === '/' || prevCh === '-' || prevCh === '_' || prevCh === '.') {
        score += 2; // segment boundary
      }
    }
    if (found >= basenameStart) score += 1; // basename bonus
    prevMatch = found;
    hi = found + 1;
  }

  // Prefer shorter haystacks when scores tie.
  score -= Math.floor(h.length / 64);
  return { score, indices };
}

export interface RankedCandidate {
  /** Display label, e.g. `src/tui/app.ts` or `src/tui/`. */
  label: string;
  /** Text inserted into the editor (path, no range). */
  insert: string;
  /** True for directory entries. */
  isDir: boolean;
  /** True for stubbed MCP resource entries. */
  isMcp: boolean;
  /** Fuzzy score (higher is better). */
  score: number;
  /** Matched character indices for highlighting. */
  indices: number[];
}

/**
 * Rank a flat list of paths against a query. Directories are kept (they end in
 * `/`); the caller decides whether to descend into them.
 */
export function rankCandidates(
  query: string,
  paths: string[],
  limit = 50,
): RankedCandidate[] {
  const out: RankedCandidate[] = [];
  const seen = new Set<string>();

  for (const p of paths) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const isDir = p.endsWith('/');
    const isMcp = p.startsWith('mcp://');
    // Match against the path without a trailing slash so `src/` matches `src`.
    const hay = isDir ? p.slice(0, -1) : p;
    const m = fuzzyMatch(query, hay);
    if (!m) continue;
    out.push({
      label: p,
      insert: p,
      isDir,
      isMcp,
      score: m.score + (isDir ? 0 : 1), // slight preference for files
      indices: m.indices,
    });
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Shorter paths first on ties, then lexicographic for determinism.
    if (a.label.length !== b.label.length) return a.label.length - b.label.length;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });

  return out.slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// MCP resource stubs (§6)
// ---------------------------------------------------------------------------

export interface McpResource {
  server: string;
  uri: string;
  name?: string;
}

/**
 * Convert MCP resources into synthetic path-like entries so they flow through
 * the same ranking pipeline. Wave 2 stubs the source; wave 3 wires real MCP.
 */
export function mcpResourcePaths(resources: McpResource[]): string[] {
  return resources.map((r) => `mcp://${r.server}/${r.uri.replace(/^\/+/, '')}`);
}

// ---------------------------------------------------------------------------
// MentionPopup component
// ---------------------------------------------------------------------------

export interface MentionItem {
  label: string;
  insert: string;
  isDir?: boolean;
  isMcp?: boolean;
  indices?: number[];
}

export interface MentionPopupOptions {
  /** Max visible rows. */
  maxRows?: number;
  /** Max candidates fetched from the client. */
  fetchLimit?: number;
  /** Debounce for async fetches, ms. */
  debounceMs?: number;
}

/**
 * Popup that lists `@`-mention candidates. It owns no I/O beyond the injected
 * `FileLister`; the editor drives it via `update()` / `onKey()`.
 */
export class MentionPopup {
  rect: Rect = { x: 0, y: 0, w: 40, h: 0 };
  visible = false;

  private items: MentionItem[] = [];
  private selected = 0;
  private scroll = 0;
  private token: MentionToken | null = null;
  private readonly maxRows: number;
  private readonly fetchLimit: number;
  private readonly debounceMs: number;

  /** Optional MCP resource source (stubbed in wave 2). */
  mcpResources: McpResource[] = [];

  constructor(
    private readonly lister: FileLister,
    opts: MentionPopupOptions = {},
  ) {
    this.maxRows = opts.maxRows ?? 8;
    this.fetchLimit = opts.fetchLimit ?? 200;
    this.debounceMs = opts.debounceMs ?? 0;
  }

  /** Currently highlighted item, or null when the popup is closed/empty. */
  current(): MentionItem | null {
    if (!this.visible) return null;
    return this.items[this.selected] ?? null;
  }

  items_(): MentionItem[] {
    return this.items.slice();
  }

  selectedIndex(): number {
    return this.selected;
  }

  token_(): MentionToken | null {
    return this.token;
  }

  /** Open the popup for a trigger; `@` is the only supported trigger here. */
  open(trigger: '@' | '/' | '!'): void {
    if (trigger !== '@') {
      this.close();
      return;
    }
    this.visible = true;
    this.selected = 0;
    this.scroll = 0;
    this.items = [];
  }

  close(): void {
    this.visible = false;
    this.items = [];
    this.selected = 0;
    this.scroll = 0;
    this.token = null;
  }

  /**
   * Recompute candidates for the given buffer + cursor. Returns the token that
   * was detected (or null). Async because it may hit `listFiles`.
   */
  async update(text: string, cursor: number): Promise<MentionToken | null> {
    const token = findMention(text, cursor);
    this.token = token;
    if (!token) {
      this.close();
      return null;
    }
    if (!this.visible) this.open('@');

    const query = token.query;
    let paths: string[] = [];
    try {
      paths = await this.lister.listFiles(query, this.fetchLimit);
    } catch {
      paths = [];
    }
    if (this.mcpResources.length > 0) {
      paths = paths.concat(mcpResourcePaths(this.mcpResources));
    }

    const ranked = rankCandidates(query, paths, this.fetchLimit);
    this.items = ranked.map((r) => ({
      label: r.label,
      insert: r.insert,
      isDir: r.isDir,
      isMcp: r.isMcp,
      indices: r.indices,
    }));

    // Keep the selection in range.
    if (this.selected >= this.items.length) this.selected = Math.max(0, this.items.length - 1);
    this.clampScroll();
    return token;
  }

  /** Synchronous variant for tests / pre-fetched candidate lists. */
  setCandidates(query: string, paths: string[]): void {
    const ranked = rankCandidates(query, paths, this.fetchLimit);
    this.items = ranked.map((r) => ({
      label: r.label,
      insert: r.insert,
      isDir: r.isDir,
      isMcp: r.isMcp,
      indices: r.indices,
    }));
    this.visible = true;
    if (this.selected >= this.items.length) this.selected = Math.max(0, this.items.length - 1);
    this.clampScroll();
  }

  /**
   * Handle a key. Returns:
   *  - `{ kind:'consumed' }` when the popup handled it,
   *  - `{ kind:'accept', text }` when the user accepted a candidate (text is the
   *    full replacement for the mention token, including any line range),
   *  - `{ kind:'close' }` when the popup dismissed itself,
   *  - `null` when the key is not relevant.
   */
  onKey(e: KeyEventLike): MentionKeyResult | null {
    if (!this.visible) return null;
    const key = e.key;

    if (key === 'esc') {
      this.close();
      return { kind: 'close' };
    }
    if (key === 'up' || (key === 'p' && e.mods.includes('ctrl'))) {
      this.move(-1);
      return { kind: 'consumed' };
    }
    if (key === 'down' || (key === 'n' && e.mods.includes('ctrl'))) {
      this.move(1);
      return { kind: 'consumed' };
    }
    if (key === 'pageup') {
      this.move(-this.maxRows);
      return { kind: 'consumed' };
    }
    if (key === 'pagedown') {
      this.move(this.maxRows);
      return { kind: 'consumed' };
    }
    if (key === 'tab' || key === 'enter') {
      const item = this.current();
      if (!item) return { kind: 'consumed' };
      const text = this.acceptText(item);
      this.close();
      return { kind: 'accept', text };
    }
    return null;
  }

  /**
   * Build the text that replaces the mention token when `item` is accepted.
   * Preserves the user's line-range suffix when present.
   */
  acceptText(item: MentionItem): string {
    const range = this.token?.range ?? null;
    const suffix = range ? formatLineRange(range) : '';
    // Directories keep their trailing slash so the user can keep typing.
    return `@${item.insert}${suffix}`;
  }

  private move(delta: number): void {
    if (this.items.length === 0) return;
    const n = this.items.length;
    this.selected = (this.selected + delta + n * 1000) % n;
    this.clampScroll();
  }

  private clampScroll(): void {
    const rows = this.maxRows;
    if (this.selected < this.scroll) this.scroll = this.selected;
    else if (this.selected >= this.scroll + rows) this.scroll = this.selected - rows + 1;
    const maxScroll = Math.max(0, this.items.length - rows);
    if (this.scroll > maxScroll) this.scroll = maxScroll;
    if (this.scroll < 0) this.scroll = 0;
  }

  /** Render into a cell buffer. Mirrors the contract `Component.render`. */
  render(ctx: RenderCtxLike): void {
    if (!this.visible) return;
    const { buf, theme } = ctx;
    const colors = theme.colors;
    const w = this.rect.w;
    const rows = Math.min(this.maxRows, Math.max(1, this.items.length));
    const h = rows + 2; // border top/bottom
    this.rect.h = h;

    const border = colors['border'] ?? 'ansi8';
    const fg = colors['fg'] ?? 'ansi7';
    const muted = colors['muted'] ?? 'ansi8';
    const selBg = colors['sel'] ?? 'ansi4';
    const accent = colors['accent'] ?? 'ansi6';

    // Border.
    buf.fill(this.rect.x, this.rect.y, w, h, ' ', { fg, bg: colors['bg'] });
    buf.text(this.rect.x, this.rect.y, '┌' + '─'.repeat(Math.max(0, w - 2)) + '┐', { fg: border });
    buf.text(this.rect.x, this.rect.y + h - 1, '└' + '─'.repeat(Math.max(0, w - 2)) + '┘', {
      fg: border,
    });

    if (this.items.length === 0) {
      buf.text(this.rect.x + 2, this.rect.y + 1, 'no matches', { fg: muted, italic: true });
      return;
    }

    for (let row = 0; row < rows; row++) {
      const idx = this.scroll + row;
      const item = this.items[idx];
      if (!item) break;
      const y = this.rect.y + 1 + row;
      const isSel = idx === this.selected;
      const style: Style = isSel
        ? { fg: colors['bg'] ?? 'ansi0', bg: selBg, bold: true }
        : { fg: item.isMcp ? accent : fg, dim: item.isDir };

      buf.fill(this.rect.x + 1, y, w - 2, 1, ' ', style);

      const glyph = item.isMcp ? '◆' : item.isDir ? '▸' : '·';
      const label = truncate(item.label, Math.max(1, w - 6));
      buf.text(this.rect.x + 2, y, `${glyph} ${label}`, style);
    }

    // Scroll indicator.
    if (this.items.length > rows) {
      const frac = this.selected / Math.max(1, this.items.length - 1);
      const barY = this.rect.y + 1 + Math.round(frac * (rows - 1));
      buf.set(this.rect.x + w - 1, barY, '█', { fg: accent });
    }
  }
}

export type MentionKeyResult =
  | { kind: 'consumed' }
  | { kind: 'accept'; text: string }
  | { kind: 'close' };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Truncate a string to `w` display cells, appending `…` when cut. */
export function truncate(s: string, w: number): string {
  if (w <= 0) return '';
  if (s.length <= w) return s;
  if (w === 1) return '…';
  return s.slice(0, w - 1) + '…';
}

/**
 * Apply an accepted mention to the buffer. Returns the new text and cursor
 * position. `token` must be the token the popup was opened for.
 */
export function applyMention(
  text: string,
  token: MentionToken,
  replacement: string,
): { text: string; cursor: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const next = before + replacement + after;
  return { text: next, cursor: before.length + replacement.length };
}

/**
 * Rank `items` against `q` with {@link fuzzyMatch}: best score first, ties in
 * input order, non-matches dropped, at most `limit` results.
 */
export function fuzzyFilter(q: string, items: string[], limit: number): string[] {
  const scored: Array<{ item: string; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const m = fuzzyMatch(q, item);
    if (m) scored.push({ item, score: m.score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(0, limit)).map((s) => s.item);
}
