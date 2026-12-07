/**
 * model-picker dialog — searchable model list from the registry with
 * context / cost / capabilities columns, plus a recent list cycled by F2.
 *
 * Self-contained: declares the minimal Component/Dialog surface from the
 * wave-2 contract so it can be tested in isolation with a fake buffer.
 */
import type { ModelInfo } from '../../core/types.ts';
import { prettyModel } from '../components/statusbar.ts';

/** Argo models the free plan cannot use. */
const ARGO_PAID = new Set(['river/kimi-k3.1-pro', 'river/kimi-k3', 'river/glm-5.3', 'river/qwen3.8-27b']);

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
export interface Cell {
  ch: string;
  style: Style;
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

export abstract class BaseComponent {
  rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  visible = true;
  abstract render(ctx: { buf: CellBuffer; theme: Theme; focused: boolean; now: number }): void;
  invalidate(): void {}
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Case-insensitive subsequence fuzzy match; returns score or -1. */
export function fuzzyScore(query: string, target: string): number {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 0;
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      qi++;
      streak++;
      score += 1 + streak; // reward consecutive runs
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

function fmtContext(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function fmtCost(perM: number): string {
  if (perM === 0) return 'free';
  if (perM >= 1) return `$${perM.toFixed(perM % 1 === 0 ? 0 : 2)}`;
  return `$${perM.toFixed(2)}`;
}

/** Capability glyphs, paired with letters so status is not color-only (a11y). */
function capGlyphs(m: ModelInfo): string {
  const c = m.capabilities;
  return [
    c.tools ? 'T' : '-',
    c.vision ? 'V' : '-',
    c.reasoning ? 'R' : '-',
    c.attachments ? 'A' : '-',
  ].join('');
}

export function modelSpec(m: ModelInfo): string {
  return `${m.provider}/${m.id}`;
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

export interface ModelRow {
  model: ModelInfo;
  spec: string;
  recent: boolean;
}

export class ModelPickerDialog extends BaseComponent {
  private query = '';
  private cursor = 0;
  private scroll = 0;
  private recentIdx = -1;
  private _result: Promise<string | null>;
  private resolve!: (v: string | null) => void;
  private done = false;

  constructor(
    private models: ModelInfo[],
    private recent: string[],
    private cb: (spec: string) => void,
  ) {
    super();
    this._result = new Promise<string | null>((res) => (this.resolve = res));
  }

  get result(): Promise<string | null> {
    return this._result;
  }

  /** All rows: recent models first (in recent order), then the rest. */
  rows(): ModelRow[] {
    const bySpec = new Map(this.models.map((m) => [modelSpec(m), m]));
    const seen = new Set<string>();
    const out: ModelRow[] = [];
    for (const spec of this.recent) {
      const m = bySpec.get(spec);
      if (m && !seen.has(spec)) {
        out.push({ model: m, spec, recent: true });
        seen.add(spec);
      }
    }
    for (const m of this.models) {
      const spec = modelSpec(m);
      if (!seen.has(spec)) out.push({ model: m, spec, recent: false });
    }
    return out;
  }

  /** Filtered + ranked rows for the current query. */
  filtered(): ModelRow[] {
    const rows = this.rows();
    if (!this.query) return rows;
    return rows
      .map((r) => {
        const s = Math.max(
          fuzzyScore(this.query, r.model.id),
          r.model.provider === 'argo' ? fuzzyScore(this.query, prettyModel(r.spec)) : -1,
          fuzzyScore(this.query, r.model.provider) >> 1,
        );
        return { r, s };
      })
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.r);
  }

  selected(): ModelRow | undefined {
    const f = this.filtered();
    return f[Math.min(this.cursor, f.length - 1)];
  }

  /** F2: cycle through the recent list, selecting the next recent model. */
  cycleRecent(): void {
    const recents = this.recent.filter((spec) =>
      this.models.some((m) => modelSpec(m) === spec),
    );
    if (recents.length === 0) return;
    this.recentIdx = (this.recentIdx + 1) % recents.length;
    const spec = recents[this.recentIdx];
    const f = this.filtered();
    const idx = f.findIndex((r) => r.spec === spec);
    if (idx >= 0) {
      this.cursor = idx;
      this.clampScroll();
    }
  }

  dismiss(): void {
    if (!this.done) {
      this.done = true;
      this.resolve(null);
    }
  }

  private choose(row: ModelRow): void {
    if (this.done) return;
    this.done = true;
    this.cb(row.spec);
    this.resolve(row.spec);
  }

  private clampScroll(): void {
    const f = this.filtered();
    const view = Math.max(1, this.rect.h - 5); // title + query + header + footer + borders
    if (this.cursor < this.scroll) this.scroll = this.cursor;
    if (this.cursor >= this.scroll + view) this.scroll = this.cursor - view + 1;
    if (this.scroll > Math.max(0, f.length - view)) this.scroll = Math.max(0, f.length - view);
    if (this.cursor >= f.length) this.cursor = Math.max(0, f.length - 1);
  }

  onKey(e: KeyEvent): boolean | 'bubble' {
    const mods = e.mods ?? [];
    if (mods.includes('ctrl') && e.key === 'c') {
      this.dismiss();
      return true;
    }
    if (e.key === 'esc') {
      this.dismiss();
      return true;
    }
    if (e.key === 'f2') {
      this.cycleRecent();
      return true;
    }
    if (e.key === 'enter') {
      const sel = this.selected();
      if (sel) this.choose(sel);
      return true;
    }
    if (e.key === 'up' || (mods.includes('ctrl') && e.key === 'p')) {
      this.cursor = Math.max(0, this.cursor - 1);
      this.clampScroll();
      return true;
    }
    if (e.key === 'down' || (mods.includes('ctrl') && e.key === 'n')) {
      this.cursor = Math.min(Math.max(0, this.filtered().length - 1), this.cursor + 1);
      this.clampScroll();
      return true;
    }
    if (e.key === 'pageup') {
      this.cursor = Math.max(0, this.cursor - 10);
      this.clampScroll();
      return true;
    }
    if (e.key === 'pagedown') {
      this.cursor = Math.min(Math.max(0, this.filtered().length - 1), this.cursor + 10);
      this.clampScroll();
      return true;
    }
    if (e.key === 'backspace') {
      this.query = this.query.slice(0, -1);
      this.cursor = 0;
      this.scroll = 0;
      return true;
    }
    if (e.key === 'char' && e.char && !mods.includes('ctrl') && !mods.includes('alt')) {
      this.query += e.char;
      this.cursor = 0;
      this.scroll = 0;
      return true;
    }
    return 'bubble';
  }

  render(ctx: { buf: CellBuffer; theme: Theme; focused: boolean; now: number }): void {
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (w < 10 || h < 4) return;
    const border = theme.colors.border ?? 'ansi8';
    const sel = theme.colors.sel ?? 'ansi7';
    const muted = theme.colors.muted ?? 'ansi8';
    const accent = theme.colors.accent ?? 'ansi4';

    buf.fill(x, y, w, h, ' ', { bg: theme.colors.bg });
    // box
    for (let i = 0; i < w; i++) {
      buf.set(x + i, y, '─', { fg: border });
      buf.set(x + i, y + h - 1, '─', { fg: border });
    }
    for (let j = 0; j < h; j++) {
      buf.set(x, y + j, j === 0 ? '┌' : j === h - 1 ? '└' : '│', { fg: border });
      buf.set(x + w - 1, y + j, j === 0 ? '┐' : j === h - 1 ? '┘' : '│', { fg: border });
    }

    buf.text(x + 2, y, ' Select model ', { fg: accent, bold: true });
    buf.text(x + 2, y + 1, `search: ${this.query}▏`, { fg: theme.colors.fg ?? 'ansi7' });

    const rows = this.filtered();
    const view = Math.max(1, h - 5);
    // header row: Argo models show their plan; other providers show context, price and capabilities
    const argoOnly = rows.slice(this.scroll, this.scroll + view).every((r) => r.model.provider === 'argo');
    buf.text(x + 2, y + 2, argoOnly ? '  ' + pad('Model', Math.max(10, w - 18)) + 'Plan' : pad('MODEL', 28) + pad('CTX', 7) + pad('IN/OUT', 12) + 'CAPS', {
      fg: muted,
      dim: true,
    });

    for (let i = 0; i < view; i++) {
      const row = rows[this.scroll + i];
      const ly = y + 3 + i;
      if (!row) continue;
      const isSel = this.scroll + i === this.cursor;
      const style: Style = isSel ? { bg: sel, fg: theme.colors.fg, bold: true } : { fg: theme.colors.fg };
      if (row.model.provider === 'argo') {
        const tag = ARGO_PAID.has(row.model.id) ? 'paid plans' : 'free';
        const name = prettyModel(row.spec).replace(/ \(free\)$/, '');
        const line = (row.recent ? '● ' : '  ') + pad(name, Math.max(10, w - 18)) + tag;
        buf.text(x + 2, ly, line.slice(0, w - 4), isSel ? style : { fg: theme.colors.fg });
        if (!isSel) buf.text(x + 2 + line.length - tag.length, ly, tag, { fg: tag === 'free' ? (theme.colors.success ?? muted) : muted });
        continue;
      }
      const label =
        (row.recent ? '● ' : '  ') +
        pad(row.model.id, 26) +
        pad(fmtContext(row.model.context), 7) +
        pad(`${fmtCost(row.model.inputCost)}/${fmtCost(row.model.outputCost)}`, 12) +
        capGlyphs(row.model);
      buf.text(x + 2, ly, label.slice(0, w - 4), style);
    }
    if (rows.length === 0) {
      buf.text(x + 2, y + 3, 'no matching models', { fg: muted, dim: true });
    }
    // footer hint
    buf.text(x + 2, y + h - 2, '↑/↓ move · enter select · esc cancel · F2 recent', {
      fg: muted,
      dim: true,
    });
    this.clampScroll();
  }
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}
