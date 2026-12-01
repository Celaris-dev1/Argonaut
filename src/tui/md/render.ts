// md-render: turn parsed MdNodes into styled, wrapped lines for the TUI.
//
// The renderer is pure: it never touches I/O and never emits ANSI. It produces
// an array of lines, each line an array of styled spans, which the timeline
// component blits into a CellBuffer. Code blocks are delegated to the
// `highlight` module; everything else is styled from the Theme palette.
//
// Inline markdown (bold, italic, inline code, links) is parsed into spans so
// that emphasis survives wrapping. Wrapping is wide-character aware and never
// splits a grapheme cluster mid-way.

import type { MdNode } from './parser.ts';
import { highlight } from '../highlight.ts';
import type { Style } from '../highlight.ts';
import type { Theme } from '../theme.ts';

export type MdSpan = { text: string; style: Style };
export type MdLine = MdSpan[];

// ---------------------------------------------------------------------------
// Width helpers (wide-char aware; mirrors layout.ts semantics)
// ---------------------------------------------------------------------------

const ZERO_WIDTH_RE = /[\u0300-\u036f\u200b-\u200f\ufe00-\ufe0f]/;
const WIDE_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

/** Display width of a single code point. */
function charWidth(cp: string): number {
  if (ZERO_WIDTH_RE.test(cp)) return 0;
  if (WIDE_RE.test(cp)) return 2;
  return 1;
}

/** Display width of a string (wide chars count 2, combining marks 0). */
export function stringWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

// ---------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: string;
}

function mergeStyle(base: Style, extra: InlineStyle, theme: Theme): Style {
  const s: Style = { ...base };
  if (extra.bold) s.bold = true;
  if (extra.italic) s.italic = true;
  if (extra.strike) s.dim = true;
  if (extra.code) {
    s.fg = theme.colors['accent'] ?? s.fg;
    s.bg = theme.colors['codeBg'] ?? s.bg;
  }
  if (extra.link) {
    s.underline = true;
    s.link = extra.link;
    s.fg = theme.colors['accent'] ?? s.fg;
  }
  return s;
}

/** Index of the next single (non-doubled) `marker` at or after `from`. */
function findSingleMarker(text: string, marker: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== marker) continue;
    if (text[i + 1] === marker) {
      i += 1; // skip the pair
      continue;
    }
    if (i > 0 && text[i - 1] === marker) continue;
    return i;
  }
  return -1;
}

/**
 * Parse inline markdown into styled spans. Handles `code`, **bold**, *italic*,
 * ~~strike~~, [text](url) and bare autolinks. Unmatched markers are emitted
 * literally so partial streaming input renders sensibly.
 */
