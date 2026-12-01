/**
 * text-layout — width measurement and wrapping for the TUI rendering pipeline.
 *
 * The renderer works in terminal cells, not code units. This module is the
 * single source of truth for "how many cells does this string occupy?" and
 * "how do I break this string into lines that fit a given width?".
 *
 * Design notes:
 *  - `stringWidth` is ANSI-escape aware: SGR/OSC sequences are zero width.
 *  - Wide characters (East Asian Wide/Fullwidth, most emoji) occupy 2 cells.
 *  - Zero-width characters (combining marks, ZWJ, variation selectors,
 *    zero-width space/joiners) occupy 0 cells.
 *  - `wrapText` never splits a wide character across lines; if a wide char
 *    does not fit in the remaining space it is pushed to the next line.
 *  - ANSI escapes are carried across wrapped lines so styling survives a
 *    break (the active SGR state is re-emitted at the start of each line).
 */

/* ------------------------------------------------------------------ */
/* ANSI escape handling                                                */
/* ------------------------------------------------------------------ */

/**
 * Matches a single ANSI escape sequence:
 *  - CSI: ESC [ params intermediates final
 *  - OSC: ESC ] ... (BEL | ESC \)
 *  - single-char escapes: ESC <char>
 */
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/y;

/** Return the ANSI escape sequence starting at `i`, or null. */
function ansiAt(s: string, i: number): string | null {
  ANSI_RE.lastIndex = i;
  const m = ANSI_RE.exec(s);
  return m ? m[0] : null;
}

/** Strip every ANSI escape sequence from `s`. */
export function stripAnsi(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(s, i);
      if (esc) {
        i += esc.length;
        continue;
      }
    }
    out += s[i];
    i += 1;
  }
  return out;
}

/** True when `seq` is an SGR (Select Graphic Rendition) sequence. */
function isSgr(seq: string): boolean {
  return seq.startsWith('\x1b[') && seq.endsWith('m');
}

/**
 * Fold every SGR escape found in `text` into the running `active` state.
 *
 * A reset (`\x1b[0m` / `\x1b[m`) clears the state; any other SGR is appended.
 * This is enough to re-emit styling on continuation lines without a full SGR
 * interpreter.
 */
function foldSgr(active: string, text: string): string {
  let state = active;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(text, i);
      if (esc) {
        if (isSgr(esc)) {
          const body = esc.slice(2, -1);
          state = body === '' || body === '0' ? '' : state + esc;
        }
        i += esc.length;
        continue;
      }
    }
    i += 1;
  }
  return state;
}

/* ------------------------------------------------------------------ */
/* Character width                                                     */
/* ------------------------------------------------------------------ */

/** Combining marks and other zero-width code points. */
function isZeroWidth(cp: number): boolean {
  return (
    cp === 0x200b || // zero width space
    cp === 0x200c || // zero width non-joiner
    cp === 0x200d || // zero width joiner
    cp === 0xfeff || // zero width no-break space / BOM
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacritical marks
    (cp >= 0x1ab0 && cp <= 0x1aff) || // combining diacritical marks extended
    (cp >= 0x1dc0 && cp <= 0x1dff) || // combining diacritical marks supplement
    (cp >= 0x20d0 && cp <= 0x20ff) || // combining marks for symbols
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) || // combining half marks
    (cp >= 0xe0100 && cp <= 0xe01ef) // variation selectors supplement
  );
}

/** East Asian Wide / Fullwidth ranges (approximate but practical). */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi, CJK symbols
    (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana, Katakana, CJK compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified ideographs
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compat ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compat forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // fullwidth signs
    (cp >= 0x1f300 && cp <= 0x1f64f) || // emoji (misc symbols & pictographs, emoticons)
    (cp >= 0x1f900 && cp <= 0x1f9ff) || // supplemental symbols & pictographs
    (cp >= 0x1f680 && cp <= 0x1f6ff) || // transport & map symbols
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // regional indicators (flags)
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK ext B+
  );
}

