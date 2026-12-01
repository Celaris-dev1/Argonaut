/**
 * QuestionDialog — renders a structured question from the `question` tool.
 *
 * Behaviour (§2):
 *  - A list of options is shown; the cursor moves with ↑/↓ (or Ctrl+P/Ctrl+N).
 *  - Space selects the focused option. In `multi` mode several options may be
 *    selected; otherwise selecting replaces the previous choice.
 *  - Free-text is *always* allowed: typing any printable character switches the
 *    focus to the answer line and appends to it. Tab toggles between the option
 *    list and the free-text line.
 *  - Enter submits. Esc dismisses (resolves with an empty answer).
 *
 * The dialog is a pure view: it never touches the terminal directly, it only
 * paints into the `CellBuffer` handed to it by the render loop.
 */

import type { KeyEvent } from '../term/keys.ts';
import type { Style } from '../term/buffer.ts';
import type { RenderCtx, Rect, Dialog } from '../ui/component.ts';
import type { QuestionRequest, QuestionAnswer } from '../client.ts';

const MIN_WIDTH = 28;
const BOX = {
  tl: '┌',
  tr: '┐',
  bl: '└',
  br: '┘',
  h: '─',
  v: '│',
} as const;

interface Line {
  text: string;
  style: Style;
}

type Focus = 'options' | 'text';

/** Word-wrap plain text to `width` columns. Long words are hard-broken. */
function wrap(text: string, width: number): string[] {
  if (width <= 0) return [];
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    const words = rawLine.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      let w = word;
      while (w.length > width) {
        if (current.length > 0) {
          out.push(current);
          current = '';
        }
        out.push(w.slice(0, width));
        w = w.slice(width);
      }
      if (current.length === 0) {
        current = w;
      } else if (current.length + 1 + w.length <= width) {
        current += ' ' + w;
      } else {
        out.push(current);
        current = w;
      }
    }
    if (current.length > 0) out.push(current);
  }
  return out;
}

/** Truncate to `width` code points (good enough for the dialog chrome). */
function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= width) return text;
  return chars.slice(0, width).join('');
}

export class QuestionDialog implements Dialog {
  rect: Rect = { x: 0, y: 0, w: 64, h: 0 };
  visible = true;
  result: Promise<QuestionAnswer>;

  private readonly req: QuestionRequest;
  private readonly cb: (a: QuestionAnswer) => void;
  private readonly options: string[];

  private cursor = 0;
  private chosen = new Set<number>();
  private text = '';
  private focus: Focus;
  private settled = false;
  private resolveResult!: (a: QuestionAnswer) => void;

