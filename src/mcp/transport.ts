/**
 * mcp/transport — how to reach an MCP server: a local process, or an HTTP endpoint
 * ("streamable HTTP"). Both offer the same small interface to the client.
 */
import { JsonRpc, METHOD_NOT_FOUND, RpcError } from '../lib/jsonrpc.ts';
import { startRpcProcess } from '../lib/rpc-process.ts';

export interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface McpTransport {
  request(method: string, params: unknown, opts: RequestOptions): Promise<any>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): void;
  /** Resolves with a reason when the connection is gone for good. */
  closed: Promise<string>;
}

/** What Argonaut answers when a server asks something of it. */
function answerServer(method: string): unknown {
  if (method === 'ping') return {};
  throw new RpcError(METHOD_NOT_FOUND, `not supported: ${method}`);
}

export function stdioTransport(
  command: string[],
  opts: { cwd: string; env: Record<string, string>; onNotification(method: string): void },
): McpTransport {
  const proc = startRpcProcess(command, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    framing: 'lines',
    onRequest: answerServer,
    onNotification: opts.onNotification,
  });
  return {
    request: (method, params, { timeoutMs, signal }) =>
      proc.rpc.request(method, params, {
        timeoutMs,
        signal,
        onCancel: (requestId) => proc.rpc.notify('notifications/cancelled', { requestId }),
      }),
    notify: async (method, params) => proc.rpc.notify(method, params),
    close: proc.stop,
    closed: proc.exited.then((stderr) => stderr.split('\n').at(-1) || 'the server exited'),
  };
}

/** The `data` of each server-sent event in a response body. */
async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n?/g, '\n');
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  }
}

export function httpTransport(
  url: string,
  opts: { headers: Record<string, string>; onNotification(method: string): void },
): McpTransport {
  let session: string | undefined;
  let version: string | undefined;

  const post = async (body: string, signal?: AbortSignal): Promise<Response> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session } : {}),
        ...(version ? { 'mcp-protocol-version': version } : {}),
        ...opts.headers,
      },
      body,
      signal,
    });
    session = response.headers.get('mcp-session-id') ?? session;
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new Error(`HTTP ${response.status}: the server needs credentials; set them under "headers"`);
    }
    throw new Error(`HTTP ${response.status} from the server`);
  };

  const send = async (method: string, params: unknown, options: RequestOptions): Promise<any> => {
    const signals = [AbortSignal.timeout(options.timeoutMs)];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);

    // One exchange per request: its answer, and anything the server says before it,
    // arrives in this response.
    let outgoing = '';
    const rpc = new JsonRpc({
      framing: 'lines',
      write: (data) => {
        if (outgoing === '') outgoing = data;
        else void post(data).then((r) => r.body?.cancel(), () => undefined);
      },
      onRequest: answerServer,
      onNotification: opts.onNotification,
    });
    const answer = rpc.request(method, params, { signal });
    answer.catch(() => undefined); // Reported below, or by the caller awaiting it.

    const response = await post(outgoing, signal);
    const feed = (text: string): void => rpc.receive(Buffer.from(`${text.replace(/\n/g, ' ')}\n`));
    if (response.headers.get('content-type')?.includes('text/event-stream') && response.body) {
      void (async () => {
        for await (const data of serverEvents(response.body!)) feed(data);
      })()
        .catch(() => undefined)
        .finally(() => rpc.close(new Error('the server ended the response without an answer')));
    } else {
      feed(await response.text());
      rpc.close(new Error('the server did not answer with an MCP message'));
    }
    try {
      const result = await answer;
      if (method === 'initialize') version = result?.protocolVersion;
      return result;
    } catch (err) {
      if (signals[0]!.aborted) throw new Error(`${method} timed out after ${options.timeoutMs}ms`);
      throw err;
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  };

  return {
    request: send,
    notify: async (method, params) => {
      const response = await post(JSON.stringify({ jsonrpc: '2.0', method, params }));
      await response.body?.cancel();
    },
    close: () => {
      if (!session) return;
      const headers = { 'mcp-session-id': session, ...opts.headers };
      void fetch(url, { method: 'DELETE', headers }).then((r) => r.body?.cancel(), () => undefined);
    },
    closed: new Promise(() => undefined),
  };
}
