import { ArgoError, Codes } from '../core/errors';

export interface HttpClientOptions {
  headersTimeoutMs?: number;
  chunkTimeoutMs?: number;
  retries?: number;
  backoffBaseMs?: number;
}

const DEFAULT_HEADERS_TIMEOUT_MS = 5 * 60 * 1000; // 5 min
const DEFAULT_CHUNK_TIMEOUT_MS = 15 * 60 * 1000; // 15 min
const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF_BASE_MS = 500;

/** The part of `HttpClient` that provider adapters use; fakes can implement it without private state. */
export type HttpTransport = Pick<HttpClient, 'postStream' | 'postJson' | 'get'>;

export function isRetryable(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

interface ResolvedOptions {
  headersTimeoutMs: number;
  chunkTimeoutMs: number;
  retries: number;
  backoffBaseMs: number;
}

function resolveOptions(opts?: HttpClientOptions): ResolvedOptions {
  return {
    headersTimeoutMs: opts?.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
    chunkTimeoutMs: opts?.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS,
    retries: opts?.retries ?? DEFAULT_RETRIES,
    backoffBaseMs: opts?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
  };
}

function abortError(signal?: AbortSignal): ArgoError {
  const reason = signal?.reason;
  const msg =
    reason instanceof Error ? reason.message : 'request aborted';
  return new ArgoError(Codes.Abort, msg, reason);
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

/** Sleep that rejects with Codes.Abort when the signal fires. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function backoffDelay(attempt: number, base: number): number {
  // attempt is 1-based: 1 -> base, 2 -> 2*base, 3 -> 4*base
  return base * Math.pow(2, attempt - 1);
}

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) {
    const delta = date - Date.now();
    return delta > 0 ? delta : 0;
  }
  return null;
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.length > 2000 ? text.slice(0, 2000) : text;
  } catch {
    return '';
  }
}

/** An HTTP failure that keeps its status and response body for callers that classify them. */
export class HttpStatusError extends ArgoError {
  constructor(
    code: string,
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(code, message);
  }
}

function httpError(status: number, body: string): ArgoError {
  const code =
    status === 401 || status === 403 ? Codes.ProviderAuth : Codes.ProviderHttp;
  const detail = body ? `: ${body}` : '';
  return new HttpStatusError(code, `HTTP ${status}${detail}`, status, body);
}

/** Merge caller headers with defaults, preserving caller casing. */
function buildHeaders(
  headers?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers) for (const [k, v] of Object.entries(headers)) out[k] = v;
  return out;
}

function serializeBody(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return JSON.stringify(body);
}

/**
 * Incremental SSE frame splitter. Accepts raw byte chunks and yields the
 * `data:` payloads of complete events. Handles CRLF, multi-line data fields,
 * comment lines and `[DONE]` sentinels.
 */
class SseParser {
  private buffer = '';
  private pending: string[] = [];
  private decoder = new TextDecoder();

  push(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain();
  }

  flush(): string[] {
    this.buffer += this.decoder.decode();
    const out = this.drain();
    if (this.buffer.length > 0) {
      this.handleLine(this.buffer.replace(/\r$/, ''), out);
      this.buffer = '';
    }
    if (this.pending.length > 0) {
      out.push(this.pending.join('\n'));
      this.pending = [];
    }
    return out;
  }

  private drain(): string[] {
    const out: string[] = [];
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this.handleLine(line, out);
      idx = this.buffer.indexOf('\n');
    }
    return out;
  }

  private handleLine(line: string, out: string[]): void {
    if (line === '') {
      // frame boundary
      if (this.pending.length > 0) {
        out.push(this.pending.join('\n'));
        this.pending = [];
      }
      return;
    }
    if (line.startsWith(':')) return; // comment / keep-alive
    if (!line.startsWith('data:')) return;
    let value = line.slice(5);
    if (value.startsWith(' ')) value = value.slice(1);
    this.pending.push(value);
  }
}

interface ReadResult {
  done: boolean;
  value?: Uint8Array;
}

export class HttpClient {
  private readonly opts: ResolvedOptions;

  constructor(opts?: HttpClientOptions) {
    this.opts = resolveOptions(opts);
  }

