/**
 * editor-emacs: Emacs-style readline bindings for the Argonaut input Editor.
 *
 * Implements the classic kill/yank set (§6):
 *
 *   Ctrl+A  move to beginning of line
 *   Ctrl+E  move to end of line
 *   Ctrl+K  kill from cursor to end of line (joins the next line when at EOL)
 *   Ctrl+U  kill from cursor to beginning of line (joins the previous line at BOL)
 *   Ctrl+W  kill the previous word (or the active selection)
 *   Ctrl+Y  yank the most recent kill; repeated Ctrl+Y rotates the kill ring
 *
 * The bindings are deliberately structural: they accept any key event that
 * carries either a `mods` array (the term-key-events contract) or the legacy
 * `ctrl`/`alt`/`shift` booleans, so this module can be wired up before the
 * terminal layer lands and tested in isolation.
 */

import type { Cursor, Editor } from './editor.ts';

export type KeyMod = 'ctrl' | 'alt' | 'shift';

/** Structural superset of the term-key-events `KeyEvent`. */
export interface EmacsKeyEvent {
  key: string;
  char?: string;
  mods?: KeyMod[];
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  raw?: string;
}

function hasMod(e: EmacsKeyEvent, mod: KeyMod): boolean {
  if (e.mods && e.mods.includes(mod)) return true;
  if (mod === 'ctrl') return e.ctrl === true;
  if (mod === 'alt') return e.alt === true;
  return e.shift === true;
}

/** The printable character a key event represents, lowercased, or ''. */
function eventChar(e: EmacsKeyEvent): string {
  if (typeof e.char === 'string' && e.char.length > 0) {
    return e.char.toLowerCase();
  }
  if (e.key.length === 1) return e.key.toLowerCase();
  return '';
}

const WORD = /[\w]/;

/**
 * Position of the start of the word before `cur`, crossing line boundaries.
 * Whitespace and punctuation are skipped first, then the word body is consumed.
 */
export function previousWordStart(ed: Editor, cur: Cursor): Cursor {
  let row = cur.row;
  let col = cur.col;

  // Skip non-word characters (including newlines) backwards.
  for (;;) {
    if (col === 0) {
      if (row === 0) return { row: 0, col: 0 };
      row -= 1;
      col = ed.line(row).length;
      continue;
    }
    const ch = ed.line(row)[col - 1] ?? '';
    if (!WORD.test(ch)) {
      col -= 1;
      continue;
    }
    break;
  }

  // Consume the word body.
  while (col > 0 && WORD.test(ed.line(row)[col - 1] ?? '')) col -= 1;
  return { row, col };
}

export class EmacsBindings {
  /** True when the previous handled command was a yank (enables rotation). */
  private lastWasYank = false;

  /**
   * Apply an Emacs binding to `ed`.
   * @returns true when the event was consumed, false to let it bubble.
   */
  handle(e: EmacsKeyEvent, ed: Editor): boolean {
    const ctrl = hasMod(e, 'ctrl');
    const alt = hasMod(e, 'alt');

    // Only plain Ctrl chords are ours; Alt/Ctrl+Alt combos bubble up.
    if (!ctrl || alt) {
      this.lastWasYank = false;
      return false;
    }

    const ch = eventChar(e);
    switch (ch) {
      case 'a':
        return this.moveLineStart(ed);
      case 'e':
        return this.moveLineEnd(ed);
      case 'k':
        return this.killToLineEnd(ed);
      case 'u':
        return this.killToLineStart(ed);
      case 'w':
        return this.killWordBackward(ed);
      case 'y':
        return this.yank(ed);
      default:
        this.lastWasYank = false;
        return false;
    }
  }

  // ---- motions ---------------------------------------------------------

  private moveLineStart(ed: Editor): boolean {
    this.lastWasYank = false;
    const cur = ed.cursor();
    ed.setCursor(cur.row, 0);
    return true;
  }

  private moveLineEnd(ed: Editor): boolean {
    this.lastWasYank = false;
    const cur = ed.cursor();
    ed.setCursor(cur.row, ed.line(cur.row).length);
    return true;
  }

  // ---- kills -----------------------------------------------------------

  private killToLineEnd(ed: Editor): boolean {
    this.lastWasYank = false;
    const sel = ed.selection();
    if (sel) {
      ed.killTo(sel.anchor);
      return true;
    }
    ed.killLine();
    return true;
  }

  private killToLineStart(ed: Editor): boolean {
    this.lastWasYank = false;
    const sel = ed.selection();
    if (sel) {
      ed.killTo(sel.anchor);
      return true;
    }
    const cur = ed.cursor();
    if (cur.col === 0) {
      // At the beginning of a line: kill the preceding newline (join lines).
      if (cur.row === 0) return true;
      ed.killTo({ row: cur.row - 1, col: ed.line(cur.row - 1).length });
      return true;
    }
    ed.killTo({ row: cur.row, col: 0 });
    return true;
  }

  private killWordBackward(ed: Editor): boolean {
    this.lastWasYank = false;
    const sel = ed.selection();
    if (sel) {
      ed.killTo(sel.anchor);
      return true;
    }
    const cur = ed.cursor();
    ed.killTo(previousWordStart(ed, cur));
    return true;
  }

  // ---- yank ------------------------------------------------------------

  private yank(ed: Editor): boolean {
    if (this.lastWasYank) {
      const rotated = ed.yankRotate();
      if (rotated !== null) return true;
    }
    const text = ed.yank();
    this.lastWasYank = text !== null;
    return true;
  }
}

export default EmacsBindings;
