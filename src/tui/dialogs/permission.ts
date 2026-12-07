/**
 * PermissionDialog — §3 permission prompt for the TUI.
 *
 * Shows the pending action, the proposed rule pattern, and detail lines
 * (diff / command). The user can reply:
 *   - `once`   — allow this single request
 *   - `always` — persist a rule via the caller (typically engine.recordAlways)
 *   - `reject` — deny, optionally with free-text feedback
 *
 * Keys:
 *   up/down (or j/k)  move selection
 *   enter             confirm selected option
 *   y / 1             allow once
 *   a / 2             always allow
 *   n / 3 / esc       reject
 *   e                 edit rejection feedback
 *   d                 toggle detail pane
 *
 * Structurally compatible with the wave-2 `Dialog` interface
 * (Component + dismiss() + result), without importing sibling modules
 * that may still be landing in parallel.
 */
import type { PermissionRequest, PermissionReply } from '../../permissions/engine';

// ---- Minimal local shapes matching the shared contract ----

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface CellBufferLike {
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  set(x: number, y: number, ch: string, style?: Style): void;
}

export interface RenderCtx {
  buf: CellBufferLike;
  theme: Theme;
  focused: boolean;
  now: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KeyEvent {
  key: string;
  char?: string;
  mods: string[];
  raw?: string;
}

export type PermissionOption = 'once' | 'always' | 'reject';

const OPTION_LABELS: Record<PermissionOption, string> = {
  once: 'Allow once',
  always: 'Always allow (save rule)',
  reject: 'Reject (with feedback)',
};

/** Human label for a permission action. */
function actionLabel(action: string): string {
  switch (action) {
    case 'shell':
      return 'Run shell command';
    case 'edit':
    case 'multiedit':
    case 'patch':
      return 'Edit file';
    case 'write':
      return 'Write file';
    case 'read':
      return 'Read file';
    case 'webfetch':
      return 'Fetch URL';
    case 'mcp':
      return 'MCP tool call';
    case 'subagent':
      return 'Launch subagent';
    case 'skill':
      return 'Run skill';
    default:
      return action;
  }
}

/** Flatten the request's detail record into display lines. */
function detailLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string') {
      for (const l of v.split('\n')) lines.push(`${k}: ${l}`);
    } else {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    }
  }
  return lines;
}

export class PermissionDialog {
  rect: Rect = { x: 0, y: 0, w: 60, h: 16 };
  visible = true;

  /** Resolves with the chosen reply, or null if dismissed without a reply. */
  result: Promise<PermissionReply | null>;

  private options: PermissionOption[] = ['once', 'always', 'reject'];
  private selected = 0;
  private showDetail = false;
  private feedbackMode = false;
  private feedback = '';
  private replied = false;
  private resolveResult!: (r: PermissionReply | null) => void;
  private detail: string[];

  constructor(
    private req: PermissionRequest,
    private onReply: (r: PermissionReply, feedback?: string) => void,
  ) {
    this.result = new Promise((res) => {
      this.resolveResult = res;
    });
    this.detail = detailLines(req.detail);
  }

  // ---- Dialog surface ----

  dismiss(): void {
    if (!this.replied) this.reply('reject');
  }

  /** Currently highlighted option (exposed for tests/host wiring). */
  get selection(): PermissionOption {
    return this.options[this.selected]!;
  }

  get feedbackText(): string {
    return this.feedback;
  }

  // ---- Reply plumbing ----

  private reply(r: PermissionReply): void {
    if (this.replied) return;
    this.replied = true;
    this.visible = false;
    const feedback = r === 'reject' && this.feedback.trim() ? this.feedback.trim() : undefined;
    this.resolveResult(r);
    try {
      this.onReply(r, feedback);
    } catch {
      /* host callback errors must not break the dialog */
    }
  }

  // ---- Key handling ----

