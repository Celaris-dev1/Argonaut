// Streaming markdown parser for the Argonaut TUI.
// Robust to partial chunks: push() may be called with arbitrary fragments
// (e.g. single tokens from a streaming LLM) and emits completed blocks.

export type MdNodeType = 'paragraph' | 'code' | 'heading' | 'list' | 'quote' | 'hr' | 'table';

export interface MdNode {
  type: MdNodeType;
  text?: string;
  lang?: string;
  children?: MdNode[];
  depth?: number;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_DIVIDER_RE = /^\s*\|?(\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/;

function isTableDivider(line: string): boolean {
  return line.includes('|') && TABLE_DIVIDER_RE.test(line);
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

export class StreamingMdParser {
  private buf = '';
  private inCode = false;
  private codeLang = '';
  private codeLines: string[] = [];
  private inList = false;
  private listDepth = 0;
  private listItems: string[] = [];
  private inQuote = false;
  private quoteLines: string[] = [];
  private inTable = false;
  private tableRows: string[][] = [];
  private tableRawHeader = '';
  private pendingTableHeader = false; // header seen, divider not yet seen
  private paraLines: string[] = [];

  /** Feed a chunk; returns nodes for blocks that completed during this chunk. */
  push(chunk: string): MdNode[] {
    this.buf += chunk;
    const out: MdNode[] = [];
    const nl = this.buf.lastIndexOf('\n');
    if (nl === -1) return out;
    const processable = this.buf.slice(0, nl);
    this.buf = this.buf.slice(nl + 1);
    for (const line of processable.split('\n')) this.handleLine(line, out);
    return out;
  }

  /** Flush any open block(s) and trailing buffered text. */
  flush(): MdNode[] {
    const out: MdNode[] = [];
    // Treat any remaining buffered text as a final (newline-less) line so that
    // e.g. a closing fence at EOF is still recognized.
    if (this.buf.length > 0) {
      const tail = this.buf;
      this.buf = '';
      this.handleLine(tail, out);
    }
    if (this.inCode) {
      out.push({ type: 'code', lang: this.codeLang || undefined, text: this.codeLines.join('\n') });
      this.inCode = false;
      this.codeLang = '';
      this.codeLines = [];
    }
    this.closeAllBlocks(out);
    return out;
  }

  private closeParagraph(out: MdNode[]): void {
    if (this.paraLines.length) {
      out.push({ type: 'paragraph', text: this.paraLines.join('\n') });
      this.paraLines = [];
    }
  }

  private finishQuote(out: MdNode[]): void {
    out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
    this.inQuote = false;
    this.quoteLines = [];
  }

  private finishList(out: MdNode[]): void {
    const node: MdNode = { type: 'list', children: this.listItems.map((t) => ({ type: 'paragraph' as const, text: t })) };
    if (this.listDepth > 0) node.depth = this.listDepth;
    out.push(node);
    this.inList = false;
    this.listItems = [];
    this.listDepth = 0;
  }

  private finishTable(out: MdNode[]): void {
    out.push({ type: 'table', children: this.tableRows.map((cells) => ({ type: 'paragraph' as const, text: cells.join(' | ') })) });
    this.inTable = false;
    this.tableRows = [];
    this.pendingTableHeader = false;
  }

  /**
   * Ends the open table. A table whose divider never arrived was only text:
   * its raw header line joins the paragraph stream instead.
   */
  private endTable(out: MdNode[]): void {
    if (!this.inTable) return;
    if (this.pendingTableHeader) {
      this.paraLines.push(this.tableRawHeader.trim());
      this.inTable = false;
      this.tableRows = [];
      this.pendingTableHeader = false;
    } else {
      this.finishTable(out);
    }
  }

  private closeAllBlocks(out: MdNode[]): void {
    this.endTable(out);
    this.closeParagraph(out);
    if (this.inList) this.finishList(out);
    if (this.inQuote) this.finishQuote(out);
  }

  private handleLine(line: string, out: MdNode[]): void {
    // fenced code
    const fence = line.match(/^\s*(```|~~~)\s*(\S*)/);
    if (fence) {
      if (this.inCode) {
        out.push({ type: 'code', lang: this.codeLang || undefined, text: this.codeLines.join('\n') });
        this.inCode = false;
        this.codeLang = '';
        this.codeLines = [];
      } else {
        this.closeAllBlocks(out);
        this.inCode = true;
        this.codeLang = fence[2] || '';
      }
      return;
    }
    if (this.inCode) {
      this.codeLines.push(line);
      return;
    }

    // blank line closes open blocks
    if (line.trim() === '') {
      this.closeAllBlocks(out);
      return;
    }

    // heading
    const h = line.match(HEADING_RE);
    if (h) {
      this.closeAllBlocks(out);
      out.push({ type: 'heading', depth: (h[1] ?? '').length, text: (h[2] ?? '').trim() });
      return;
    }

    // hr
    if (HR_RE.test(line.trim())) {
      this.closeAllBlocks(out);
      out.push({ type: 'hr' });
      return;
    }

    // blockquote: consecutive '>' lines; any other line ends the quote
    if (/^\s*>/.test(line)) {
      this.endTable(out);
      this.closeParagraph(out);
      if (this.inList) this.finishList(out);
      this.inQuote = true;
      this.quoteLines.push(line.replace(/^\s*>\s?/, ''));
      return;
    }
    if (this.inQuote) this.finishQuote(out);

    // table rows
    if (line.includes('|')) {
      if (this.inTable && this.pendingTableHeader && isTableDivider(line)) {
        this.pendingTableHeader = false;
        return;
      }
      if (this.inTable && !this.pendingTableHeader) {
        if (!isTableDivider(line)) this.tableRows.push(splitRow(line));
        return;
      }
      // tentative table start (closes whatever was open before it)
      this.closeAllBlocks(out);
      this.inTable = true;
      this.pendingTableHeader = true;
      this.tableRawHeader = line;
      this.tableRows = [splitRow(line)];
      return;
    }

    // list items
    const li = line.match(LIST_RE);
    if (li) {
      this.endTable(out);
      this.closeParagraph(out);
      const depth = Math.floor((li[1]?.length ?? 0) / 2);
      if (!this.inList) {
        this.inList = true;
        this.listDepth = depth;
        this.listItems = [li[3] ?? ''];
      } else if (depth > this.listDepth) {
        this.listItems[this.listItems.length - 1] += '\n' + '  '.repeat(depth - this.listDepth) + li[3];
      } else {
        this.listItems.push(li[3] ?? '');
        this.listDepth = depth;
      }
      return;
    }

    // paragraph text; a plain line ends an open list
    if (this.inList) this.finishList(out);
    this.endTable(out);
    this.paraLines.push(line.trim());
  }
}

export function parseMarkdown(src: string): MdNode[] {
  const p = new StreamingMdParser();
  const out = p.push(src);
  return out.concat(p.flush());
}
