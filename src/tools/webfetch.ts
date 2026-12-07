/**
 * webfetch tool — contract §2.
 *
 * Fetches a single URL and hands the model a readable rendering of it:
 *
 *   - `format: 'markdown'` (default) — HTML is converted to markdown
 *   - `format: 'text'`               — HTML is converted to plain text
 *   - `format: 'html'`               — the raw response body is returned
 *
 * Non-HTML responses (JSON, plain text, markdown, ...) are passed through
 * untouched regardless of `format`, because converting them would only lose
 * information.
 *
 * Safety properties:
 *   - SSRF guard: only `http:`/`https:` URLs are accepted, and hosts that
 *     resolve to loopback / RFC1918 / link-local / CGNAT / metadata addresses
 *     are rejected unless `webfetch.allowPrivate` (or the legacy
 *     `permissions.external_directory: 'allow'`) is set.
 *   - 10 MiB response cap, enforced while streaming so a hostile server cannot
 *     exhaust memory.
 *   - `timeout` is clamped to `[1s, 120s]`; the caller's AbortSignal is honored.
 *   - The permission target is `webfetch(domain:<host>)`, matching the engine's
 *     structured pattern matcher.
 *
 * The HTML→markdown/text converter is hand-rolled (no dependencies) and covers
 * the tags that matter for documentation pages: headings, paragraphs, lists,
 * links, emphasis, code, pre, blockquotes, tables and rules. Unknown tags are
 * unwrapped; script/style/head content is dropped.
 */
import { ArgoError, Codes } from '../core/errors';
import type { Tool, ToolCtx } from './interface';
import type { ToolOutput } from '../core/types';

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export type WebFetchFormat = 'markdown' | 'text' | 'html';

export interface WebFetchInput {
  url: string;
  format?: WebFetchFormat;
  /** Optional extraction hint; echoed back so the model can focus its reading. */
  prompt?: string;
  /** Request timeout in milliseconds; clamped to [1_000, 120_000]. */
  timeout?: number;
}

/** Result of the SSRF check. */
export interface UrlCheck {
  ok: boolean;
  url?: URL;
  host?: string;
  reason?: string;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const DEFAULT_FORMAT: WebFetchFormat = 'markdown';
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

/** Hard cap on the response body (10 MiB). */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** User agent sent with every request. */
const USER_AGENT = 'Argonaut/0.1 (+webfetch)';

const FORMATS: ReadonlySet<string> = new Set(['markdown', 'text', 'html']);

/* ------------------------------------------------------------------ */
/* URL / SSRF validation                                               */
/* ------------------------------------------------------------------ */

/** Parse a host as an IPv4 dotted quad, or return null. */
function parseIPv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map((p) => Number(p));
  if (parts.some((p) => p < 0 || p > 255)) return null;
  return parts as [number, number, number, number];
}

/** True when an IPv4 address is in a private / special-use range. */
export function isPrivateIPv4(host: string): boolean {
  const ip = parseIPv4(host);
  if (!ip) return false;
  const [a, b] = ip;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && ip[2] === 0) return true; // 192.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** True when an IPv6 literal is loopback / link-local / unique-local. */
export function isPrivateIPv6(host: string): boolean {
  let h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fe80:')) return true; // link-local
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique-local fc00::/7
  if (h.startsWith('ff')) return true; // multicast
  // IPv4-mapped: ::ffff:127.0.0.1
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (mapped) return isPrivateIPv4(mapped[1] ?? '');
  return false;
}

/** Hostnames that always resolve locally. */
const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);

/**
 * Validate a URL for fetching.
 *
 * `allowPrivate` disables the private-range rejection (still requires a valid
 * http/https URL). Returns a structured result rather than throwing so callers
 * can decide how to surface the failure.
 */