  /**
   * POST and stream the response body as raw byte chunks. Retries 429/5xx
   * with exponential backoff. Throws Codes.ProviderStreamCut when the stream
   * ends before a terminal SSE event (`[DONE]` or a `finish_reason`).
   */
  async *postStream(
    url: string,
    init: {
      headers?: Record<string, string>;
      body?: unknown;
      signal: AbortSignal;
    },
  ): AsyncIterable<Uint8Array> {
    const { signal } = init;
    const maxAttempts = this.opts.retries + 1;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      throwIfAborted(signal);
      let res: Response;
      try {
        res = await this.fetchWithHeadersTimeout(url, init);
      } catch (err) {
        if (signal.aborted) throw abortError(signal);
        if (err instanceof ArgoError && err.code === Codes.Abort) throw err;
        lastError = err;
        if (attempt < maxAttempts) {
          await sleep(
            backoffDelay(attempt, this.opts.backoffBaseMs),
            signal,
          );
          continue;
        }
        throw this.wrapNetworkError(err);
      }

      if (!res.ok) {
        const body = await readErrorBody(res);
        if (isRetryable(res.status) && attempt < maxAttempts) {
          const hinted = retryAfterMs(res);
          const delay =
            hinted ?? backoffDelay(attempt, this.opts.backoffBaseMs);
          await sleep(delay, signal);
          lastError = httpError(res.status, body);
          continue;
        }
        throw httpError(res.status, body);
      }

      if (!res.body) {
        throw new ArgoError(
          Codes.ProviderStreamCut,
          'response had no body stream',
        );
      }

      // Stream this attempt. If it dies before a terminal event we retry.
      const parser = new SseParser();
      let sawTerminal = false;
      let sawAnyData = false;
      let completed = false;
      const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      const cancelReader = () => {
        reader.cancel().catch(() => {});
      };
      signal.addEventListener('abort', cancelReader, { once: true });

      try {
        while (true) {
          throwIfAborted(signal);
          let chunk: ReadResult;
          try {
            chunk = await this.readWithChunkTimeout(reader, signal);
          } catch (err) {
            if (signal.aborted) throw abortError(signal);
            if (err instanceof ArgoError) throw err;
            throw new ArgoError(
              Codes.ProviderStreamCut,
              `stream read failed: ${errorMessage(err)}`,
              err,
            );
          }
          if (chunk.done) break;
          const value = chunk.value;
          if (!value || value.length === 0) continue;
          sawAnyData = true;
          for (const payload of parser.push(value)) {
            if (isTerminalPayload(payload)) sawTerminal = true;
          }
          yield value;
        }
        for (const payload of parser.flush()) {
          if (isTerminalPayload(payload)) sawTerminal = true;
        }
        completed = true;
      } finally {
        signal.removeEventListener('abort', cancelReader);
        if (!completed) {
          // The attempt failed or the consumer stopped early: cancel the
          // underlying body so the connection is not leaked before retrying.
          cancelReader();
        }
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }

      if (sawTerminal) return;

      // Stream ended without a terminal event.
      lastError = new ArgoError(
        Codes.ProviderStreamCut,
        sawAnyData
          ? 'stream ended before terminal event'
          : 'stream ended with no data',
      );
      if (attempt < maxAttempts) {
        await sleep(backoffDelay(attempt, this.opts.backoffBaseMs), signal);
        continue;
      }
      throw lastError;
    }

