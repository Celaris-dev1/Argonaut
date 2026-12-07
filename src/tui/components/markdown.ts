// markdown — turns a model reply into styled, wrapped terminal lines.
//
// Handles what replies actually contain: headings, paragraphs, bullet and
// numbered lists, fenced code (framed, with a language label), quotes, tables
// (aligned columns) and inline **bold**, *italic* and `code`. Wrapping keeps
// inline styles and hangs list items under their text.

import type { Span, Style, Theme } from './timeline.ts';

export type Line = Span[];

function col(theme: Theme, key: string): string {
  return theme.colors[key] ?? theme.colors.fg ?? '#e6e6e6';
}

/** Split inline markup into styled runs. */
export function inline(text: string, base: Style, theme: Theme): Span[] {
  const out: Span[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|(?<![\w*])\*[^*\s][^*]*\*(?!\w))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), style: base });
    const t = m[0];
    if (t.startsWith('`')) out.push({ text: t.slice(1, -1), style: { ...base, fg: col(theme, 'accent') } });
    else if (t.startsWith('**') || t.startsWith('__')) out.push({ text: t.slice(2, -2), style: { ...base, bold: true } });
    else out.push({ text: t.slice(1, -1), style: { ...base, italic: true } });
    last = m.index + t.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), style: base });
  return out;
}

/** Wrap styled runs to `width`, prefixing the first line and indenting the rest. */
export function wrapSpans(spans: Span[], width: number, first: Span[] = [], rest: Span[] = first.map((s) => ({ text: ' '.repeat(s.text.length), style: {} }))): Line[] {
  const lead = (l: Span[]) => l.reduce((a, s) => a + s.text.length, 0);
  const lines: Line[] = [];
  let cur: Span[] = [...first];
  let curW = lead(first);
  let room = Math.max(4, width);
  const push = () => {
    // drop trailing spaces
    while (cur.length && /^\s+$/.test(cur[cur.length - 1]!.text) && cur.length > first.length) cur.pop();
    lines.push(cur);
    cur = [...rest];
    curW = lead(rest);
  };
  for (const span of spans) {
    for (const piece of span.text.split(/(\s+)/)) {
      if (!piece) continue;
      const isSpace = /^\s+$/.test(piece);
      if (curW + piece.length > room && !isSpace && curW > lead(lines.length ? rest : first)) push();
      if (isSpace && curW === lead(lines.length ? rest : first)) continue;
      let p = piece;
      while (curW + p.length > room && p.length > 0) {
        const take = Math.max(1, room - curW);
        cur.push({ text: p.slice(0, take), style: span.style });
        p = p.slice(take);
        push();
      }
      if (p) {
        cur.push({ text: p, style: span.style });
        curW += p.length;
      }
    }
  }
  if (cur.length > rest.length || lines.length === 0) push();
  return lines;
}

