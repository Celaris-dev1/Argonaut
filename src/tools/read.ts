/**
 * read tool — §2
 *
 * Reads a file (or directory listing) for the model.
 *  - text files are paginated: 2000 lines / 50 KiB per page
 *  - `offset`/`limit` select a line window, `pages` selects a page window
 *  - directories produce a deterministic listing
 *  - images and PDFs (<= 20 MiB) are returned as attachment parts
 *  - `.ipynb` notebooks are rendered as markdown/code cells with outputs
 *  - the content hash is recorded in the SessionStore read-set (used by edit/write)
 *  - paths are resolved literally: no shell expansion, no globbing
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toSlashes } from '../lib/paths.ts';

import { ArgoError, Codes } from '../core/errors';
import type { FilePart, ImagePart, ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

/** Maximum number of lines returned in a single page. */
const MAX_PAGE_LINES = 2000;
/** Maximum number of bytes returned in a single page. */
const MAX_PAGE_BYTES = 50 * 1024;
/** Maximum size of an inline attachment (image / PDF). */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Maximum number of directory entries rendered. */
const MAX_DIR_ENTRIES = 1000;
/** How many leading bytes are inspected for binary detection. */
const BINARY_SNIFF_BYTES = 8192;

export interface ReadInput {
  path: string;
  offset?: number;
  limit?: number;
  pages?: number | string | number[];
}

interface Page {
  lines: string[];
  startLine: number;
  endLine: number;
  truncated: boolean;
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

const TEXT_MIME: Record<string, string> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.jsonc': 'application/json',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/css',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.toml': 'text/toml',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.sh': 'text/x-shellscript',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.java': 'text/x-java',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.sql': 'text/x-sql',
  '.csv': 'text/csv',
  '.lock': 'text/plain',
};

function mimeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return IMAGE_MIME[ext] ?? TEXT_MIME[ext] ?? 'text/plain';
}

function isImage(file: string): boolean {
  return path.extname(file).toLowerCase() in IMAGE_MIME;
}

function isPdf(file: string): boolean {
  return path.extname(file).toLowerCase() === '.pdf';
}

function isNotebook(file: string): boolean {
  return path.extname(file).toLowerCase() === '.ipynb';
}

/**
 * Resolve a model-supplied path without invoking a shell.
 * Only `~` is expanded; `$VAR`, globs and quotes are treated literally.
 */
function resolvePath(cwd: string, raw: string): string {
  let p = raw;
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(cwd, p);
}

function displayPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return toSlashes(rel);
  return abs;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function splitLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

function looksBinary(buf: Uint8Array): boolean {
  const end = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
  return false;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function assertNotAborted(ctx: ToolCtx): void {
  if (ctx.signal?.aborted) throw new ArgoError(Codes.Abort, 'read aborted');
}

/** Parse `pages` into an inclusive 1-based page range. */
function parsePages(pages: ReadInput['pages']): { start: number; end: number } | null {
  if (pages === undefined || pages === null) return null;
  if (typeof pages === 'number') {
    if (!Number.isFinite(pages) || pages < 1) return null;
    const p = Math.floor(pages);
    return { start: p, end: p };
  }
  if (Array.isArray(pages)) {
    const nums = pages.filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 1);
    if (nums.length === 0) return null;
    const start = Math.floor(Math.min(...nums));
    const end = Math.floor(Math.max(...nums));
    return { start, end };
  }
  const m = /^\s*(\d+)\s*(?:[-–:]\s*(\d+))?\s*$/.exec(String(pages));
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (start < 1) return null;
  return { start, end: Math.max(start, end) };
}

function paginate(lines: string[], startLine: number, maxLines: number, maxBytes: number): Page {
  const out: string[] = [];
  let bytes = 0;
  let idx = startLine - 1;
  let truncated = false;

  while (idx < lines.length) {
    if (out.length >= maxLines) {
      truncated = idx < lines.length;
      break;
    }
    const line = lines[idx]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + lineBytes > maxBytes) {
      if (out.length === 0) {
        // A single line larger than a whole page: hard-truncate it.
        const cut = Buffer.from(line, 'utf8').subarray(0, Math.max(0, maxBytes - 32)).toString('utf8');
        out.push(`${cut}…[line truncated]`);
        idx++;
        truncated = true; // content was elided even if this was the last line
      } else {
        truncated = idx < lines.length;
      }
      break;
    }
    out.push(line);
    bytes += lineBytes;
    idx++;
  }

  return {
    lines: out,
    startLine,
    endLine: out.length === 0 ? startLine - 1 : startLine + out.length - 1,
    truncated,
  };
}