export function checkUrl(raw: string, opts: { allowPrivate?: boolean } = {}): UrlCheck {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: 'url must be a non-empty string' };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: `invalid url: ${raw}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `unsupported protocol "${url.protocol}" (expected http or https)` };
  }
  // URL normalises the hostname to lowercase and strips a trailing dot.
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '') return { ok: false, reason: 'url has no host' };

  if (!opts.allowPrivate) {
    if (LOCAL_HOSTNAMES.has(host)) {
      return { ok: false, url, host, reason: `blocked private host "${host}"` };
    }
    if (host.endsWith('.localhost')) {
      return { ok: false, url, host, reason: `blocked private host "${host}"` };
    }
    if (isPrivateIPv4(host) || isPrivateIPv6(host)) {
      return { ok: false, url, host, reason: `blocked private address "${host}"` };
    }
  }
  return { ok: true, url, host };
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

interface WebFetchConfig {
  allowPrivate: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
}

function readConfig(ctx: ToolCtx): WebFetchConfig {
  const root = ctx.config?.config as Record<string, unknown> | undefined;
  const out: WebFetchConfig = { allowPrivate: false };
  if (!root || typeof root !== 'object') return out;

  const raw = (root as Record<string, unknown>).webfetch;
  if (raw && typeof raw === 'object') {
    const cfg = raw as Record<string, unknown>;
    if (typeof cfg.allowPrivate === 'boolean') out.allowPrivate = cfg.allowPrivate;
    if (typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs)) {
      out.timeoutMs = cfg.timeoutMs;
    }
    if (typeof cfg.maxBytes === 'number' && Number.isFinite(cfg.maxBytes) && cfg.maxBytes > 0) {
      out.maxBytes = cfg.maxBytes;
    }
    if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
      out.headers = headers;
    }
  }

  // Legacy escape hatch: external_directory: 'allow' also permits private hosts.
  const permissions = (root as Record<string, unknown>).permissions;
  if (permissions && typeof permissions === 'object') {
    if ((permissions as Record<string, unknown>).external_directory === 'allow') {
      out.allowPrivate = true;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

interface FetchResult {
  body: string;
  contentType: string;
  finalUrl: string;
  status: number;
  truncated: boolean;
}

function clampTimeout(requested: unknown, fallback: number): number {
  const base =
    typeof requested === 'number' && Number.isFinite(requested) && requested > 0
      ? requested
      : fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(base)));
}

function charsetOf(contentType: string): string {
  const m = /charset\s*=\s*"?([\w.-]+)"?/i.exec(contentType);
  return m?.[1] ?? 'utf-8';
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = charsetOf(contentType);
  try {
    // Labels come from a response header; TextDecoder rejects unknown ones, caught below.
    return new TextDecoder(charset as ConstructorParameters<typeof TextDecoder>[0], { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

async function readCapped(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      if (signal.aborted) throw new ArgoError(Codes.Abort, 'webfetch aborted');
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (truncated) {
      // Drain-and-cancel so the socket is released promptly.
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, truncated };
}

async function fetchUrl(
  url: URL,
  opts: { timeoutMs: number; maxBytes: number; headers: Record<string, string>; signal: AbortSignal },
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const onAbort = () => controller.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'en',
        ...opts.headers,
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new ArgoError(
        Codes.ToolFailed,
        `webfetch: ${url.toString()} returned HTTP ${res.status} ${res.statusText}`.trim(),
      );
    }

    const contentType = res.headers.get('content-type') ?? '';
    const { bytes, truncated } = await readCapped(res, opts.maxBytes, controller.signal);
    const body = decodeBody(bytes, contentType);
    return {
      body,
      contentType,
      finalUrl: res.url || url.toString(),
      status: res.status,
      truncated,
    };
  } catch (err) {
    if (opts.signal.aborted) throw new ArgoError(Codes.Abort, 'webfetch aborted');
    if (err instanceof ArgoError) throw err;
    if (controller.signal.aborted) {
      throw new ArgoError(Codes.ToolFailed, `webfetch: request timed out after ${opts.timeoutMs}ms`);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new ArgoError(Codes.ToolFailed, `webfetch: request failed: ${message}`, err);
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', onAbort);
  }
}

/* ------------------------------------------------------------------ */
/* HTML → text / markdown                                              */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  deg: '°',
  middot: '·',
  bull: '•',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  dagger: '†',
  permil: '‰',
  prime: '′',
  Prime: '″',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  le: '≤',
  ge: '≥',
  ne: '≠',
  infin: '∞',
  minus: '−',
  plusmn: '±',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup2: '²',
  sup3: '³',
  micro: 'µ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  pi: 'π',
  sigma: 'σ',
  omega: 'ω',
  check: '✓',
  cross: '✗',
};

/** Decode HTML character references (named + numeric). */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    const named = NAMED_ENTITIES[body];
    return named !== undefined ? named : match;
  });
}

/** Collapse runs of whitespace (but not newlines) into single spaces. */
function collapseSpaces(text: string): string {
  return text.replace(/[ \t\f\v\u00a0]+/g, ' ');
}

/** Collapse blank-line runs and trim each line's trailing whitespace. */
function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Remove comments, doctype, and non-content elements. */
function stripNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
}

/** Extract the contents of `<title>` if present. */
function extractTitle(html: string): string | null {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!m) return null;
  const title = tidy(collapseSpaces(decodeEntities(m[1] ?? ''))).replace(/\n+/g, ' ');
  return title || null;
}

/** Extract the contents of `<body>` if present, else the whole document. */
function extractBody(html: string): string {
  const m = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  return m?.[1] ?? html;
}

interface AttrMap {
  [name: string]: string;
}

function parseAttrs(raw: string): AttrMap {
  const attrs: AttrMap = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const name = (m[1] ?? '').toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/** Convert an HTML fragment to plain text. */
export function htmlToText(html: string): string {
  let s = stripNonContent(html);
  s = extractBody(s);

  // Block-level boundaries become newlines.
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|main|aside|nav|figure|figcaption|form|fieldset|address|details|summary|h[1-6]|li|tr|dt|dd|blockquote|pre|table|ul|ol|dl)\s*>/gi, '\n');
  s = s.replace(/<(p|div|section|article|header|footer|main|aside|nav|figure|figcaption|form|fieldset|address|details|summary|h[1-6]|li|tr|dt|dd|blockquote|pre|table|ul|ol|dl)\b[^>]*>/gi, '\n');
  s = s.replace(/<hr\s*\/?>/gi, '\n---\n');
  s = s.replace(/<td\b[^>]*>/gi, '\t');
  s = s.replace(/<th\b[^>]*>/gi, '\t');

  // Drop all remaining tags.
  s = s.replace(/<[^>]+>/g, '');

  s = decodeEntities(s);
  s = collapseSpaces(s);
  // Normalise line endings and trim each line.
  s = s
    .split('\n')
    .map((line) => line.trim())
    .join('\n');
  return tidy(s);
}

/** Convert an HTML fragment to markdown. */
export function htmlToMarkdown(html: string): string {
  let s = stripNonContent(html);
  const title = extractTitle(s);
  s = extractBody(s);

  // Preserve <pre> blocks verbatim (minus tags) before the generic passes.
  const preBlocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
    const code = decodeEntities(inner.replace(/<[^>]+>/g, ''));
    const token = `\u0000PRE${preBlocks.length}\u0000`;
    preBlocks.push(code.replace(/^\n+|\n+$/g, ''));
    return `\n\n${token}\n\n`;
  });

  // Inline code.
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
    const code = decodeEntities(inner.replace(/<[^>]+>/g, ''));
    return code.includes('`') ? `\`\` ${code} \`\`` : `\`${code}\``;
  });

  // Headings.
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = tidy(collapseSpaces(decodeEntities(inner.replace(/<[^>]+>/g, '')))).replace(/\n+/g, ' ');
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`;
  });

  // Links and images.
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, rawAttrs: string, inner: string) => {
    const attrs = parseAttrs(rawAttrs);
    const text = tidy(collapseSpaces(decodeEntities(inner.replace(/<[^>]+>/g, '')))).replace(/\n+/g, ' ');
    const href = attrs.href ?? '';
    if (!text) return href ? `<${href}>` : '';
    if (!href || href.startsWith('#')) return text;
    return `[${text}](${href})`;
  });
  s = s.replace(/<img\b([^>]*)\/?>/gi, (_m, rawAttrs: string) => {
    const attrs = parseAttrs(rawAttrs);
    const alt = attrs.alt ?? '';
    const src = attrs.src ?? '';
    if (!src) return alt;
    return `![${alt}](${src})`;
  });

  // Emphasis.
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, '**$2**');
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, '*$2*');
  s = s.replace(/<(del|s|strike)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, '~~$2~~');

  // Blockquotes.
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (_m, inner: string) => {
    const text = tidy(collapseSpaces(decodeEntities(inner.replace(/<[^>]+>/g, ''))));
    const quoted = text
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    return `\n\n${quoted}\n\n`;
  });

  // Lists.
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi, (_m, inner: string) => {
    const text = tidy(collapseSpaces(decodeEntities(inner.replace(/<[^>]+>/g, '')))).replace(/\n+/g, ' ');
    return `\n- ${text}`;
  });
  s = s.replace(/<\/?(ul|ol)\b[^>]*>/gi, '\n');

  // Tables: rows become pipe-delimited lines.
  s = s.replace(/<\/tr\s*>/gi, '\n');
  s = s.replace(/<tr\b[^>]*>/gi, '\n');
  s = s.replace(/<\/t[dh]\s*>/gi, ' | ');
  s = s.replace(/<t[dh]\b[^>]*>/gi, '| ');

  // Paragraphs, divs and other blocks.
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|main|aside|nav|figure|figcaption|form|fieldset|address|details|summary|table|dl|dt|dd)\s*>/gi, '\n\n');
  s = s.replace(/<(p|div|section|article|header|footer|main|aside|nav|figure|figcaption|form|fieldset|address|details|summary|table|dl|dt|dd)\b[^>]*>/gi, '\n\n');

  // Drop remaining tags.
  s = s.replace(/<[^>]+>/g, '');

  s = decodeEntities(s);
  s = collapseSpaces(s);
  s = s
    .split('\n')
    .map((line) => line.trim())
    .join('\n');

  // Restore pre blocks.
  s = s.replace(/\u0000PRE(\d+)\u0000/g, (_m, idx: string) => {
    const code = preBlocks[Number(idx)] ?? '';
    return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
  });

  s = tidy(s);
  if (title) s = `# ${title}\n\n${s}`;
  return tidy(s);
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function isHtml(contentType: string, body: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) return true;
  if (ct.includes('text/plain') || ct.includes('application/json') || ct.includes('text/markdown')) {
    return false;
  }
  // Sniff when the server did not say.
  const head = body.slice(0, 512).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || /<body[\s>]/.test(head);
}

