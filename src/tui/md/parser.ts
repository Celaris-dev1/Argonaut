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
  private paraLines: string[] = [];
  private pendingTableHeader = false;

  /** Feed a chunk; returns nodes for blocks that completed during this chunk. */
  push(chunk: string): MdNode[] {
    this.buf += chunk;
    const out: MdNode[] = [];
    const nl = this.buf.lastIndexOf('\n');
    if (nl === -1) return out;
    const processable = this.buf.slice(0, nl + 1);
    this.buf = this.buf.slice(nl + 1);
    for (const line of processable.split('\n')) {
      if (line === '') continue; // trailing '' after final \n
      this.handleLine(line, out);
    }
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
    if (this.inList) out.push(this.finishList());
    if (this.inQuote) out.push(this.finishQuote());
    if (this.inTable) out.push(this.finishTable());
    if (this.paraLines.length) {
      out.push({ type: 'paragraph', text: this.paraLines.join('\n') });
      this.paraLines = [];
    }
    return out;
  }

  private closeParagraph(out: MdNode[]): void {
    if (this.paraLines.length) {
      out.push({ type: 'paragraph', text: this.paraLines.join('\n') });
      this.paraLines = [];
    }
  }

  private finishQuote(): MdNode {
    const node: MdNode = { type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] };
    this.inQuote = false;
    this.quoteLines = [];
    return node;
  }

  private finishList(): MdNode {
    const node: MdNode = { type: 'list', children: this.listItems.map((t) => ({ type: 'paragraph' as MdNodeType, text: t })) };
    if (this.listDepth > 0) node.depth = this.listDepth;
    this.inList = false;
    this.listItems = [];
    this.listDepth = 0;
    return node;
  }

  private finishTable(): MdNode {
    const node: MdNode = { type: 'table', children: this.tableRows.map((cells) => ({ type: 'paragraph' as MdNodeType, text: cells.join(' | ') })) };
    this.inTable = false;
    this.tableRows = [];
    this.pendingTableHeader = false;
    return node;
  }

  /** A tentative table turned out to be plain text; recover the header line. */
  private abortTentativeTable(out: MdNode[]): void {
    const header = this.tableRows[0];
    this.inTable = false;
    this.tableRows = [];
    this.pendingTableHeader = false;
    out.push({ type: 'paragraph', text: header.join(' | ') });
  }

  private closeAllBlocks(out: MdNode[]): void {
    this.closeParagraph(out);
    if (this.inList) out.push(this.finishList());
    if (this.inQuote) out.push(this.finishQuote());
    if (this.inTable) {
      if (this.pendingTableHeader) this.abortTentativeTable(out);
      else out.push(this.finishTable());
    }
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
      out.push({ type: 'heading', depth: h[1].length, text: h[2].trim() });
      return;
    }

    // hr
    if (HR_RE.test(line.trim())) {
      this.closeAllBlocks(out);
      out.push({ type: 'hr' });
      return;
    }

    // table rows
    if (line.includes('|')) {
      if (this.inTable) {
        if (isTableDivider(line)) {
          this.pendingTableHeader = false;
          return;
        }
        this.tableRows.push(splitRow(line));
        return;
      }
      // tentative table start; confirmed only when the next line is a divider
      this.closeAllBlocks(out);
      this.inTable = true;
      this.pendingTableHeader = true;
      this.tableRows = [splitRow(line)];
      return;
    }

    // list items
    const li = line.match(LIST_RE);
    if (li) {
      this.closeParagraph(out);
      if (this.inTable) {
        if (this.pendingTableHeader) this.abortTentativeTable(out);
        else out.push(this.finishTable());
      }
      if (this.inQuote) {
        this.quoteLines.push(line.replace(/^\s*>\s?/, ''));
        return;
      }
      const depth = Math.floor((li[1]?.length ?? 0) / 2);
      if (!this.inList) {
        this.inList = true;
        this.listDepth = depth;
        this.listItems = [li[3]];
      } else if (depth > this.listDepth) {
        this.listItems[this.listItems.length - 1] += '\n' + '  '.repeat(depth - this.listDepth) + li[3];
      } else {
        this.listItems.push(li[3]);
        this.listDepth = depth;
      }
      return;
    }

    // blockquote
    if (/^\s*>/.test(line)) {
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inTable) {
        if (this.pendingTableHeader) this.abortTentativeTable(out);
        else out.push(this.finishTable());
      }
      this.inQuote = true;
      this.quoteLines.push(line.replace(/^\s*>\s?/, ''));
      return;
    }

    // lazy continuation inside a quote
    if (this.inQuote) {
      this.quoteLines.push(line.trim());
      return;
    }

    // non-| line while a tentative table is open: it was just a paragraph
    if (this.inTable) {
      if (this.pendingTableHeader) {
        this.abortTentativeTable(out);
        this.paraLines.push(line.trim());
        return;
      }
      this.tableRows.push([line.trim()]);
      return;
    }

    // paragraph text (lazy continuation)
    this.paraLines.push(line.trim());
  }
}

export function parseMarkdown(src: string): MdNode[] {
  const p = new StreamingMdParser();
  const out = p.push(src);
  return out.concat(p.flush());
}