  /** Returns true if the key was consumed. */
  onKey(e: KeyEvent): boolean {
    if (this.feedbackMode) return this.onFeedbackKey(e);

    const mods = e.mods ?? [];
    const plain = mods.length === 0;
    const k = e.key;

    if (plain && (k === 'up' || (k === 'char' && e.char === 'k'))) {
      this.selected = (this.selected + this.options.length - 1) % this.options.length;
      return true;
    }
    if (plain && (k === 'down' || (k === 'char' && e.char === 'j'))) {
      this.selected = (this.selected + 1) % this.options.length;
      return true;
    }
    if (plain && k === 'enter') {
      if (this.selection === 'reject') {
        // Enter on reject opens feedback editing; a second enter submits.
        this.feedbackMode = true;
      } else {
        this.reply(this.selection);
      }
      return true;
    }
    if (plain && (k === 'char' && (e.char === 'y' || e.char === '1'))) {
      this.reply('once');
      return true;
    }
    if (plain && (k === 'char' && (e.char === 'a' || e.char === '2'))) {
      this.reply('always');
      return true;
    }
    if (plain && (k === 'char' && (e.char === 'n' || e.char === '3'))) {
      this.feedbackMode = true;
      return true;
    }
    if (plain && (k === 'char' && e.char === 'e')) {
      this.feedbackMode = true;
      return true;
    }
    if (plain && (k === 'char' && e.char === 'd')) {
      this.showDetail = !this.showDetail;
      return true;
    }
    if (plain && k === 'esc') {
      this.reply('reject');
      return true;
    }
    return false;
  }

  private onFeedbackKey(e: KeyEvent): boolean {
    const mods = e.mods ?? [];
    const k = e.key;
    if (mods.length === 0 && k === 'enter') {
      this.feedbackMode = false;
      this.reply('reject');
      return true;
    }
    if (mods.length === 0 && k === 'esc') {
      this.feedbackMode = false;
      return true;
    }
    if (mods.length === 0 && k === 'backspace') {
      this.feedback = this.feedback.slice(0, -1);
      return true;
    }
    if (mods.length === 0 && k === 'char' && e.char) {
      this.feedback += e.char;
      return true;
    }
    return false;
  }

  // ---- Rendering ----

  render(ctx: RenderCtx): void {
    if (!this.visible) return;
    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    const border = theme.colors.border ?? theme.colors.fg ?? '#888888';
    const fg = theme.colors.fg ?? '#cccccc';
    const accent = theme.colors.accent ?? fg;
    const perm = theme.colors.perm ?? accent;
    const dimStyle: Style = { fg: theme.colors.muted ?? fg, dim: true };

    buf.fill(x, y, w, h, ' ', { bg: theme.colors.bg, fg });
    // frame
    for (let i = 0; i < w; i++) {
      buf.set(x + i, y, '─', { fg: border });
      buf.set(x + i, y + h - 1, '─', { fg: border });
    }
    for (let j = 1; j < h - 1; j++) {
      buf.set(x, y + j, '│', { fg: border });
      buf.set(x + w - 1, y + j, '│', { fg: border });
    }
    buf.set(x, y, '┌', { fg: border });
    buf.set(x + w - 1, y, '┐', { fg: border });
    buf.set(x, y + h - 1, '└', { fg: border });
    buf.set(x + w - 1, y + h - 1, '┘', { fg: border });

    let row = y + 1;
    buf.text(x + 2, row, 'Permission required', { fg: perm, bold: true });
    row += 1;
    buf.text(x + 2, row, actionLabel(this.req.action), { fg });
    row += 1;
    buf.text(x + 2, row, `pattern: ${this.req.pattern}`, dimStyle);
    row += 1;

    if (this.showDetail && this.detail.length > 0) {
      const maxDetail = Math.max(1, Math.min(this.detail.length, h - (row - y) - 6));
      for (let i = 0; i < maxDetail; i++) {
        buf.text(x + 2, row, truncate(this.detail[i]!, w - 4), dimStyle);
        row += 1;
      }
      buf.text(x + 2, row, '(d: hide detail)', dimStyle);
    } else if (this.detail.length > 0) {
      buf.text(x + 2, row, `(d: show detail — ${this.detail.length} line${this.detail.length === 1 ? '' : 's'})`, dimStyle);
    }
    row += 1;

    for (let i = 0; i < this.options.length; i++) {
      const opt = this.options[i]!;
      const cursor = i === this.selected ? '❯' : ' ';
      const style: Style = i === this.selected ? { fg: accent, bold: true } : { fg };
      buf.text(x + 2, row, `${cursor} [${i + 1}] ${OPTION_LABELS[opt]}`, style);
      row += 1;
    }

    if (this.feedbackMode) {
      buf.text(x + 2, row, `feedback: ${this.feedback}▏`, { fg: accent });
      row += 1;
      buf.text(x + 2, row, 'enter: reject with feedback · esc: cancel', dimStyle);
    } else {
      buf.text(x + 2, row, '↑/↓ select · enter confirm · y/a/n · esc reject', dimStyle);
    }
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, Math.max(0, n - 1)) + '…';
}