export function parseInline(text: string, theme: Theme, base: Style = {}): MdSpan[] {
  const spans: MdSpan[] = [];
  let buf = '';
  let i = 0;

  const flush = (style: InlineStyle): void => {
    if (buf.length > 0) {
      spans.push({ text: buf, style: mergeStyle(base, style, theme) });
      buf = '';
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // inline code: `...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1) {
        flush({});
        spans.push({ text: text.slice(i + 1, end), style: mergeStyle(base, { code: true }, theme) });
        i = end + 1;
        continue;
      }
    }

    // bold: **...** or __...__
    if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
      const marker = ch + ch;
      const end = text.indexOf(marker, i + 2);
      if (end !== -1 && end > i + 2) {
        flush({});
        const inner = text.slice(i + 2, end);
        for (const s of parseInline(inner, theme, mergeStyle(base, { bold: true }, theme))) spans.push(s);
        i = end + 2;
        continue;
      }
    }

    // italic: *...* or _..._ (closing marker must not be part of a ** pair)
    if (ch === '*' || ch === '_') {
      const end = findSingleMarker(text, ch, i + 1);
      if (end !== -1 && end > i + 1) {
        flush({});
        const inner = text.slice(i + 1, end);
        for (const s of parseInline(inner, theme, mergeStyle(base, { italic: true }, theme))) spans.push(s);
        i = end + 1;
        continue;
      }
    }

    // strike: ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end !== -1 && end > i + 2) {
        flush({});
        const inner = text.slice(i + 2, end);
        for (const s of parseInline(inner, theme, mergeStyle(base, { strike: true }, theme))) spans.push(s);
        i = end + 2;
        continue;
      }
    }

    // link: [text](url)
    if (ch === '[') {
      const close = text.indexOf(']', i + 1);
      if (close !== -1 && text[close + 1] === '(') {
        const paren = text.indexOf(')', close + 2);
        if (paren !== -1) {
          flush({});
          const label = text.slice(i + 1, close);
          const url = text.slice(close + 2, paren);
          for (const s of parseInline(label, theme, mergeStyle(base, { link: url }, theme))) spans.push(s);
          i = paren + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }
  flush({});
  return spans;
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

/**
 * Wrap styled spans to `width` columns. Breaks on spaces when possible and
 * hard-breaks long words. Wide characters are never split across lines.
 */
export function wrapSpans(spans: MdSpan[], width: number): MdLine[] {
  const lines: MdLine[] = [];
  if (width <= 0) return [[]];

  let cur: MdLine = [];
  let curWidth = 0;

  const pushLine = (): void => {
    trimTrailingSpace(cur);
    lines.push(cur);
    cur = [];
    curWidth = 0;
  };

  for (const span of spans) {
    const style = span.style;
    // Split the span text into word/space runs so we can break on whitespace.
    const tokens = span.text.match(/\s+|\S+/g) ?? [];
    for (const tok of tokens) {
      const isSpace = /^\s+$/.test(tok);
      const tokWidth = stringWidth(tok);

      if (isSpace) {
        // Collapse a leading space on a fresh line.
        if (curWidth === 0) continue;
        if (curWidth + tokWidth > width) {
          pushLine();
          continue;
        }
        cur.push({ text: tok, style });
        curWidth += tokWidth;
        continue;
      }

      if (curWidth + tokWidth <= width) {
        cur.push({ text: tok, style });
        curWidth += tokWidth;
        continue;
      }

      // Word does not fit on the current line.
      if (curWidth > 0) pushLine();

      if (tokWidth <= width) {
        cur.push({ text: tok, style });
        curWidth = tokWidth;
        continue;
      }

      // Hard-break an over-long word, char by char (wide-char aware).
      let chunk = '';
      let chunkWidth = 0;
      for (const ch of tok) {
        const w = charWidth(ch);
        if (chunkWidth + w > width && chunkWidth > 0) {
          cur.push({ text: chunk, style });
          pushLine();
          chunk = '';
          chunkWidth = 0;
        }
        chunk += ch;
        chunkWidth += w;
      }
      if (chunk.length > 0) {
        cur.push({ text: chunk, style });
        curWidth = chunkWidth;
      }
    }
  }

  trimTrailingSpace(cur);
  if (cur.length > 0 || lines.length === 0) lines.push(cur);
  return lines;
}

/** Strip trailing whitespace from the end of a line, dropping empty spans. */
function trimTrailingSpace(line: MdLine): void {
  while (line.length > 0) {
    const last = line[line.length - 1]!;
    const trimmed = last.text.replace(/\s+$/, '');
    if (trimmed === last.text) break;
    if (trimmed === '') line.pop();
    else {
      last.text = trimmed;
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Block rendering
// ---------------------------------------------------------------------------

function baseStyle(theme: Theme): Style {
  const s: Style = {};
  const fg = theme.colors['fg'];
  if (fg !== undefined) s.fg = fg;
  return s;
}

function headingStyle(theme: Theme, depth: number): Style {
  const s: Style = { bold: true };
  const accent = theme.colors['accent'];
  if (accent !== undefined) s.fg = accent;
  if (depth <= 1) s.underline = true;
  return s;
}

function codeStyle(theme: Theme): Style {
  const s: Style = {};
  const bg = theme.colors['codeBg'];
  if (bg !== undefined) s.bg = bg;
  const fg = theme.colors['fg'];
  if (fg !== undefined) s.fg = fg;
  return s;
}

function mutedStyle(theme: Theme): Style {
  const s: Style = {};
  const muted = theme.colors['muted'];
  if (muted !== undefined) s.fg = muted;
  return s;
}

function padTo(s: string, width: number): string {
  const w = stringWidth(s);
  if (w >= width) return s;
  return s + ' '.repeat(width - w);
}

/** Render a fenced code block: highlighted body, padded to `width`. */
function renderCode(node: MdNode, width: number, theme: Theme): MdLine[] {
  const code = node.text ?? '';
  const lang = node.lang ?? '';
  const bg = codeStyle(theme);
  const innerWidth = Math.max(1, width - 2);

  let body: MdLine[];
  try {
    body = highlight(code, lang, theme);
  } catch {
    body = code.split('\n').map((l) => [{ text: l, style: { ...bg } }]);
  }
  if (body.length === 0) body = [[]];

  const out: MdLine[] = [];
  for (const line of body) {
    // Wrap each highlighted line, preserving per-span styles.
    const wrapped = wrapSpans(
      line.map((s) => ({ text: s.text, style: { ...s.style, bg: bg.bg } })),
      innerWidth,
    );
    for (const w of wrapped) {
      const spans: MdLine = [];
      // Re-emit spans, then pad the remainder with the code background.
      let used = 0;
      for (const s of w) {
        spans.push({ text: s.text, style: s.style });
        used += stringWidth(s.text);
      }
      const pad = innerWidth - used;
      if (pad > 0) spans.push({ text: ' '.repeat(pad), style: { ...bg } });
      // Leading gutter keeps the block visually distinct.
      out.push([{ text: ' ', style: { ...bg } }, ...spans, { text: ' ', style: { ...bg } }]);
    }
  }
  return out;
}

function renderHeading(node: MdNode, width: number, theme: Theme): MdLine[] {
  const depth = node.depth ?? 1;
  const text = node.text ?? '';
  const prefix = depth <= 2 ? '#'.repeat(depth) + ' ' : '';
  const style = headingStyle(theme, depth);
  const spans = parseInline(prefix + text, theme, style);
  return wrapSpans(spans, width);
}

function renderParagraph(node: MdNode, width: number, theme: Theme): MdLine[] {
  const text = node.text ?? '';
  const base = baseStyle(theme);
  const out: MdLine[] = [];
  for (const rawLine of text.split('\n')) {
    const spans = parseInline(rawLine, theme, base);
    out.push(...wrapSpans(spans, width));
  }
  return out;
}

function renderList(node: MdNode, width: number, theme: Theme): MdLine[] {
  const depth = node.depth ?? 0;
  const indent = '  '.repeat(depth);
  const bullet = depth === 0 ? '• ' : '◦ ';
  const base = baseStyle(theme);
  const out: MdLine[] = [];
  const items = node.children ?? [];
  for (const item of items) {
    const text = item.text ?? '';
    const itemLines = text.split('\n');
    const first = itemLines[0] ?? '';
    const spans = parseInline(first, theme, base);
    const wrapped = wrapSpans(spans, Math.max(1, width - stringWidth(indent + bullet)));
    const bulletStyle: Style = { ...base };
    const accent = theme.colors['accent'];
    if (accent !== undefined) bulletStyle.fg = accent;

    if (wrapped.length === 0) {
      out.push([{ text: indent + bullet, style: bulletStyle }]);
    } else {
      out.push([{ text: indent + bullet, style: bulletStyle }, ...(wrapped[0] ?? [])]);
      const pad = ' '.repeat(stringWidth(indent + bullet));
      for (let k = 1; k < wrapped.length; k++) {
        out.push([{ text: pad, style: base }, ...(wrapped[k] ?? [])]);
      }
    }
    // Nested continuation lines (from parser's indented sub-items).
    for (let k = 1; k < itemLines.length; k++) {
      const sub = itemLines[k] ?? '';
      const subSpans = parseInline(sub, theme, base);
      const subWrapped = wrapSpans(subSpans, Math.max(1, width - stringWidth(indent) - 2));
      const pad = ' '.repeat(stringWidth(indent) + 2);
      for (const w of subWrapped) out.push([{ text: pad, style: base }, ...w]);
    }
  }
  return out;
}

function renderQuote(node: MdNode, width: number, theme: Theme): MdLine[] {
  const inner = node.children ?? [];
  const style = mutedStyle(theme);
  const barStyle: Style = { ...style };
  const perm = theme.colors['perm'];
  if (perm !== undefined) barStyle.fg = perm;

  const innerWidth = Math.max(1, width - 2);
  const body: MdLine[] = [];
  for (const child of inner) {
    if (child.type === 'paragraph') {
      for (const rawLine of (child.text ?? '').split('\n')) {
        body.push(...wrapSpans(parseInline(rawLine, theme, style), innerWidth));
      }
    } else {
      body.push(...renderBlock(child, innerWidth, theme));
    }
  }
  if (body.length === 0) body.push([]);
  return body.map((line) => [{ text: '│ ', style: barStyle }, ...line]);
}

function renderTable(node: MdNode, width: number, theme: Theme): MdLine[] {
  const rows = (node.children ?? []).map((c) => (c.text ?? '').split(' | '));
  if (rows.length === 0) return [];
  const cols = Math.max(...rows.map((r) => r.length));
  const colWidths: number[] = new Array(cols).fill(0);
  for (const row of rows) {
    for (let c = 0; c < cols; c++) {
      colWidths[c] = Math.max(colWidths[c] ?? 0, stringWidth(row[c] ?? ''));
    }
  }
  // Shrink columns proportionally if the table overflows the width.
  const gap = 3; // " │ "
  const total = colWidths.reduce((a, b) => a + b, 0) + gap * (cols - 1);
  if (total > width && cols > 0) {
    const avail = Math.max(cols, width - gap * (cols - 1));
    const scale = avail / colWidths.reduce((a, b) => a + b, 0);
    for (let c = 0; c < cols; c++) {
      colWidths[c] = Math.max(1, Math.floor((colWidths[c] ?? 0) * scale));
    }
  }

  const borderStyle = mutedStyle(theme);
  const headerStyle: Style = { ...baseStyle(theme), bold: true };
  const out: MdLine[] = [];

  const renderRow = (cells: string[], style: Style): void => {
    const spans: MdLine = [];
    for (let c = 0; c < cols; c++) {
      if (c > 0) spans.push({ text: ' │ ', style: borderStyle });
      const cell = cells[c] ?? '';
      const w = colWidths[c] ?? 0;
      const truncated = truncateToWidth(cell, w);
      spans.push({ text: padTo(truncated, w), style });
    }
    out.push(spans);
  };

  renderRow(rows[0] ?? [], headerStyle);
  const sep: MdLine = [];
  for (let c = 0; c < cols; c++) {
    if (c > 0) sep.push({ text: '─┼─', style: borderStyle });
    sep.push({ text: '─'.repeat(colWidths[c] ?? 0), style: borderStyle });
  }
  out.push(sep);
  for (let r = 1; r < rows.length; r++) renderRow(rows[r] ?? [], baseStyle(theme));
  return out;
}

function truncateToWidth(s: string, width: number): string {
  if (stringWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > width) break;
    out += ch;
    w += cw;
  }
  return out;
}

function renderHr(width: number, theme: Theme): MdLine[] {
  const style = mutedStyle(theme);
  return [[{ text: '─'.repeat(Math.max(1, width)), style }]];
}

function renderBlock(node: MdNode, width: number, theme: Theme): MdLine[] {
  switch (node.type) {
    case 'code':
      return renderCode(node, width, theme);
    case 'heading':
      return renderHeading(node, width, theme);
    case 'list':
      return renderList(node, width, theme);
    case 'quote':
      return renderQuote(node, width, theme);
    case 'table':
      return renderTable(node, width, theme);
    case 'hr':
      return renderHr(width, theme);
    case 'paragraph':
    default:
      return renderParagraph(node, width, theme);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render a list of markdown nodes to styled, wrapped lines.
 *
 * Blocks are separated by a single blank line. `width` is the available
 * column count; lines never exceed it (wide characters count as two columns).
 */
export function renderMarkdown(nodes: MdNode[], width: number, theme: Theme): MdLine[] {
  const w = Math.max(1, Math.floor(width));
  const out: MdLine[] = [];
  let first = true;
  for (const node of nodes) {
    const block = renderBlock(node, w, theme);
    if (block.length === 0) continue;
    if (!first) out.push([]);
    out.push(...block);
    first = false;
  }
  return out;
}

/** Flatten rendered lines to plain text (used by tests and copy-to-clipboard). */
export function linesToText(lines: MdLine[]): string {
  return lines.map((l) => l.map((s) => s.text).join('')).join('\n');
}
