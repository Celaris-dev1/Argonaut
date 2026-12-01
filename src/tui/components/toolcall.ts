/**
 * toolcall — collapsible tool-call view (§6).
 *
 * One `ToolCallView` renders a single tool invocation:
 *
 *   ▸ edit  ✓ done 12ms
 *     src/foo.ts
 *     - old line
 *     + new line
 *
 * The header always carries the tool name, a status glyph *paired with a text
 * label* (a11y: never colour-only) and, once finished, the duration. The body
 * shows a compact input preview and, for file-mutating tools (`edit`, `write`,
 * `patch`, `multiedit`), an inline diff. When a tool result was spilled to a
 * file the view shows a notice with the path instead of the (huge) body.
 *
 * Structural typing note: the interfaces below mirror the wave-2 contract
 * (ui-core Component/RenderCtx, term-buffer Style, theme Theme, core types
 * ToolOutput) so this module compiles and tests in isolation while remaining
 * drop-in compatible with the real shared types.
 */

import { computeDiff, type DiffLine } from '../diff.ts';

/* ------------------------------------------------------------------ */
/* Structural types (contract-compatible)                              */
/* ------------------------------------------------------------------ */

export type KeyMod = 'ctrl' | 'alt' | 'shift';

export interface KeyEvent {
  key: string;
  char?: string;
  mods: KeyMod[];
}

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

/** Minimal surface of CellBuffer used by this component. */
export interface ToolBuffer {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
}

export interface RenderCtx {
  buf: ToolBuffer;
  theme: Theme;
  focused: boolean;
  now: number;
}

export interface MouseEvent {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number;
  y: number;
  button: number;
}

/** Structural slice of `ToolOutput` (core/types). */
export interface ToolOutputLike {
  text: string;
  spilledToFile?: string;
  truncated?: boolean;
}

export type ToolStatus = 'pending' | 'running' | 'success' | 'error';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const ELLIPSIS = '\u2026'; // …
const GLYPH_COLLAPSED = '\u25B8'; // ▸
const GLYPH_EXPANDED = '\u25BE'; // ▾

/** Status glyph + label. The label is what carries meaning (a11y). */
const STATUS: Record<ToolStatus, { glyph: string; label: string; colorKey: string }> = {
  pending: { glyph: '\u25CB', label: 'queued', colorKey: 'muted' }, // ○
  running: { glyph: '\u25D0', label: 'running', colorKey: 'accent' }, // ◐
  success: { glyph: '\u2713', label: 'done', colorKey: 'success' }, // ✓
  error: { glyph: '\u2717', label: 'failed', colorKey: 'error' }, // ✗
};

/** Tools whose result body is rendered as an inline diff. */
const DIFF_TOOLS = new Set(['edit', 'write', 'patch', 'multiedit']);

/** Max characters of a single input value shown in the preview. */
const PREVIEW_VALUE_MAX = 60;
/** Max input preview lines before truncating. */
const PREVIEW_MAX_LINES = 4;
/** Max result body lines shown when expanded (before truncation notice). */
const BODY_MAX_LINES = 40;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Display width of a string, counting wide (CJK/emoji) chars as 2 cells. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f)) continue; // ZWJ / combining
    w += isWide(cp) ? 2 : 1;
  }
  return w;
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Truncate to `width` display cells, appending an ellipsis when cut. */
export function truncate(s: string, width: number): string {
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return out + ELLIPSIS;
}

