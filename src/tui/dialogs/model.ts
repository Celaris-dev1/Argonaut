/**
 * model-picker dialog — searchable model list from the registry with
 * context / cost / capabilities columns, plus a recent list cycled by F2.
 *
 * Self-contained: declares the minimal Component/Dialog surface from the
 * wave-2 contract so it can be tested in isolation with a fake buffer.
 */
import type { ModelInfo } from '../../core/types.ts';
import { prettyModel } from '../components/statusbar.ts';
import {
  ARGO_DESCRIPTORS,
  ARGO_FREE_SUBSTITUTE,
  argoTierTag,
  isArgoPaid,
  isPaidPlan,
  modelSection,
  sortModelsForPicker,
} from '../../providers/models.ts';

export { isArgoPaid };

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
  /** True for the model currently in use (marked \u2713). */
  current: boolean;
  section: string;
}

export interface ModelPickerOptions {
  /** Spec of the model currently in use. */
  current?: string;
  /** Signed-in Argo plan name (e.g. 'scout', 'navigator'); undefined = unknown. */
  plan?: string;
}

export class ModelPickerDialog extends BaseComponent {
  private query = '';
  private cursor = 0;
  private scroll = 0;
  private recentIdx = -1;
  private _result: Promise<string | null>;
  private resolve!: (v: string | null) => void;
  private done = false;
  /** Paid model awaiting free-plan confirmation, if any. */
  private confirmRow: ModelRow | null = null;

  constructor(
    private models: ModelInfo[],
    private recent: string[],
    private cb: (spec: string) => void,
    private opts: ModelPickerOptions = {},
  ) {
    super();
    this._result = new Promise<string | null>((res) => (this.resolve = res));
  }

  get result(): Promise<string | null> {
    return this._result;
  }

