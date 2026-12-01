// dlg-rewind — checkpoint picker + restore-mode chooser.
//
// Two-step flow, matching §4 of the contract:
//   1. pick a checkpoint (a user message) from the conversation,
//   2. pick what to restore: code+conversation / conversation / code /
//      summarize-from / summarize-to.
//
// The dialog is a pure component: it renders into a CellBuffer, consumes key
// events, and reports its choice through the constructor callback. It never
// touches the filesystem or the client — the caller wires `client.rewind`
// and, for the restored prompt, the input editor.
//
// The restored prompt is exposed as `restoredPrompt()` so the app can push the
// original user text back into the editor after the dialog closes.

import type { Component, Dialog, RenderCtx } from '../ui/component.ts';
import type { KeyEvent } from '../term/keys.ts';
import type { Message } from '../../core/types.ts';

export type RewindMode =
  | 'both'
  | 'conversation'
  | 'code'
  | 'summarize-from'
  | 'summarize-to';

export interface RewindChoice {
  messageId: string;
  mode: RewindMode;
}

export interface RewindDialogOptions {
  /** Optional initial checkpoint index (defaults to the last checkpoint). */
  initialIndex?: number;
  /** Optional initial mode index (defaults to 0 = code+conversation). */
  initialMode?: number;
  /** Optional width override for tests / narrow terminals. */
  width?: number;
}

interface Checkpoint {
  message: Message;
  /** First line of the user text, trimmed for display. */
  label: string;
  /** Full original prompt text, restored to the editor on confirm. */
  prompt: string;
}

interface ModeEntry {
  mode: RewindMode;
  label: string;
  hint: string;
}

const MODES: readonly ModeEntry[] = [
  { mode: 'both', label: 'Code + conversation', hint: 'restore files and truncate history' },
  { mode: 'conversation', label: 'Conversation only', hint: 'truncate history, keep files' },
  { mode: 'code', label: 'Code only', hint: 'restore files, keep history' },
  { mode: 'summarize-from', label: 'Summarize from here', hint: 'compact everything after this point' },
  { mode: 'summarize-to', label: 'Summarize up to here', hint: 'compact everything before this point' },
];

const MODE_ORDER: readonly RewindMode[] = MODES.map((m) => m.mode);

function textOf(m: Message): string {
  const out: string[] = [];
  for (const p of m.parts) {
    if (p.type === 'text' && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('\n').trim();
}

function firstLine(s: string, max: number): string {
  const line = s.split('\n').find((l) => l.trim().length > 0) ?? '';
  const trimmed = line.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, Math.max(0, max - 1)) + '…';
}

/** A checkpoint is any user message that carries text. */
export function collectCheckpoints(messages: Message[]): Checkpoint[] {
  const out: Checkpoint[] = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const prompt = textOf(m);
    if (prompt.length === 0) continue;
    out.push({ message: m, label: firstLine(prompt, 60), prompt });
  }
  return out;
}

export class RewindDialog implements Dialog {
  rect = { x: 0, y: 0, w: 0, h: 0 };
  visible = true;
  result?: Promise<unknown>;

  private readonly checkpoints: Checkpoint[];
  private readonly cb: (messageId: string, mode: RewindMode) => void;
  private readonly width: number;

  private step: 'checkpoint' | 'mode' = 'checkpoint';
  private cpIndex = 0;
  private modeIndex = 0;
  private scroll = 0;
  private done = false;
  private dismissed = false;
  private resolveResult?: (v: RewindChoice | null) => void;

