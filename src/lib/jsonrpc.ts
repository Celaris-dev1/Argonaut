/**
 * jsonrpc — JSON-RPC 2.0 over a byte stream, in both directions.
 *
 * Shared by the MCP client and the Agent Client Protocol server (one JSON object per
 * line) and by language servers (`Content-Length` headers). Transport-agnostic: feed
 * incoming bytes to `receive`, and `write` gets the outgoing ones.
 */

export interface RpcOptions {
  framing: 'lines' | 'headers';
  write(data: string): void;
  /** Answer a request from the other side. Throw `RpcError` for a specific code. */
  onRequest?(method: string, params: any): Promise<unknown> | unknown;
  onNotification?(method: string, params: any): void;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

interface Pending {
  resolve(value: any): void;
  reject(err: Error): void;
}

const NEWLINE = 10;

export class JsonRpc {
  private nextId = 1;
  private readonly pending = new Map<number | string, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  private closed: Error | undefined;

  constructor(private readonly opts: RpcOptions) {}

  receive(chunk: Uint8Array): void {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    for (let text = this.next(); text !== undefined; text = this.next()) {
      if (text.trim() === '') continue;
      let message: any;
      try {
        message = JSON.parse(text);
      } catch {
        continue; // Not protocol traffic: servers sometimes print to stdout.
      }
      for (const m of Array.isArray(message) ? message : [message]) this.dispatch(m);
    }
  }

  /** The next complete message's text, removed from the buffer. */
  private next(): string | undefined {
    if (this.opts.framing === 'lines') {
      const end = this.buffer.indexOf(NEWLINE);
      if (end < 0) return undefined;
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 1);
      return line;
    }
    const split = this.buffer.indexOf('\r\n\r\n');
    if (split < 0) return undefined;
    const length = Number(/content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, split).toString('latin1'))?.[1] ?? 0);
    const start = split + 4;
    if (this.buffer.length < start + length) return undefined;
    const body = this.buffer.subarray(start, start + length).toString('utf8');
    this.buffer = this.buffer.subarray(start + length);
    return body;
  }

  private dispatch(message: any): void {
    if (typeof message !== 'object' || message === null) return;
    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) {
        this.opts.onNotification?.(message.method, message.params);
      } else {
        void this.answer(message.id, message.method, message.params);
      }
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    if (message.error) {
      waiting.reject(new RpcError(Number(message.error.code) || INTERNAL_ERROR, String(message.error.message ?? 'error'), message.error.data));
    } else {
      waiting.resolve(message.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.opts.onRequest) throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
      const result = await this.opts.onRequest(method, params);
      this.send({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : INTERNAL_ERROR;
      const error: Record<string, unknown> = { code, message: err instanceof Error ? err.message : String(err) };
      if (err instanceof RpcError && err.data !== undefined) error.data = err.data;
      this.send({ jsonrpc: '2.0', id, error });
    }
  }

  private send(message: unknown): void {
    if (this.closed) return;
    const body = JSON.stringify(message);
    this.opts.write(this.opts.framing === 'lines' ? `${body}\n` : `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request<T = any>(
    method: string,
    params?: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal; onCancel?: (id: number) => void } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const cancel = (err: Error): void => {
        finish();
        opts.onCancel?.(id);
        reject(err);
      };
      const onAbort = (): void => cancel(new DOMException('aborted', 'AbortError'));
      this.pending.set(id, {
        resolve: (value) => {
          finish();
          resolve(value as T);
        },
        reject: (err) => {
          finish();
          reject(err);
        },
      });
      if (opts.signal?.aborted) return onAbort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => cancel(new Error(`${method} timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
      }
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Fail everything in flight; later requests fail at once. */
  close(reason: Error = new Error('connection closed')): void {
    if (this.closed) return;
    this.closed = reason;
    for (const waiting of [...this.pending.values()]) waiting.reject(reason);
    this.pending.clear();
  }
}