  /**
   * All rows in picker order: recommended Argo models first, then Argo free,
   * Argo paid, then other providers. Recent/current are flags, not positions,
   * so the list never reshuffles under the user.
   */
  rows(): ModelRow[] {
    const recent = new Set(this.recent);
    const current = this.opts.current ?? this.recent[0];
    return sortModelsForPicker(this.models).map((m) => {
      const spec = modelSpec(m);
      return {
        model: m,
        spec,
        recent: recent.has(spec),
        current: spec === current,
        section: modelSection(m),
      };
    });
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

  /** Free plan picking a paid Argo model: confirm the substitute instead of silently swapping. */
  private needsConfirm(row: ModelRow): boolean {
    return (
      row.model.provider === 'argo' &&
      isArgoPaid(row.model.id) &&
      this.opts.plan !== undefined &&
      !isPaidPlan(this.opts.plan)
    );
  }

  private choose(row: ModelRow): void {
    if (this.done) return;
    if (this.confirmRow !== row && this.needsConfirm(row)) {
      this.confirmRow = row;
      return;
    }
    this.confirmRow = null;
    this.done = true;
    // On a free plan the gateway serves the substitute; select it honestly
    // rather than labelling the session with a model that is not running.
    const spec = this.needsConfirm(row) ? (ARGO_FREE_SUBSTITUTE[row.model.id] ?? row.spec) : row.spec;
    this.cb(spec);
    this.resolve(spec);
  }

  /** Display lines: section headers interleaved with rows (unfiltered view). */
  lines(): Array<{ header: string } | { row: ModelRow; index: number }> {
    const rows = this.filtered();
    if (this.query) return rows.map((row, index) => ({ row, index }));
    const out: Array<{ header: string } | { row: ModelRow; index: number }> = [];
    let section = '';
    rows.forEach((row, index) => {
      if (row.section !== section) {
        section = row.section;
        out.push({ header: section });
      }
      out.push({ row, index });
    });
    return out;
  }

  private clampScroll(): void {
    const f = this.filtered();
    if (this.cursor >= f.length) this.cursor = Math.max(0, f.length - 1);
    const lines = this.lines();
    const view = Math.max(1, this.rect.h - 5); // title + query + header + footer + borders
    const cursorLine = lines.findIndex((l) => 'row' in l && l.index === this.cursor);
    if (cursorLine >= 0) {
      if (cursorLine < this.scroll) this.scroll = cursorLine;
      if (cursorLine >= this.scroll + view) this.scroll = cursorLine - view + 1;
    }
    if (this.scroll > Math.max(0, lines.length - view)) this.scroll = Math.max(0, lines.length - view);
    if (this.scroll < 0) this.scroll = 0;
  }

  onKey(e: KeyEvent): boolean | 'bubble' {
    const mods = e.mods ?? [];
    if (mods.includes('ctrl') && e.key === 'c') {
      this.dismiss();
      return true;
    }
    if (this.confirmRow) {
      if (e.key === 'enter') {
        const row = this.confirmRow;
        // No known substitute: hard-block rather than fake the paid label.
        if (ARGO_FREE_SUBSTITUTE[row.model.id]) this.choose(row);
        return true;
      }
      if (e.key === 'esc') {
        this.confirmRow = null;
        return true;
      }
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
    buf.text(x + 2, y + 2, '  ' + pad('Model', Math.max(10, w - 26)) + 'Plan', {
      fg: muted,
      dim: true,
    });

    const lines = this.lines();
    for (let i = 0; i < view; i++) {
      const entry = lines[this.scroll + i];
      const ly = y + 3 + i;
      if (!entry) continue;
      if ('header' in entry) {
        buf.text(x + 2, ly, entry.header, { fg: accent, bold: true, dim: true });
        continue;
      }
      const row = entry.row;
      const isSel = entry.index === this.cursor;
      const style: Style = isSel ? { bg: sel, fg: theme.colors.fg, bold: true } : { fg: theme.colors.fg };
      const marker = row.current ? '\u2713 ' : '  ';
      if (row.model.provider === 'argo') {
        const tag = argoTierTag(row.model.id);
        const name = prettyModel(row.spec).replace(/ \(free\)$/, '');
        const desc = ARGO_DESCRIPTORS[row.model.id];
        const label = desc ? `${name} \u2014 ${desc}` : name;
        const line = marker + pad(label, Math.max(10, w - 26)) + tag;
        buf.text(x + 2, ly, line.slice(0, w - 4), style);
        if (!isSel) buf.text(x + 2 + Math.min(line.length, w - 4) - tag.length, ly, tag, { fg: tag === 'free' ? (theme.colors.success ?? muted) : muted });
        continue;
      }
      const label =
        marker +
        pad(`${row.model.provider}/${row.model.id}`, 30) +
        pad(fmtContext(row.model.context), 7) +
        pad(`${fmtCost(row.model.inputCost)}/${fmtCost(row.model.outputCost)}`, 12) +
        capGlyphs(row.model);
      buf.text(x + 2, ly, label.slice(0, w - 4), style);
    }
    if (rows.length === 0) {
      buf.text(x + 2, y + 3, 'no matching models', { fg: muted, dim: true });
    }
    // footer: free-plan confirmation replaces the hint while it is up
    if (this.confirmRow) {
      const row = this.confirmRow;
      const sub = ARGO_FREE_SUBSTITUTE[row.model.id];
      const name = prettyModel(row.spec).replace(/ \(free\)$/, '');
      const warn = { fg: theme.colors.warn ?? accent, bold: true };
      buf.text(x + 2, y + h - 3, `${name} needs Navigator/Desktop.`.slice(0, w - 4), warn);
      const msg = sub
        ? `Enter: use ${prettyModel(sub)} instead \u00b7 esc cancel \u00b7 argoai.top/plans`
        : `esc back \u00b7 upgrade: argoai.top/plans`;
      buf.text(x + 2, y + h - 2, msg.slice(0, w - 4), warn);
    } else {
      buf.text(x + 2, y + h - 2, '\u2191/\u2193 move \u00b7 enter select \u00b7 esc cancel \u00b7 F2 recent \u00b7 \u2713 current', {
        fg: muted,
        dim: true,
      });
    }
    this.clampScroll();
  }
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}