/** Format a duration in ms as a compact human string. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s.toString().padStart(2, '0')}s`;
}

/** One-line, whitespace-collapsed preview of an arbitrary input value. */
export function previewValue(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') {
    const flat = v.replace(/\s+/g, ' ').trim();
    return flat.length > PREVIEW_VALUE_MAX ? flat.slice(0, PREVIEW_VALUE_MAX - 1) + ELLIPSIS : flat;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.length} item${v.length === 1 ? '' : 's'}]`;
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>);
    return `{${keys.slice(0, 4).join(', ')}${keys.length > 4 ? ', ' + ELLIPSIS : ''}}`;
  }
  return String(v);
}

/**
 * Build the input preview lines for a tool call. File-mutating tools lead with
 * their path; everything else lists `key: value` pairs (bounded).
 */
export function inputPreview(name: string, input: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const path = typeof input['path'] === 'string' ? (input['path'] as string) : undefined;
  if (path) lines.push(path);

  const skip = new Set<string>(path ? ['path'] : []);
  // For diff tools the raw old/new/content bodies are shown as a diff instead.
  if (DIFF_TOOLS.has(name)) {
    for (const k of ['old', 'new', 'content', 'patch', 'edits']) skip.add(k);
  }

  for (const [k, v] of Object.entries(input)) {
    if (skip.has(k)) continue;
    if (lines.length >= PREVIEW_MAX_LINES) {
      lines.push(ELLIPSIS);
      break;
    }
    lines.push(`${k}: ${previewValue(v)}`);
  }
  return lines;
}

/**
 * Extract the (oldText, newText) pair a tool's input implies, for inline diff
 * rendering. Returns null when the tool/input has no diffable shape.
 */
export function diffPair(
  name: string,
  input: Record<string, unknown>,
): { oldText: string; newText: string } | null {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  if (name === 'edit') {
    if (typeof input['old'] !== 'string' || typeof input['new'] !== 'string') return null;
    return { oldText: str(input['old']), newText: str(input['new']) };
  }
  if (name === 'write') {
    if (typeof input['content'] !== 'string') return null;
    // A write has no "before" in its input; show the whole content as added.
    return { oldText: '', newText: str(input['content']) };
  }
  if (name === 'multiedit') {
    const edits = input['edits'];
    if (!Array.isArray(edits)) return null;
    const olds: string[] = [];
    const news: string[] = [];
    for (const e of edits) {
      if (e && typeof e === 'object') {
        const rec = e as Record<string, unknown>;
        if (typeof rec['old'] === 'string') olds.push(rec['old']);
        if (typeof rec['new'] === 'string') news.push(rec['new']);
      }
    }
    if (olds.length === 0 && news.length === 0) return null;
    return { oldText: olds.join('\n'), newText: news.join('\n') };
  }
  if (name === 'patch') {
    const patch = str(input['patch']);
    if (!patch) return null;
    // Parse the "*** Begin Patch" envelope into removed/added lines.
    const olds: string[] = [];
    const news: string[] = [];
    for (const raw of patch.split('\n')) {
      if (raw.startsWith('-')) olds.push(raw.slice(1));
      else if (raw.startsWith('+')) news.push(raw.slice(1));
    }
    if (olds.length === 0 && news.length === 0) return null;
    return { oldText: olds.join('\n'), newText: news.join('\n') };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export class ToolCallView {
  rect: Rect = { x: 0, y: 0, w: 80, h: 0 };
  visible = true;
  collapsed = true;

  readonly callId: string;
  readonly name: string;

  private input: Record<string, unknown>;
  private status: ToolStatus = 'pending';
  private output: ToolOutputLike | null = null;
  private isError = false;
  private durationMs: number | null = null;
  private startedAt: number | null = null;
  private dirty = true;
  /** Rows produced by the last render (for hit-testing / layout). */
  private lastHeight = 0;

  constructor(opts: {
    callId: string;
    name: string;
    input?: Record<string, unknown>;
    collapsed?: boolean;
  }) {
    this.callId = opts.callId;
    this.name = opts.name;
    this.input = opts.input ?? {};
    if (opts.collapsed !== undefined) this.collapsed = opts.collapsed;
  }

  /* ---------------- state ---------------- */

  /** Mark the call as started (running). */
  start(now?: number): void {
    this.status = 'running';
    this.startedAt = now ?? Date.now();
    this.invalidate();
  }

  /** Record a successful result. */
  finish(output: ToolOutputLike, durationMs?: number): void {
    this.status = 'success';
    this.output = output;
    this.isError = false;
    this.durationMs = durationMs ?? this.elapsed();
    this.invalidate();
  }

  /** Record a failed result. */
  fail(output: ToolOutputLike | string, durationMs?: number): void {
    this.status = 'error';
    this.output = typeof output === 'string' ? { text: output } : output;
    this.isError = true;
    this.durationMs = durationMs ?? this.elapsed();
    this.invalidate();
  }

  /** Apply a `tool.end` bus payload in one shot. */
  applyEnd(output: ToolOutputLike, isError: boolean, durationMs: number): void {
    if (isError) this.fail(output, durationMs);
    else this.finish(output, durationMs);
  }

  setInput(input: Record<string, unknown>): void {
    this.input = input;
    this.invalidate();
  }

  getStatus(): ToolStatus {
    return this.status;
  }

  getOutput(): ToolOutputLike | null {
    return this.output;
  }

  getDurationMs(): number | null {
    return this.durationMs;
  }

  isErrorResult(): boolean {
    return this.isError;
  }

  toggle(): void {
    this.collapsed = !this.collapsed;
    this.invalidate();
  }

  expand(): void {
    if (this.collapsed) this.toggle();
  }

  collapse(): void {
    if (!this.collapsed) this.toggle();
  }

  invalidate(): void {
    this.dirty = true;
  }

  needsRender(): boolean {
    return this.dirty;
  }

  /** Height (in rows) the view wants at the given width. */
  height(width: number): number {
    return this.buildLines(width).length;
  }

  private elapsed(): number {
    if (this.startedAt === null) return 0;
    return Date.now() - this.startedAt;
  }

  /* ---------------- interaction ---------------- */

  onKey(e: KeyEvent): boolean {
    const hasCtrl = e.mods.includes('ctrl');
    if (hasCtrl) return false;
    if (e.key === 'enter' || e.key === 'space') {
      this.toggle();
      return true;
    }
    if (e.key === 'right') {
      this.expand();
      return true;
    }
    if (e.key === 'left') {
      this.collapse();
      return true;
    }
    return false;
  }

  onMouse(e: MouseEvent): boolean {
    if (e.kind !== 'down') return false;
    // Only the header row toggles.
    if (e.y === this.rect.y && e.x >= this.rect.x && e.x < this.rect.x + this.rect.w) {
      this.toggle();
      return true;
    }
    return false;
  }

  /* ---------------- rendering ---------------- */

  /** Build the styled line list for the current width. */
  buildLines(width: number): Array<{ text: string; style: Style }> {
    const w = Math.max(1, width);
    const lines: Array<{ text: string; style: Style }> = [];

    // Header: glyph + name + status label + duration.
    const st = STATUS[this.status];
    const arrow = this.collapsed ? GLYPH_COLLAPSED : GLYPH_EXPANDED;
    let header = `${arrow} ${this.name}  ${st.glyph} ${st.label}`;
    if (this.durationMs !== null && this.status !== 'running' && this.status !== 'pending') {
      header += ` ${formatDuration(this.durationMs)}`;
    }
    lines.push({ text: truncate(header, w), style: { bold: true } });

    if (this.collapsed) return lines;

    // Input preview.
    const preview = inputPreview(this.name, this.input);
    for (const p of preview) {
      lines.push({ text: truncate('  ' + p, w), style: { dim: true } });
    }

    // Inline diff for file-mutating tools.
    const pair = DIFF_TOOLS.has(this.name) ? diffPair(this.name, this.input) : null;
    if (pair) {
      const diff = computeDiff(pair.oldText, pair.newText, { split: false, width: w });
      for (const dl of diff) {
        lines.push(this.diffLine(dl, w));
      }
    }

    // Result body (or spill notice).
    if (this.output) {
      if (this.output.spilledToFile) {
        lines.push({
          text: truncate(`  \u2192 output spilled to ${this.output.spilledToFile}`, w),
          style: { italic: true },
        });
      } else if (this.output.text) {
        const bodyLines = this.output.text.split('\n');
        const shown = bodyLines.slice(0, BODY_MAX_LINES);
        for (const bl of shown) {
          lines.push({ text: truncate('  ' + bl, w), style: {} });
        }
        if (bodyLines.length > BODY_MAX_LINES) {
          lines.push({
            text: truncate(`  ${ELLIPSIS} ${bodyLines.length - BODY_MAX_LINES} more lines`, w),
            style: { dim: true },
          });
        }
      }
    }

    return lines;
  }

  private diffLine(dl: DiffLine, width: number): { text: string; style: Style } {
    if (dl.kind === 'hunk') {
      return { text: truncate('  ' + dl.text, width), style: { dim: true } };
    }
    const prefix = dl.kind === 'add' ? '+' : dl.kind === 'del' ? '-' : ' ';
    return { text: truncate('  ' + prefix + dl.text, width), style: {} };
  }

  render(ctx: RenderCtx): void {
    if (!this.visible) return;
    this.dirty = false;
    const { buf, theme } = ctx;
    const { x, y, w } = this.rect;
    if (w <= 0) return;

    const lines = this.buildLines(w);
    this.lastHeight = lines.length;

    const c = theme.colors;
    const st = STATUS[this.status];
    const statusColor = c[st.colorKey] ?? c['fg'] ?? 'ansi7';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      let style: Style = { ...line.style };
      if (i === 0) {
        // Header: status colour on the glyph+label, name in tool colour.
        style = { ...style, fg: c['tool'] ?? c['fg'] };
      } else if (line.text.startsWith('  +')) {
        style = { ...style, fg: c['diffAdd'] ?? c['success'] };
      } else if (line.text.startsWith('  -')) {
        style = { ...style, fg: c['diffDel'] ?? c['error'] };
      } else if (line.text.startsWith('  @@')) {
        style = { ...style, fg: c['muted'] };
      }
      buf.text(x, y + i, line.text, style);
    }

    // Overlay the status glyph/label colour on the header row.
    if (lines.length > 0) {
      const header = lines[0]!.text;
      const idx = header.indexOf(st.glyph);
      if (idx >= 0) {
        buf.text(x + idx, y, `${st.glyph} ${st.label}`, { fg: statusColor, bold: true });
      }
    }
  }

  /** Rows the last render produced. */
  renderedHeight(): number {
    return this.lastHeight;
  }
}

export default ToolCallView;