function renderPage(display: string, mime: string, totalLines: number, totalBytes: number, page: Page): string {
  const totalPages = Math.max(1, Math.ceil(totalLines / MAX_PAGE_LINES));
  const currentPage = Math.floor((page.startLine - 1) / MAX_PAGE_LINES) + 1;
  const header = [
    `${display} — ${mime}, ${totalLines} line${totalLines === 1 ? '' : 's'}, ${formatBytes(totalBytes)}`,
    `showing lines ${page.startLine}-${page.endLine} of ${totalLines} (page ${currentPage} of ${totalPages})`,
  ];
  if (page.truncated) header.push('(output truncated — use offset/limit or pages to continue)');
  const body = page.lines.map((line, i) => `${page.startLine + i}| ${line}`);
  return [...header, ...body].join('\n');
}

async function readDirectory(abs: string, display: string): Promise<ToolOutput> {
  const entries = await fs.readdir(abs, { withFileTypes: true });
  const rows: Array<{ kind: string; name: string; size: number }> = [];

  for (const entry of entries) {
    let kind = 'f';
    let size = 0;
    if (entry.isDirectory()) kind = 'd';
    else if (entry.isSymbolicLink()) kind = 'l';
    else if (!entry.isFile()) kind = 'o';
    try {
      const st = await fs.lstat(path.join(abs, entry.name));
      size = st.size;
      if (st.isDirectory()) kind = 'd';
      else if (st.isSymbolicLink()) kind = 'l';
    } catch {
      // Entry vanished between readdir and lstat — keep the dirent-derived kind.
    }
    rows.push({ kind, name: entry.name, size });
  }

  rows.sort((a, b) => {
    const aDir = a.kind === 'd' ? 0 : 1;
    const bDir = b.kind === 'd' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const shown = rows.slice(0, MAX_DIR_ENTRIES);
  const lines = [`${display}/ — directory, ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}`];
  for (const row of shown) {
    if (row.kind === 'd') lines.push(`d ${row.name}/`);
    else if (row.kind === 'l') lines.push(`l ${row.name}`);
    else lines.push(`${row.kind} ${formatBytes(row.size).padStart(9)} ${row.name}`);
  }
  if (rows.length > shown.length) {
    lines.push(`… ${rows.length - shown.length} more entries not shown`);
  }
  return { text: lines.join('\n'), truncated: rows.length > shown.length };
}

interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
  outputs?: Array<Record<string, unknown>>;
}

function cellSource(source: string | string[] | undefined): string {
  if (Array.isArray(source)) return source.join('');
  return source ?? '';
}

function renderNotebook(raw: string, display: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ArgoError(Codes.ToolFailed, `invalid notebook JSON: ${display}`, err);
  }
  const cells = (parsed as { cells?: NotebookCell[] }).cells;
  if (!Array.isArray(cells)) {
    throw new ArgoError(Codes.ToolFailed, `notebook has no cells array: ${display}`);
  }

  const out: string[] = [`${display} — notebook, ${cells.length} cell${cells.length === 1 ? '' : 's'}`];
  cells.forEach((cell, i) => {
    const kind = cell.cell_type === 'code' ? 'code' : cell.cell_type === 'markdown' ? 'markdown' : cell.cell_type ?? 'unknown';
    out.push('', `## Cell ${i + 1} [${kind}]`);
    const src = cellSource(cell.source).replace(/\s+$/, '');
    out.push(src.length > 0 ? src : '(empty)');

    if (kind === 'code' && Array.isArray(cell.outputs) && cell.outputs.length > 0) {
      out.push('', '### Output');
      for (const output of cell.outputs) {
        const type = String(output['output_type'] ?? '');
        if (type === 'stream') {
          out.push(cellSource(output['text'] as string | string[] | undefined).replace(/\s+$/, ''));
        } else if (type === 'error') {
          const ename = String(output['ename'] ?? 'Error');
          const evalue = String(output['evalue'] ?? '');
          out.push(`${ename}: ${evalue}`.trim());
        } else if (type === 'execute_result' || type === 'display_data') {
          const data = (output['data'] ?? {}) as Record<string, unknown>;
          const text = data['text/plain'] ?? data['text/markdown'];
          if (text !== undefined) out.push(cellSource(text as string | string[]).replace(/\s+$/, ''));
          else out.push(`(${Object.keys(data).join(', ') || 'no data'})`);
        }
      }
    }
  });
  return out.join('\n');
}