/** Width in cells of a single code point (ignoring context). */
export function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0; // control chars
  if (isZeroWidth(cp)) return 0;
  if (isWide(cp)) return 2;
  return 1;
}

/* ------------------------------------------------------------------ */
/* stringWidth                                                         */
/* ------------------------------------------------------------------ */

/**
 * Display width of `s` in terminal cells.
 *
 * ANSI escape sequences count as zero. Wide characters count as 2, zero-width
 * characters as 0. Iterates by code point so surrogate pairs are handled.
 */
export function stringWidth(s: string): number {
  let width = 0;
  let i = 0;
  while (i < s.length) {
    if (s.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(s, i);
      if (esc) {
        i += esc.length;
        continue;
      }
    }
    const cp = s.codePointAt(i)!;
    width += codePointWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return width;
}

/* ------------------------------------------------------------------ */
/* wrapText                                                            */
/* ------------------------------------------------------------------ */

interface Token {
  /** Raw text including any attached ANSI escapes. */
  text: string;
  /** Visible width of the token. */
  width: number;
  /** True when this token is a run of whitespace. */
  space: boolean;
  /** True when the token contains only ANSI escapes (no visible characters). */
  ansiOnly: boolean;
}

/** True when `text` contains no visible (non-ANSI) characters. */
function isAnsiOnly(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(text, i);
      if (esc) {
        i += esc.length;
        continue;
      }
    }
    return false;
  }
  return true;
}

/**
 * Split `s` into wrap tokens: words, whitespace runs, and standalone ANSI
 * escapes. ANSI escapes are attached to the following visible token (or
 * emitted as a standalone zero-width token when trailing).
 */
function tokenize(s: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let pendingAnsi = '';

  const flushAnsi = () => {
    if (pendingAnsi) {
      tokens.push({ text: pendingAnsi, width: 0, space: false, ansiOnly: true });
      pendingAnsi = '';
    }
  };

  while (i < s.length) {
    if (s.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(s, i);
      if (esc) {
        pendingAnsi += esc;
        i += esc.length;
        continue;
      }
    }

    const cp = s.codePointAt(i)!;
    const ch = cp > 0xffff ? s.slice(i, i + 2) : s[i]!;

    if (ch === ' ' || ch === '\t') {
      flushAnsi();
      let run = '';
      while (i < s.length) {
        const c = s[i]!;
        if (c !== ' ' && c !== '\t') break;
        run += c;
        i += 1;
      }
      tokens.push({ text: run, width: stringWidth(run), space: true, ansiOnly: false });
      continue;
    }

    // Accumulate a word (visible, non-space run) with any pending ANSI prefix.
    let word = pendingAnsi;
    pendingAnsi = '';
    let width = 0;
    while (i < s.length) {
      if (s.charCodeAt(i) === 0x1b) {
        const esc = ansiAt(s, i);
        if (esc) {
          word += esc;
          i += esc.length;
          continue;
        }
      }
      const c = s.codePointAt(i)!;
      const piece = c > 0xffff ? s.slice(i, i + 2) : s[i]!;
      if (piece === ' ' || piece === '\t') break;
      word += piece;
      width += codePointWidth(c);
      i += c > 0xffff ? 2 : 1;
    }
    tokens.push({ text: word, width, space: false, ansiOnly: isAnsiOnly(word) });
  }

  flushAnsi();
  return tokens;
}

/**
 * Wrap `s` to lines no wider than `width` cells.
 *
 * Behaviour:
 *  - Existing newlines are preserved (each becomes a line break).
 *  - Words longer than `width` are hard-broken at cell boundaries.
 *  - Trailing whitespace at a soft break is dropped.
 *  - ANSI escapes are preserved; the active SGR state is re-emitted on each
 *    continuation line so styling is not lost across a break.
 *  - `width <= 0` returns the input split on newlines unchanged.
 */
