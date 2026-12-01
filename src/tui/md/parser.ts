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
const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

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

  /** Feed a chunk; returns nodes for blocks that completed during this chunk. */
  push(chunk: string): MdNode[] {
    this.buf += chunk;
    const out: MdNode[] = [];
    // Only process up to the last newline; keep the trailing partial line buffered.
    let nl = this.buf.lastIndexOf('\n');
    if (nl === -1) return out;
    const processable = this.buf.slice(0, nl + 1);
    this.buf = this.buf.slice(nl + 1);
    for (const line of processable.split('\n')) {
      if (line === '') continue; // split yields trailing '' after final \n
      this.handleLine(line, out);
    }
    return out;
  }

  /** Flush any open block(s) and trailing buffered text. */
  flush(): MdNode[] {
    const out: MdNode[] = [];
    if (this.inCode) {
      out.push({ type: 'code', lang: this.codeLang || undefined, text: this.codeLines.join('\n') });
      this.inCode = false;
      this.codeLang = '';
      this.codeLines = [];
    }
    if (this.inList) {
      out.push(this.finishList());
    }
    if (this.inQuote) {
      out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
      this.inQuote = false;
      this.quoteLines = [];
    }
    if (this.inTable) {
      out.push(this.finishTable());
    }
    if (this.paraLines.length) {
      out.push({ type: 'paragraph', text: this.paraLines.join('\n') });
      this.paraLines = [];
    }
    if (this.buf.trim()) {
      out.push({ type: 'paragraph', text: this.buf });
      this.buf = '';
    }
    return out;
  }

  private closeParagraph(out: MdNode[]): void {
    if (this.paraLines.length) {
      out.push({ type: 'paragraph', text: this.paraLines.join('\n') });
      this.paraLines = [];
    }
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
    return node;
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
        this.closeParagraph(out);
        if (this.inList) out.push(this.finishList());
        if (this.inQuote) {
          out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
          this.inQuote = false;
          this.quoteLines = [];
        }
        if (this.inTable) out.push(this.finishTable());
        this.inCode = true;
        this.codeLang = fence[2] || '';
      }
      return;
    }
    if (this.inCode) {
      this.codeLines.push(line);
      return;
    }

    // blank line closes paragraph / list / quote / table
    if (line.trim() === '') {
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inQuote) {
        out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
        this.inQuote = false;
        this.quoteLines = [];
      }
      if (this.inTable) out.push(this.finishTable());
      return;
    }

    // heading
    const h = line.match(HEADING_RE);
    if (h) {
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inQuote) {
        out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
        this.inQuote = false;
        this.quoteLines = [];
      }
      if (this.inTable) out.push(this.finishTable());
      out.push({ type: 'heading', depth: h[1].length, text: h[2].trim() });
      return;
    }

    // hr
    if (HR_RE.test(line.trim())) {
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inQuote) {
        out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
        this.inQuote = false;
        this.quoteLines = [];
      }
      if (this.inTable) out.push(this.finishTable());
      out.push({ type: 'hr' });
      return;
    }

    // table
    if (line.includes('|')) {
      if (this.inTable) {
        if (isTableDivider(line)) return; // separator row: skip
        this.tableRows.push(splitRow(line));
        return;
      }
      // possible table start: current line + divider on next line unknown yet.
      // Buffer: treat as paragraph continuation candidate; we peek by holding it.
      // Simplest robust approach: start table tentatively; if next line isn't a
      // divider, flush as paragraph.
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inQuote) {
        out.push({ type: 'quote', children: [{ type: 'paragraph', text: this.quoteLines.join('\n') }] });
        this.inQuote = false;
        this.quoteLines = [];
      }
      this.inTable = true;
      this.tableRows = [splitRow(line)];
      this.pendingTableHeader = true;
      return;
    }

    // list
    const li = line.match(LIST_RE);
    if (li) {
      this.closeParagraph(out);
      if (this.inTable) {
        if (this.pendingTableHeader) {
          // wasn't a table after all
          this.inTable = false;
          const header = this.tableRows[0];
          this.tableRows = [];
          out.push({ type: 'paragraph', text: header.join(' | ') });
        } else {
          out.push(this.finishTable());
        }
      }
      if (this.inQuote) {
        // list inside quote: append to quote text
        this.quoteLines.push(line.replace(/^\s*>\s?/, ''));
        return;
      }
      const depth = Math.floor((li[1].length || 0) / 2);
      if (!this.inList) {
        this.inList = true;
        this.listDepth = depth;
        this.listItems = [li[3]];
      } else if (depth > this.listDepth) {
        // nested: append indented content to previous item (flat model)
        this.listItems[this.listItems.length - 1] += '\n' + '  '.repeat(depth - this.listDepth) + li[3];
      } else {
        this.listItems.push(li[3]);
        this.listDepth = depth;
      }
      return;
    }

    // quote
    if (/^\s*>/.test(line)) {
      this.closeParagraph(out);
      if (this.inList) out.push(this.finishList());
      if (this.inTable) {
        if (this.pendingTableHeader) {
          this.inTable = false;
          const header = this.tableRows[0];
          this.tableRows = [];
          out.push({ type: 'paragraph', text: header.join(' | ') });
        } else out.push(this.finishTable());
      }
      this.inQuote = true;
      this.quoteLines.push(line.replace(/^\s*>\s?/, ''));
      return;
    }

    // continuation inside quote
    if (this.inQuote) {
      this.quoteLines.push(line.trim());
      return;
    }

    // table continuation check: if we opened a tentative table and this line
    // has no '|', the "table" was actually a paragraph line containing '|'.
    if (this.inTable) {
      if (this.pendingTableHeader) {
        this.inTable = false;
        const header = this.tableRows[0];
        this.tableRows = [];
        out.push({ type: 'paragraph', text: header.join(' | ') });
        this.pendingTableHeader = false;
        this.paraLines.push(line.trim());
        return;
      }
      this.tableRows.push([line.trim()]);
      return;
    }

    // paragraph text (lazy continuation)
    this.paraLines.push(line.trim());
  }

  private pendingTableHeader = false;
}

export function parseMarkdown(src: string): MdNode[] {
  const p = new StreamingMdParser();
  const out = p.push(src);
  return out.concat(p.flush());
}