  constructor(
    messages: Message[],
    cb: (messageId: string, mode: RewindMode) => void,
    opts: RewindDialogOptions = {},
  ) {
    this.checkpoints = collectCheckpoints(messages);
    this.cb = cb;
    this.width = Math.max(24, opts.width ?? 64);
    if (this.checkpoints.length > 0) {
      const last = this.checkpoints.length - 1;
      this.cpIndex = clamp(opts.initialIndex ?? last, 0, last);
    }
    this.modeIndex = clamp(opts.initialMode ?? 0, 0, MODES.length - 1);
    this.result = new Promise<RewindChoice | null>((resolve) => {
      this.resolveResult = resolve;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Introspection (used by the app and by tests)                      */
  /* ---------------------------------------------------------------- */

  get currentStep(): 'checkpoint' | 'mode' {
    return this.step;
  }

  get selectedCheckpoint(): Checkpoint | undefined {
    return this.checkpoints[this.cpIndex];
  }

  get selectedMode(): RewindMode {
    return MODES[this.modeIndex]!.mode;
  }

  get checkpointCount(): number {
    return this.checkpoints.length;
  }

  /** The original prompt of the selected checkpoint, for the editor. */
  restoredPrompt(): string {
    return this.checkpoints[this.cpIndex]?.prompt ?? '';
  }

  /** The choice made, or null if dismissed. */
  choice(): RewindChoice | null {
    const cp = this.checkpoints[this.cpIndex];
    if (!cp) return null;
    return { messageId: cp.message.id, mode: this.selectedMode };
  }

  /* ---------------------------------------------------------------- */
  /* Component surface                                                 */
  /* ---------------------------------------------------------------- */

  invalidate(): void {
    /* stateless render */
  }

  dismiss(): void {
    if (this.done) return;
    this.done = true;
    this.dismissed = true;
    this.visible = false;
    this.resolveResult?.(null);
  }

  onKey(e: KeyEvent): boolean {
    if (this.done) return true;
    const k = e.key;
    const ctrl = e.mods.includes('ctrl');

    if (k === 'esc' || (ctrl && k === 'c')) {
      this.dismiss();
      return true;
    }

    if (this.step === 'checkpoint') {
      if (this.checkpoints.length === 0) {
        if (k === 'enter') {
          this.dismiss();
          return true;
        }
        return true;
      }
      switch (k) {
        case 'up':
        case 'k':
          this.moveCheckpoint(-1);
          return true;
        case 'down':
        case 'j':
          this.moveCheckpoint(1);
          return true;
        case 'home':
          this.cpIndex = 0;
          this.ensureVisible();
          return true;
        case 'end':
          this.cpIndex = this.checkpoints.length - 1;
          this.ensureVisible();
          return true;
        case 'enter':
        case 'tab':
          this.step = 'mode';
          return true;
        default:
          return true;
      }
    }

    // mode step
    switch (k) {
      case 'up':
      case 'k':
        this.modeIndex = (this.modeIndex - 1 + MODES.length) % MODES.length;
        return true;
      case 'down':
      case 'j':
        this.modeIndex = (this.modeIndex + 1) % MODES.length;
        return true;
      case 'left':
      case 'backspace':
        this.step = 'checkpoint';
        return true;
      case 'enter':
        this.confirm();
        return true;
      default: {
        // Numeric shortcuts 1..5 select a mode directly.
        const n = Number(k);
        if (Number.isInteger(n) && n >= 1 && n <= MODES.length) {
          this.modeIndex = n - 1;
          this.confirm();
          return true;
        }
        return true;
      }
    }
  }

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const w = Math.min(this.width, this.rect.w || this.width);
    const h = this.rect.h || 0;
    const x0 = this.rect.x;
    const y0 = this.rect.y;

    const border = theme.colors.border ?? 'ansi8';
    const fg = theme.colors.fg ?? 'ansi7';
    const muted = theme.colors.muted ?? 'ansi8';
    const accent = theme.colors.accent ?? 'ansi6';
    const sel = theme.colors.sel ?? 'ansi4';

    if (h > 0) {
      // Frame
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const edge = y === 0 || y === h - 1 || x === 0 || x === w - 1;
          buf.set(x0 + x, y0 + y, edge ? ' ' : ' ', { fg, bg: theme.colors.bg });
        }
      }
      drawBox(buf, x0, y0, w, h, border);
    }

    const innerX = x0 + 2;
    const innerW = Math.max(1, w - 4);
    let y = y0 + 1;

    const title = this.step === 'checkpoint' ? ' Rewind — pick a checkpoint ' : ' Rewind — restore mode ';
    buf.text(x0 + 2, y0, title, { fg: accent, bold: true });
    y += 1;

    if (this.step === 'checkpoint') {
      if (this.checkpoints.length === 0) {
        buf.text(innerX, y, 'No checkpoints yet — send a prompt first.', { fg: muted });
        y += 2;
      } else {
        const listH = Math.max(1, (h > 0 ? h - 6 : this.checkpoints.length));
        this.ensureVisible(listH);
        const end = Math.min(this.checkpoints.length, this.scroll + listH);
        for (let i = this.scroll; i < end; i++) {
          const cp = this.checkpoints[i]!;
          const active = i === this.cpIndex;
          const marker = active ? '▸ ' : '  ';
          const line = `${marker}${i + 1}. ${cp.label}`;
          const style = active
            ? { fg: theme.colors.bg, bg: sel, bold: true }
            : { fg };
          writeLine(buf, innerX, y, innerW, line, style);
          y += 1;
        }
        if (this.checkpoints.length > listH) {
          const more = `  (${this.cpIndex + 1}/${this.checkpoints.length})`;
          buf.text(innerX, y, more, { fg: muted });
          y += 1;
        }
      }
      y += 1;
      buf.text(innerX, y, '↑/↓ move   Enter choose   Esc cancel', { fg: muted });
    } else {
      const cp = this.checkpoints[this.cpIndex];
      if (cp) {
        buf.text(innerX, y, `Checkpoint ${this.cpIndex + 1}: ${cp.label}`, { fg: muted });
        y += 2;
      }
      for (let i = 0; i < MODES.length; i++) {
        const m = MODES[i]!;
        const active = i === this.modeIndex;
        const marker = active ? '▸ ' : '  ';
        const line = `${marker}${i + 1}. ${m.label}`;
        const style = active
          ? { fg: theme.colors.bg, bg: sel, bold: true }
          : { fg };
        writeLine(buf, innerX, y, innerW, line, style);
        y += 1;
        buf.text(innerX + 3, y, m.hint, { fg: muted, dim: true });
        y += 1;
      }
      y += 1;
      buf.text(innerX, y, '↑/↓ move   1-5 pick   ←/Backspace back   Enter confirm   Esc cancel', {
        fg: muted,
      });
    }
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private moveCheckpoint(delta: number): void {
    if (this.checkpoints.length === 0) return;
    this.cpIndex = clamp(this.cpIndex + delta, 0, this.checkpoints.length - 1);
    this.ensureVisible();
  }

  private ensureVisible(listH = 8): void {
    if (this.cpIndex < this.scroll) this.scroll = this.cpIndex;
    else if (this.cpIndex >= this.scroll + listH) this.scroll = this.cpIndex - listH + 1;
    if (this.scroll < 0) this.scroll = 0;
  }

  private confirm(): void {
    const cp = this.checkpoints[this.cpIndex];
    if (!cp) {
      this.dismiss();
      return;
    }
    this.done = true;
    this.visible = false;
    const choice: RewindChoice = { messageId: cp.message.id, mode: this.selectedMode };
    this.resolveResult?.(choice);
    this.cb(choice.messageId, choice.mode);
  }
}

/* ------------------------------------------------------------------ */
/* Small drawing helpers (kept local so the dialog has no deps)        */
/* ------------------------------------------------------------------ */

function clamp(n: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return n < lo ? lo : n > hi ? hi : n;
}

interface BufLike {
  set(x: number, y: number, ch: string, style?: unknown): void;
  text(x: number, y: number, s: string, style?: unknown): void;
}

function drawBox(buf: BufLike, x: number, y: number, w: number, h: number, color: string): void {
  if (w < 2 || h < 2) return;
  const style = { fg: color };
  buf.set(x, y, '┌', style);
  buf.set(x + w - 1, y, '┐', style);
  buf.set(x, y + h - 1, '└', style);
  buf.set(x + w - 1, y + h - 1, '┘', style);
  for (let i = 1; i < w - 1; i++) {
    buf.set(x + i, y, '─', style);
    buf.set(x + i, y + h - 1, '─', style);
  }
  for (let j = 1; j < h - 1; j++) {
    buf.set(x, y + j, '│', style);
    buf.set(x + w - 1, y + j, '│', style);
  }
}

function writeLine(
  buf: BufLike,
  x: number,
  y: number,
  w: number,
  s: string,
  style: unknown,
): void {
  const clipped = s.length > w ? s.slice(0, w) : s;
  buf.text(x, y, clipped, style);
  if (clipped.length < w) {
    // Pad so the selection background spans the row.
    buf.text(x + clipped.length, y, ' '.repeat(w - clipped.length), style);
  }
}

/** Convenience: the ordered list of modes, for the /rewind command. */
export function rewindModes(): RewindMode[] {
  return [...MODE_ORDER];
}

/** Convenience: human label for a mode. */
export function rewindModeLabel(mode: RewindMode): string {
  return MODES.find((m) => m.mode === mode)?.label ?? mode;
}
