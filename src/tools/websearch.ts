import { ArgoError, Codes } from '../core/errors.ts';
import type { Tool, ToolCtx } from './interface.ts';
import type { ToolOutput } from '../core/types.ts';

/**
 * Web search tool (contract §2).
 *
 * The search backend is pluggable: a provider is selected through
 * `config.websearch.provider`. Providers register themselves in the process
 * wide registry below. When no provider is configured the tool fails with a
 * deterministic offline error instead of silently hitting the network.
 */

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchConfig {
  provider?: string;
  apiKey?: string;
  baseURL?: string;
  headers?: Record<string, string>;
  maxResults?: number;
  timeoutMs?: number;
}

export interface WebSearchOptions {
  allowedDomains?: string[];
  blockedDomains?: string[];
  maxResults: number;
  signal: AbortSignal;
  config: WebSearchConfig;
}

export interface WebSearchProvider {
  id: string;
  search(query: string, opts: WebSearchOptions): Promise<WebSearchResult[]>;
}

export interface WebSearchInput {
  query: string;
  allowed_domains?: string[];
  blocked_domains?: string[];
}

const DEFAULT_MAX_RESULTS = 10;
const HARD_MAX_RESULTS = 50;
const DEFAULT_TIMEOUT_MS = 15_000;

const providers = new Map<string, WebSearchProvider>();

export function registerWebSearchProvider(provider: WebSearchProvider): void {
  if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) {
    throw new ArgoError(Codes.ToolFailed, 'websearch provider must have a non-empty id');
  }
  if (typeof provider.search !== 'function') {
    throw new ArgoError(Codes.ToolFailed, `websearch provider "${provider.id}" must implement search()`);
  }
  providers.set(provider.id, provider);
}

export function unregisterWebSearchProvider(id: string): void {
  providers.delete(id);
}

export function getWebSearchProvider(id: string): WebSearchProvider | undefined {
  return providers.get(id);
}

export function listWebSearchProviders(): string[] {
  return [...providers.keys()].sort();
}

/**
 * Generic JSON-over-HTTP provider. Expects a POST endpoint that accepts
 * `{ query, count }` and returns either `{ results: [...] }` or the
 * Brave/Tavily-ish `{ web: { results: [...] } }` envelope.
 */
export const httpWebSearchProvider: WebSearchProvider = {
  id: 'http',
  async search(query: string, opts: WebSearchOptions): Promise<WebSearchResult[]> {
    const { baseURL, apiKey, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = opts.config;
    if (!baseURL) {
      throw new ArgoError(
        Codes.ToolFailed,
        'websearch provider "http" requires "websearch.baseURL" to be configured',
      );
    }
    if (opts.signal.aborted) throw new ArgoError(Codes.Abort, 'websearch aborted');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    const onAbort = () => controller.abort();
    opts.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(baseURL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...headers,
        },
        body: JSON.stringify({ query, count: opts.maxResults }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new ArgoError(Codes.ToolFailed, `websearch http provider returned status ${res.status}`);
      }
      const data = (await res.json()) as unknown;
      return normalizeRawResults(data);
    } catch (err) {
      if (opts.signal.aborted) throw new ArgoError(Codes.Abort, 'websearch aborted');
      if (err instanceof ArgoError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new ArgoError(Codes.ToolFailed, `websearch request failed: ${message}`, err);
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    }
  },
};

providers.set(httpWebSearchProvider.id, httpWebSearchProvider);

function normalizeRawResults(data: unknown): WebSearchResult[] {
  const root = data as Record<string, unknown> | null | undefined;
  let raw: unknown = undefined;
  if (root && Array.isArray(root.results)) raw = root.results;
  else if (root && root.web && typeof root.web === 'object' && Array.isArray((root.web as any).results)) {
    raw = (root.web as any).results;
  }
  if (!Array.isArray(raw)) return [];
  const out: WebSearchResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const url = pickString(r.url, r.link, r.href);
    if (!url) continue;
    out.push({
      title: pickString(r.title, r.name) ?? url,
      url,
      snippet: pickString(r.snippet, r.description, r.content, r.text) ?? '',
    });
  }
  return out;
}

function pickString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function normalizeDomain(input: string): string {
  let s = input.trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname;
    } catch {
      /* fall through to manual cleanup */
    }
  }
  s = s.replace(/^\.+/, '');
  s = s.replace(/\/.*$/, '');
  s = s.replace(/:\d+$/, '');
  return s;
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Applies allowed/blocked domain rules and de-duplicates by URL.
 * Blocked wins over allowed. An empty/absent allow-list means "any domain".
 */