  constructor(req: QuestionRequest, cb: (a: QuestionAnswer) => void) {
    this.req = req;
    this.cb = cb;
    this.options = Array.isArray(req.options) ? req.options.slice() : [];
    this.focus = this.options.length > 0 ? 'options' : 'text';
    this.result = new Promise<QuestionAnswer>((resolve) => {
      this.resolveResult = resolve;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Introspection (used by tests and by the app for status hints)     */
  /* ---------------------------------------------------------------- */

  get cursorIndex(): number {
    return this.cursor;
  }

  get focusMode(): Focus {
    return this.focus;
  }

  get freeTextValue(): string {
    return this.text;
  }

  selectedOptions(): string[] {
    return [...this.chosen]
      .sort((a, b) => a - b)
      .map((i) => this.options[i])
      .filter((v): v is string => typeof v === 'string');
  }

  get isSettled(): boolean {
    return this.settled;
  }

  /* ---------------------------------------------------------------- */
  /* Dialog lifecycle                                                  */
  /* ---------------------------------------------------------------- */

  dismiss(): void {
    this.settle({ selected: [] });
  }

  invalidate(): void {
    /* stateless paint; nothing cached */
  }

  /* ---------------------------------------------------------------- */
  /* Input                                                             */
  /* ---------------------------------------------------------------- */

  onKey(e: KeyEvent): boolean {
    if (this.settled) return false;
    const ctrl = e.mods.includes('ctrl');
    const alt = e.mods.includes('alt');
    const key = e.key;

    if (key === 'esc') {
      this.dismiss();
      return true;
    }
    if (key === 'enter') {
      this.submit();
      return true;
    }
    if (key === 'tab') {
      this.toggleFocus();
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
    if (key === 'home') {
      this.cursor = 0;
      return true;
    }
    if (key === 'end') {
      this.cursor = Math.max(0, this.options.length - 1);
      return true;
    }
    if (key === 'backspace') {
      if (this.focus === 'text') {
        this.text = Array.from(this.text).slice(0, -1).join('');
      } else if (this.options.length > 0) {
        this.focus = 'text';
      }
      return true;
    }
    if (key === 'delete') {
      this.text = '';
      return true;
    }
    if (ctrl && key === 'u') {
      this.text = '';
      return true;
    }
    if (key === ' ' || key === 'space' || e.char === ' ') {
      if (this.focus === 'options' && this.options.length > 0) {
        this.toggleCurrent();
      } else {
        this.text += ' ';
      }
      return true;
    }

    // Printable characters always feed the free-text answer.
    if (!ctrl && !alt && typeof e.char === 'string' && e.char.length > 0 && e.char >= ' ') {
      this.focus = 'text';
      this.text += e.char;
      return true;
    }

    return false;
  }

  private toggleFocus(): void {
    if (this.options.length === 0) {
      this.focus = 'text';
      return;
    }
    this.focus = this.focus === 'options' ? 'text' : 'options';
  }

  private move(delta: number): void {
    if (this.options.length === 0) return;
    if (this.focus === 'text') {
      this.focus = 'options';
      return;
    }
    const next = this.cursor + delta;
    if (next < 0) this.cursor = 0;
    else if (next >= this.options.length) this.cursor = this.options.length - 1;
    else this.cursor = next;
  }

  private toggleCurrent(): void {
    const index = this.cursor;
    if (index < 0 || index >= this.options.length) return;
    if (this.req.multi) {
      if (this.chosen.has(index)) this.chosen.delete(index);
      else this.chosen.add(index);
    } else {
      this.chosen = new Set<number>([index]);
    }
  }

  private submit(): void {
    const freeText = this.text.trim();
    let selected: string[] = [];

    if (this.req.multi) {
      selected = this.selectedOptions();
    } else if (this.chosen.size > 0) {
      selected = this.selectedOptions();
    } else if (this.focus === 'options' && this.options.length > 0) {
      const current = this.options[this.cursor];
      if (typeof current === 'string') selected = [current];
    }

    if (selected.length === 0 && freeText.length === 0) {
      // Nothing to answer with yet — keep the dialog open.
      return;
    }

    const answer: QuestionAnswer = { selected };
    if (freeText.length > 0) answer.freeText = freeText;
    this.settle(answer);
  }

  private settle(answer: QuestionAnswer): void {
    if (this.settled) return;
    this.settled = true;
    this.visible = false;
    this.cb(answer);
    this.resolveResult(answer);
  }

  /* ---------------------------------------------------------------- */
  /* Rendering                                                         */
  /* ---------------------------------------------------------------- */

  render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const colors = theme.colors;
    const fg = colors.fg ?? 'ansi7';
    const muted = colors.muted ?? fg;
    const accent = colors.accent ?? fg;
    const border = colors.border ?? muted;
    const bg = colors.bg ?? 'ansi0';
    const sel = colors.sel ?? accent;

    const width = Math.max(MIN_WIDTH, this.rect.w);
    const inner = width - 2;
    const x0 = this.rect.x;
    const y0 = this.rect.y;

    const lines: Line[] = [];
    lines.push({ text: this.req.header, style: { fg: accent, bold: true } });
    for (const l of wrap(this.req.text, inner)) {
      lines.push({ text: l, style: { fg } });
    }
    lines.push({ text: '', style: {} });

    if (this.options.length > 0) {
      for (let i = 0; i < this.options.length; i++) {
        const active = i === this.cursor && this.focus === 'options';
        const checked = this.chosen.has(i);
        const box = this.req.multi ? (checked ? '[x]' : '[ ]') : checked ? '(•)' : '( )';
        const marker = active ? '>' : ' ';
        const label = this.options[i] ?? '';
        lines.push({
          text: `${marker} ${box} ${label}`,
          style: active ? { fg: sel, bold: true } : { fg },
        });
      }
      lines.push({ text: '', style: {} });
    }

    const caret = this.focus === 'text' ? '█' : '';
    lines.push({
      text: `answer: ${this.text}${caret}`,
      style: { fg: this.focus === 'text' ? fg : muted },
    });
    lines.push({
      text: 'enter submit · tab focus · esc cancel',
      style: { fg: muted, dim: true },
    });

    const height = lines.length + 2;
    if (this.rect.h <= 0) this.rect.h = height;

    // Background + border.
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

    const maxRows = this.rect.h > 0 ? Math.min(lines.length, this.rect.h - 2) : lines.length;
    for (let i = 0; i < maxRows; i++) {
      const line = lines[i];
      if (!line) continue;
      buf.text(x0 + 1, y0 + 1 + i, truncate(line.text, inner), { ...line.style, bg });
    }
  }
}

export default QuestionDialog;