async function readFileTool(input: ReadInput, ctx: ToolCtx): Promise<ToolOutput> {
  if (!input || typeof input.path !== 'string' || input.path.trim() === '') {
    throw new ArgoError(Codes.ToolFailed, 'read: `path` is required');
  }
  assertNotAborted(ctx);

  const abs = resolvePath(ctx.cwd, input.path);
  const display = displayPath(ctx.cwd, abs);

  let stat;
  try {
    stat = await fs.stat(abs);
  } catch (err) {
    throw new ArgoError(Codes.ToolFailed, `read: cannot access ${display}`, err);
  }

  if (stat.isDirectory()) {
    return readDirectory(abs, display);
  }
  if (!stat.isFile()) {
    throw new ArgoError(Codes.ToolFailed, `read: ${display} is not a regular file`);
  }

  const data = new Uint8Array(await fs.readFile(abs));
  assertNotAborted(ctx);

  const hash = sha256(data);
  await ctx.sessions.markRead(ctx.sessionId, abs, hash);

  // --- binary attachments -------------------------------------------------
  if (isImage(abs) || isPdf(abs)) {
    const mime = isPdf(abs) ? 'application/pdf' : mimeFor(abs);
    const header = `${display} — ${mime}, ${formatBytes(data.byteLength)}`;
    if (data.byteLength > MAX_ATTACHMENT_BYTES) {
      return {
        text: `${header}\n(file exceeds the 20 MiB attachment limit; contents not attached)`,
        truncated: true,
      };
    }
    const attachment: ImagePart | FilePart = isPdf(abs)
      ? { type: 'file', path: abs, mime, data }
      : { type: 'image', mime, data };
    const pageRange = parsePages(input.pages);
    const suffix = pageRange ? `\npages requested: ${pageRange.start}-${pageRange.end}` : '';
    return { text: `${header}${suffix}`, attachments: [attachment] };
  }

  // --- notebooks ----------------------------------------------------------
  if (isNotebook(abs)) {
    const text = renderNotebook(Buffer.from(data).toString('utf8'), display);
    return { text };
  }

  // --- binary files -------------------------------------------------------
  if (looksBinary(data)) {
    return { text: `${display} — binary file, ${formatBytes(data.byteLength)} (contents not shown)` };
  }

  // --- text files ---------------------------------------------------------
  const content = Buffer.from(data).toString('utf8');
  const lines = splitLines(content);
  const totalLines = lines.length;

  let startLine = 1;
  let maxLines = MAX_PAGE_LINES;

  const pageRange = parsePages(input.pages);
  if (pageRange) {
    startLine = (pageRange.start - 1) * MAX_PAGE_LINES + 1;
    maxLines = (pageRange.end - pageRange.start + 1) * MAX_PAGE_LINES;
  } else {
    if (typeof input.offset === 'number' && Number.isFinite(input.offset)) {
      startLine = Math.max(1, Math.floor(input.offset));
    }
    if (typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0) {
      maxLines = Math.min(Math.floor(input.limit), MAX_PAGE_LINES);
    }
  }

  if (totalLines === 0) {
    return { text: `${display} — ${mimeFor(abs)}, empty file` };
  }
  if (startLine > totalLines) {
    return {
      text: `${display} — ${totalLines} line${totalLines === 1 ? '' : 's'}; offset ${startLine} is past the end of the file`,
      truncated: false,
    };
  }

  const page = paginate(lines, startLine, maxLines, MAX_PAGE_BYTES);
  return {
    text: renderPage(display, mimeFor(abs), totalLines, data.byteLength, page),
    truncated: page.truncated,
  };
}

export const readTool: Tool<ReadInput> = {
  name: 'read',
  description:
    'Read a file from the workspace. For a long file, find the place with grep first and read only the lines around it with offset and limit. Text files are returned with line numbers in pages of up to 2000 lines / 50 KiB; use offset/limit or pages to continue. Directories return a listing. Images and PDFs (<= 20 MiB) are attached. Jupyter notebooks are rendered cell by cell.',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path to the file or directory. Relative paths resolve against the workspace root; no shell expansion is performed.',
      },
      offset: {
        type: 'number',
        description: '1-based line number to start reading from.',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of lines to return (capped at 2000).',
      },
      pages: {
        type: 'string',
        description: 'Page selector for paginated output, e.g. "2" or "1-3". Each page is 2000 lines.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  execute: readFileTool,
};

export default readTool;
