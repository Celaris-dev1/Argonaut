// thinking-block: collapsible reasoning display with Alt+T visibility toggle
// and an effort badge (§1 thinking, §6 keybinds).
//
// Structural typing note: the interfaces below mirror the wave-2 contract
// (ui-core Component/RenderCtx, term-buffer Style, theme Theme) so this module
// compiles and tests in isolation while remaining drop-in compatible with the
// real shared types.

export type KeyMod = 'ctrl' | 'alt' | 'shift';

export interface KeyEvent {
  key: string;
  char?: string;
  mods: KeyMod[];
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'max';

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface BufferLike {
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
}

export interface RenderCtx {
  buf: BufferLike;
  theme: Theme;
  focused: boolean;
  now: number;
}

/** Minimal Component surface this block satisfies (see ui-core contract). */
export interface ComponentLike {
  rect: Rect;
  visible: boolean;
  render(ctx: RenderCtx): void;
  onKey?(e: KeyEvent): boolean | 'bubble';
  invalidate(): void;
}

/* ------------------------------------------------------------------ */
/* Effort badge                                                        */
/* ------------------------------------------------------------------ */

const EFFORT_ORDER: EffortLevel[] = ['low', 'medium', 'high', 'max'];

/** Normalize unknown effort values to a displayable level. */
export function normalizeEffort(effort: unknown): EffortLevel {
  if (typeof effort === 'string' && (EFFORT_ORDER as string[]).includes(effort)) {
    return effort as EffortLevel;
  }
  return 'medium';
}

/**
 * Effort badge: a glyph paired with a text label (a11y — never color-only).
 * Glyph count scales with effort so it is distinguishable without color.
 */
export function effortBadge(effort: EffortLevel): string {
  const idx = EFFORT_ORDER.indexOf(effort);
  const glyphs = '·'.repeat(idx + 1);
  return `${glyphs} ${effort}`;
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/** Word-wrap plain text to a width; never returns empty lines for empty text. */
export function wrapPlain(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const para of s.split('\n')) {
    if (para === '') {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line === '') {
        line = word;
      } else if (line.length + 1 + word.length <= w) {
        line += ' ' + word;
      } else {
        out.push(line);
        line = word;
      }
      // Hard-break words longer than the width.
      while (line.length > w) {
        out.push(line.slice(0, w));
        line = line.slice(w);
      }
    }
    if (line !== '') out.push(line);
  }
  return out.length > 0 ? out : [''];
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + '…';
}

/* ------------------------------------------------------------------ */
/* ThinkingBlock                                                       */
/* ------------------------------------------------------------------ */

/**
 * Collapsible thinking block.
 *
 * - `expanded` controls this individual block (click / enter).
 * - `visible` is the global Alt+T toggle: when false the block renders
 *   nothing at all (thinking hidden across the timeline).
 * - When collapsed but visible, renders a single header line:
 *   `▸ thinking <badge> · N words` — dimmed, non-intrusive.
 * - When expanded, renders the header plus the wrapped reasoning text in
 *   the theme's `thinking` color, clipped to the component rect.
 */
export class ThinkingBlock implements ComponentLike {
  rect: Rect = { x: 0, y: 0, w: 40, h: 4 };
  /** Global visibility (Alt+T). Hidden blocks render nothing. */
  visible = true;
  /** Per-block expansion state. */
  expanded = false;

  private text = '';
  private effort: EffortLevel = 'medium';
  private dirty = true;

  constructor(opts?: { text?: string; effort?: EffortLevel; expanded?: boolean }) {
    if (opts?.text !== undefined) this.text = opts.text;
    if (opts?.effort !== undefined) this.effort = opts.effort;
    if (opts?.expanded !== undefined) this.expanded = opts.expanded;
  }

  /** Replace the reasoning content (streaming updates call this repeatedly). */
  setText(text: string): void {
    if (text !== this.text) {
      this.text = text;
      this.dirty = true;
    }
  }

  getText(): string {
    return this.text;
  }

  setEffort(effort: EffortLevel): void {
    if (effort !== this.effort) {
      this.effort = effort;
      this.dirty = true;
    }
  }

  getEffort(): EffortLevel {
    return this.effort;
  }

  /** Alt+T handler: flip global visibility. */
  toggle(): void {
    this.visible = !this.visible;
    this.dirty = true;
  }

  /** Expand/collapse this block. */
  setExpanded(v: boolean): void {
    if (v !== this.expanded) {
      this.expanded = v;
      this.dirty = true;
    }
  }

  invalidate(): void {
    this.dirty = true;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  onKey(e: KeyEvent): boolean | 'bubble' {
    if (e.mods.includes('alt') && e.key === 't') {
      this.toggle();
      return true;
    }
    if (e.key === 'enter' || e.key === ' ') {
      this.setExpanded(!this.expanded);
      return true;
    }
    return 'bubble';
  }

  render(ctx: RenderCtx): void {
    this.dirty = false;
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (!this.visible || w <= 0 || h <= 0) return;

    const thinkingStyle: Style = { fg: theme.colors['thinking'] ?? theme.colors['muted'], italic: true };
    const dimStyle: Style = { fg: theme.colors['muted'], dim: true };

    if (!this.expanded) {
      // Collapsed: one summary line. Glyph + label (a11y), word count.
      const words = this.text.trim() === '' ? 0 : this.text.trim().split(/\s+/).length;
      const label = `▸ thinking ${effortBadge(this.effort)} · ${words} words`;
      buf.fill(x, y, w, Math.min(1, h), ' ', dimStyle);
      buf.text(x, y, truncate(label, w), dimStyle);
      return;
    }

    // Expanded: header line + wrapped body, clipped to rect.
    const header = `▾ thinking ${effortBadge(this.effort)}`;
    buf.fill(x, y, w, h, ' ', thinkingStyle);
    buf.text(x, y, truncate(header, w), thinkingStyle);

    const bodyWidth = Math.max(0, w - 2); // 2-col indent
    const lines = wrapPlain(this.text, bodyWidth);
    const maxBody = h - 1;
    for (let i = 0; i < Math.min(lines.length, maxBody); i++) {
      buf.text(x + 2, y + 1 + i, truncate(lines[i] ?? '', bodyWidth), thinkingStyle);
    }
    // Overflow indicator when content exceeds the rect.
    if (lines.length > maxBody) {
      const more = `… +${lines.length - maxBody} more lines`;
      buf.text(x + 2, y + h - 1, truncate(more, bodyWidth), dimStyle);
    }
  }
}