export function wrapText(s: string, width: number): string[] {
  if (width <= 0) return s.split('\n');

  const out: string[] = [];
  for (const paragraph of s.split('\n')) {
    wrapParagraph(paragraph, width, out);
  }
  return out;
}

function wrapParagraph(paragraph: string, width: number, out: string[]): void {
  if (paragraph === '') {
    out.push('');
    return;
  }

  const tokens = tokenize(paragraph);
  let line = '';
  let lineWidth = 0;
  // Active SGR sequences, re-emitted at the start of continuation lines.
  let activeSgr = '';
  // Whitespace is deferred: it is only committed once a following word is
  // placed on the same line. This keeps wrapping idempotent and drops
  // trailing whitespace at soft breaks.
  let pendingSpace = '';
  let pendingSpaceWidth = 0;
  // ANSI escapes seen after the pending whitespace; kept even if the
  // whitespace itself is dropped, so styling is never lost.
  let pendingAnsi = '';

  /** Append raw text to the current line, folding any SGR state it carries. */
  const append = (text: string, w: number) => {
    line += text;
    lineWidth += w;
    activeSgr = foldSgr(activeSgr, text);
  };

  const commitPending = () => {
    if (pendingSpace) {
      append(pendingSpace, pendingSpaceWidth);
      pendingSpace = '';
      pendingSpaceWidth = 0;
    }
    if (pendingAnsi) {
      append(pendingAnsi, 0);
      pendingAnsi = '';
    }
  };

  const dropPendingSpace = () => {
    pendingSpace = '';
    pendingSpaceWidth = 0;
    if (pendingAnsi) {
      append(pendingAnsi, 0);
      pendingAnsi = '';
    }
  };

  const pushLine = () => {
    out.push(line);
    line = activeSgr;
    lineWidth = 0;
  };

  for (const tok of tokens) {
    if (tok.ansiOnly) {
      pendingAnsi += tok.text;
      continue;
    }

    if (tok.space) {
      pendingSpace += tok.text;
      pendingSpaceWidth += tok.width;
      continue;
    }

    // A word. Try to place it on the current line (with pending whitespace).
    if (lineWidth + pendingSpaceWidth + tok.width <= width) {
      commitPending();
      append(tok.text, tok.width);
      continue;
    }

    // Doesn't fit. Drop pending whitespace (keeping escapes) and break.
    dropPendingSpace();
    if (lineWidth > 0) pushLine();

    if (tok.width > width) {
      // Hard-break the word into pieces that each fit the line.
      const pieces = breakWord(tok.text, width);
      for (let k = 0; k < pieces.length; k++) {
        const piece = pieces[k]!;
        const isLast = k === pieces.length - 1;
        append(piece.text, piece.width);
        if (!isLast) pushLine();
      }
    } else {
      append(tok.text, tok.width);
    }
  }

  // Trailing whitespace is dropped; trailing escapes are kept.
  if (pendingAnsi) append(pendingAnsi, 0);
  out.push(line);
}

interface Piece {
  text: string;
  width: number;
}

/** Hard-break a single word into pieces of at most `width` cells. */
function breakWord(word: string, width: number): Piece[] {
  const pieces: Piece[] = [];
  let cur = '';
  let curWidth = 0;
  let i = 0;

  while (i < word.length) {
    if (word.charCodeAt(i) === 0x1b) {
      const esc = ansiAt(word, i);
      if (esc) {
        cur += esc;
        i += esc.length;
        continue;
      }
    }
    const cp = word.codePointAt(i)!;
    const ch = cp > 0xffff ? word.slice(i, i + 2) : word[i]!;
    const w = codePointWidth(cp);

    if (curWidth + w > width && curWidth > 0) {
      pieces.push({ text: cur, width: curWidth });
      cur = '';
      curWidth = 0;
    }
    cur += ch;
    curWidth += w;
    i += cp > 0xffff ? 2 : 1;
  }

  if (cur !== '' || pieces.length === 0) {
    pieces.push({ text: cur, width: curWidth });
  }
  return pieces;
}