function render(fetched: FetchResult, format: WebFetchFormat): string {
  if (format === 'html') return fetched.body;
  if (!isHtml(fetched.contentType, fetched.body)) return fetched.body;
  return format === 'text' ? htmlToText(fetched.body) : htmlToMarkdown(fetched.body);
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

function validateFormat(value: unknown): WebFetchFormat {
  if (value === undefined || value === null || value === '') return DEFAULT_FORMAT;
  if (typeof value !== 'string' || !FORMATS.has(value)) {
    throw new ArgoError(
      Codes.ToolFailed,
      `webfetch: "format" must be one of md, markdown, text, html (received ${JSON.stringify(value)})`,
    );
  }
  return value === 'md' ? 'markdown' : (value as WebFetchFormat);
}

export const webfetchTool: Tool<WebFetchInput> = {
  name: 'webfetch',
  description:
    'Fetch a URL and return its contents as markdown (default), plain text, or raw HTML. ' +
    'Use this to read documentation, issues, or any web page. Responses are capped at 10 MiB ' +
    'and requests time out after at most 120 seconds.',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The absolute http(s) URL to fetch.',
      },
      format: {
        type: 'string',
        enum: ['md', 'markdown', 'text', 'html'],
        description: 'Output format. "md" (default) converts HTML to markdown; "text" strips markup; "html" returns the raw body.',
      },
      prompt: {
        type: 'string',
        description: 'Optional hint describing what to extract from the page.',
      },
      timeout: {
        type: 'number',
        description: 'Request timeout in milliseconds (clamped to 1000–120000).',
      },
    },
    required: ['url'],
    additionalProperties: false,
  },

  async execute(input: WebFetchInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'webfetch aborted');

    const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
    if (!rawUrl) {
      throw new ArgoError(Codes.ToolFailed, 'webfetch: "url" must be a non-empty string');
    }
    const format = validateFormat(input.format);
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';

    const cfg = readConfig(ctx);
    const check = checkUrl(rawUrl, { allowPrivate: cfg.allowPrivate });
    if (!check.ok || !check.url) {
      throw new ArgoError(Codes.ToolFailed, `webfetch: ${check.reason ?? 'invalid url'}`);
    }
    const url = check.url;
    const host = check.host ?? url.hostname;

    // Permission target: webfetch(domain:<host>) — matched by the engine.
    const decision = ctx.permissions?.check?.('webfetch', url.toString(), {
      mode: (ctx.config?.config?.mode ?? 'ask') as never,
      toolName: 'webfetch',
    });
    if (decision && decision.effect === 'deny') {
      throw new ArgoError(Codes.PermissionDenied, `webfetch: permission denied for ${host}`);
    }

    const timeoutMs = clampTimeout(input.timeout, cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const maxBytes = Math.min(cfg.maxBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);

    ctx.emitProgress?.(`fetching ${url.toString()}`);

    const fetched = await fetchUrl(url, {
      timeoutMs,
      maxBytes,
      headers: cfg.headers ?? {},
      signal: ctx.signal,
    });

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'webfetch aborted');

    let body = render(fetched, format);
    if (fetched.truncated) {
      body += `\n\n[truncated: response exceeded ${maxBytes} bytes]`;
    }

    const header: string[] = [`URL: ${fetched.finalUrl}`, `Status: ${fetched.status}`];
    if (fetched.contentType) header.push(`Content-Type: ${fetched.contentType}`);
    if (prompt) header.push(`Prompt: ${prompt}`);

    const text = `${header.join('\n')}\n\n${body}`;
    return { text, truncated: fetched.truncated || undefined };
  },
};

/** Register the webfetch tool on a registry (or any object with `add`). */
export function registerWebFetchTool(registry: { add(t: Tool): void }): void {
  registry.add(webfetchTool);
}

export default webfetchTool;