/** Render markdown to lines no wider than `width`. */
export function renderMarkdown(src: string, width: number, theme: Theme): Line[] {
  const out: Line[] = [];
  const fg = col(theme, 'fg');
  const muted = col(theme, 'muted');
  const lines = src.replace(/\r/g, '').split('\n');
  let i = 0;
  let blank = false;
  const gap = () => {
    if (out.length && !blank) out.push([]);
    blank = true;
  };
  const emit = (ls: Line[]) => {
    out.push(...ls);
    blank = false;
  };

  while (i < lines.length) {
    const line = lines[i]!;

    // fenced code
    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line);
    if (fence) {
      const lang = fence[2] || '';
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++;
      gap();
      const bg = col(theme, 'codeBg');
      const inner = Math.max(4, width - 2);
      if (lang) out.push([{ text: ' ' + lang, style: { fg: muted, italic: true } }]);
      for (const b of body.length ? body : ['']) {
        const t = b.replace(/\t/g, '  ');
        const shown = t.length > inner ? t.slice(0, inner - 1) + '…' : t;
        out.push([{ text: ' ' + shown.padEnd(inner) + ' ', style: { fg, bg } }]);
      }
      blank = false;
      gap();
      continue;
    }

    if (!line.trim()) {
      gap();
      i++;
      continue;
    }

    // heading
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      gap();
      const depth = h[1]!.length;
      const style: Style = depth <= 2 ? { fg: col(theme, 'accent'), bold: true } : { fg, bold: true };
      emit(wrapSpans(inline(h[2]!.replace(/\s*#+\s*$/, ''), style, theme), width));
      i++;
      continue;
    }

    // rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      gap();
      emit([[{ text: '─'.repeat(Math.min(width, 40)), style: { fg: col(theme, 'border') } }]]);
      gap();
      i++;
      continue;
    }

    // table
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      const rows: string[][] = [];
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
      rows.push(cells(line));
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      const n = Math.max(...rows.map((r) => r.length));
      const plain = (s: string) => s.replace(/\*\*|__|`/g, '');
      const widths = Array.from({ length: n }, (_, k) => Math.max(...rows.map((r) => plain(r[k] ?? '').length)));
      const total = widths.reduce((a, b) => a + b, 0) + (n - 1) * 3;
      const scale = total > width ? width / total : 1;
      const w2 = widths.map((x) => Math.max(3, Math.floor(x * scale)));
      gap();
      rows.forEach((r, ri) => {
        const spans: Span[] = [];
        r.forEach((cell, k) => {
          if (k > 0) spans.push({ text: ' │ ', style: { fg: col(theme, 'border') } });
          const p = plain(cell);
          const t = p.length > w2[k]! ? p.slice(0, w2[k]! - 1) + '…' : p.padEnd(w2[k]!);
          spans.push({ text: t, style: ri === 0 ? { fg, bold: true } : { fg } });
        });
        out.push(spans);
        if (ri === 0) out.push([{ text: w2.map((x) => '─'.repeat(x)).join('─┼─'), style: { fg: col(theme, 'border') } }]);
      });
      blank = false;
      continue;
    }

    // quote
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ''));
      gap();
      const bar: Span[] = [{ text: '▎ ', style: { fg: col(theme, 'border') } }];
      emit(wrapSpans(inline(body.join(' '), { fg: muted, italic: true }, theme), width, bar, bar));
      continue;
    }

    // list item
    const li = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (li) {
      if (blank === false && out.length && !isListLine(lines[i - 1])) gap();
      const depth = Math.floor(li[1]!.replace(/\t/g, '  ').length / 2);
      const indent = '  '.repeat(depth);
      const marker = /\d/.test(li[2]!) ? li[2]!.replace(')', '.') : depth % 2 ? '◦' : '•';
      const check = li[3] ? (/x/i.test(li[3]) ? '☑ ' : '☐ ') : '';
      let text = li[4]!;
      i++;
      // continuation lines
      while (i < lines.length && lines[i]!.trim() && /^\s{2,}\S/.test(lines[i]!) && !isListLine(lines[i])) text += ' ' + lines[i++]!.trim();
      const first: Span[] = [{ text: indent + marker + ' ' + check, style: { fg: muted } }];
      emit(wrapSpans(inline(text, { fg }, theme), width, first));
      continue;
    }

    // paragraph
    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i]!.trim() && !isBlockStart(lines[i]!, lines[i + 1])) para.push(lines[i++]!.trim());
    gap();
    emit(wrapSpans(inline(para.join(' '), { fg }, theme), width));
  }
  while (out.length && out[out.length - 1]!.length === 0) out.pop();
  return out;
}

function isListLine(l: string | undefined): boolean {
  return l !== undefined && /^(\s*)([-*+]|\d+[.)])\s+/.test(l);
}

function isBlockStart(l: string, next: string | undefined): boolean {
  return (
    /^\s*(```|~~~)/.test(l) ||
    /^#{1,6}\s/.test(l) ||
    /^\s*>/.test(l) ||
    isListLine(l) ||
    (/^\s*\|.*\|\s*$/.test(l) && next !== undefined && /^\s*\|?\s*:?-{2,}/.test(next))
  );
}