export function filterResults(
  results: WebSearchResult[],
  allowedDomains?: string[],
  blockedDomains?: string[],
): WebSearchResult[] {
  const allow = (allowedDomains ?? []).map(normalizeDomain).filter(Boolean);
  const block = (blockedDomains ?? []).map(normalizeDomain).filter(Boolean);
  const seen = new Set<string>();
  const out: WebSearchResult[] = [];

  for (const result of results) {
    if (!result || typeof result.url !== 'string') continue;
    let host: string;
    try {
      host = new URL(result.url).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (block.some((d) => domainMatches(host, d))) continue;
    if (allow.length > 0 && !allow.some((d) => domainMatches(host, d))) continue;
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    out.push(result);
  }
  return out;
}

function readWebSearchConfig(ctx: ToolCtx): WebSearchConfig {
  const root = (ctx.config as { config?: Record<string, unknown> } | undefined)?.config;
  const raw = root && typeof root === 'object' ? (root as Record<string, unknown>).websearch : undefined;
  if (!raw || typeof raw !== 'object') return {};
  const cfg = raw as Record<string, unknown>;
  const out: WebSearchConfig = {};
  if (typeof cfg.provider === 'string') out.provider = cfg.provider;
  if (typeof cfg.apiKey === 'string') out.apiKey = cfg.apiKey;
  if (typeof cfg.baseURL === 'string') out.baseURL = cfg.baseURL;
  if (typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs)) out.timeoutMs = cfg.timeoutMs;
  if (typeof cfg.maxResults === 'number' && Number.isFinite(cfg.maxResults)) out.maxResults = cfg.maxResults;
  if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v;
    }
    out.headers = headers;
  }
  return out;
}

function validateStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new ArgoError(Codes.ToolFailed, `websearch: "${field}" must be an array of strings`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new ArgoError(Codes.ToolFailed, `websearch: "${field}" must be an array of strings`);
    }
    const trimmed = entry.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function clampMaxResults(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_MAX_RESULTS;
  return Math.min(HARD_MAX_RESULTS, Math.floor(value));
}

export function formatResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `No results for "${query}".`;
  const lines: string[] = [];
  results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
  });
  return lines.join('\n');
}

export const websearchTool: Tool<WebSearchInput> = {
  name: 'websearch',
  description:
    'Search the web for a query. Returns ranked results with title, URL and snippet. ' +
    'Optionally restrict results with allowed_domains or exclude them with blocked_domains.',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'The search query.' },
      allowed_domains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only return results from these domains (subdomains included).',
      },
      blocked_domains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Never return results from these domains (subdomains included).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },

  async execute(input: WebSearchInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'websearch aborted');

    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    if (!query) {
      throw new ArgoError(Codes.ToolFailed, 'websearch: "query" must be a non-empty string');
    }

    const allowedDomains = validateStringArray(input.allowed_domains, 'allowed_domains');
    const blockedDomains = validateStringArray(input.blocked_domains, 'blocked_domains');

    const cfg = readWebSearchConfig(ctx);
    const providerId = typeof cfg.provider === 'string' ? cfg.provider.trim() : '';
    if (!providerId) {
      throw new ArgoError(
        Codes.ToolFailed,
        'websearch is not configured: set "websearch.provider" in config (offline default)',
      );
    }

    const provider = providers.get(providerId);
    if (!provider) {
      throw new ArgoError(
        Codes.ToolFailed,
        `websearch: unknown provider "${providerId}" (available: ${listWebSearchProviders().join(', ') || 'none'})`,
      );
    }

    const maxResults = clampMaxResults(cfg.maxResults);

    ctx.emitProgress?.(`searching the web for "${query}"`);

    let raw: WebSearchResult[];
    try {
      raw = await provider.search(query, {
        allowedDomains,
        blockedDomains,
        maxResults,
        signal: ctx.signal,
        config: cfg,
      });
    } catch (err) {
      if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'websearch aborted');
      if (err instanceof ArgoError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new ArgoError(Codes.ToolFailed, `websearch provider "${providerId}" failed: ${message}`, err);
    }

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'websearch aborted');

    const results = filterResults(Array.isArray(raw) ? raw : [], allowedDomains, blockedDomains).slice(
      0,
      maxResults,
    );

    return { text: formatResults(query, results) };
  },
};

export default websearchTool;