    throw this.wrapNetworkError(lastError);
  }

  async postJson<T>(
    url: string,
    init: {
      headers?: Record<string, string>;
      body?: unknown;
      signal: AbortSignal;
    },
  ): Promise<T> {
    const { signal } = init;
    const maxAttempts = this.opts.retries + 1;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      throwIfAborted(signal);
      let res: Response;
      try {
        res = await this.fetchWithHeadersTimeout(url, init);
      } catch (err) {
        if (signal.aborted) throw abortError(signal);
        if (err instanceof ArgoError && err.code === Codes.Abort) throw err;
        lastError = err;
        if (attempt < maxAttempts) {
          await sleep(backoffDelay(attempt, this.opts.backoffBaseMs), signal);
          continue;
        }
        throw this.wrapNetworkError(err);
      }

      if (!res.ok) {
        const body = await readErrorBody(res);
        if (isRetryable(res.status) && attempt < maxAttempts) {
          const hinted = retryAfterMs(res);
          const delay =
            hinted ?? backoffDelay(attempt, this.opts.backoffBaseMs);
          await sleep(delay, signal);
          lastError = httpError(res.status, body);
          continue;
        }
        throw httpError(res.status, body);
      }

      const text = await res.text();
      if (text.trim() === '') return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        throw new ArgoError(
          Codes.ProviderHttp,
          `invalid JSON response: ${errorMessage(err)}`,
          err,
        );
      }
    }

    throw this.wrapNetworkError(lastError);
  }

  async get(
    url: string,
    init?: { headers?: Record<string, string>; signal: AbortSignal },
  ): Promise<Response> {
    const signal = init?.signal;
    if (signal) throwIfAborted(signal);
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const headersTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('headers timeout'));
    }, this.opts.headersTimeoutMs);
    try {
      return await fetch(url, {
        method: 'GET',
        headers: buildHeaders(init?.headers),
        signal: controller.signal,
      });
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      if (timedOut) {
        throw new ArgoError(
          Codes.ProviderHttp,
          `headers timeout after ${this.opts.headersTimeoutMs}ms`,
          err,
        );
      }
      throw this.wrapNetworkError(err);
    } finally {
      clearTimeout(headersTimer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async fetchWithHeadersTimeout(
    url: string,
    init: {
      headers?: Record<string, string>;
      body?: unknown;
      signal: AbortSignal;
    },
  ): Promise<Response> {
    const { signal } = init;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    let timedOut = false;
    const headersTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('headers timeout'));
    }, this.opts.headersTimeoutMs);

    try {
      const body = serializeBody(init.body);
      const headers = buildHeaders(init.headers);
      if (body !== undefined && !hasHeader(headers, 'content-type')) {
        headers['content-type'] = 'application/json';
      }
      if (!hasHeader(headers, 'accept')) {
        headers['accept'] = 'text/event-stream, application/json';
      }
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      return res;
    } catch (err) {
      if (signal.aborted) throw abortError(signal);
      if (timedOut) {
        throw new ArgoError(
          Codes.ProviderHttp,
          `headers timeout after ${this.opts.headersTimeoutMs}ms`,
          err,
        );
      }
      throw err;
    } finally {
      clearTimeout(headersTimer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private readWithChunkTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
  ): Promise<ReadResult> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(
          new ArgoError(
            Codes.ProviderStreamCut,
            `chunk timeout after ${this.opts.chunkTimeoutMs}ms`,
          ),
        );
      }, this.opts.chunkTimeoutMs);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(abortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private wrapNetworkError(err: unknown): ArgoError {
    if (err instanceof ArgoError) return err;
    return new ArgoError(
      Codes.ProviderHttp,
      `network error: ${errorMessage(err)}`,
      err,
    );
  }
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * A payload is terminal when it is the `[DONE]` sentinel or carries a
 * `finish_reason` / `stop_reason` / `done` marker.
 */
function isTerminalPayload(payload: string): boolean {
  const trimmed = payload.trim();
  if (trimmed === '[DONE]' || trimmed === 'DONE') return true;
  if (trimmed === '') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.done === true) return true;
  if (typeof obj.finish_reason === 'string' && obj.finish_reason !== '') {
    return true;
  }
  if (typeof obj.stop_reason === 'string' && obj.stop_reason !== '') {
    return true;
  }
  // Anthropic: {type:'message_stop'}
  if (obj.type === 'message_stop') return true;
  // OpenAI: choices[].finish_reason
  const choices = obj.choices;
  if (Array.isArray(choices)) {
    for (const c of choices) {
      if (c && typeof c === 'object') {
        const fr = (c as Record<string, unknown>).finish_reason;
        if (typeof fr === 'string' && fr !== '') return true;
      }
    }
  }
  // Google: candidates[].finishReason
  const candidates = obj.candidates;
  if (Array.isArray(candidates)) {
    for (const c of candidates) {
      if (c && typeof c === 'object') {
        const fr = (c as Record<string, unknown>).finishReason;
        if (typeof fr === 'string' && fr !== '') return true;
      }
    }
  }
  return false;
}
