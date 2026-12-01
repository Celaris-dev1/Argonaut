import { describe, expect, test } from 'bun:test';
import { HttpClient, isRetryable } from '../src/lib/http';
import { ArgoError, Codes } from '../src/core/errors';

type Handler = (req: Request, attempt: number) => Response | Promise<Response>;

interface Server {
  url: string;
  stop(): void;
  attempts: () => number;
}

function startServer(handler: Handler): Server {
  let count = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      count += 1;
      return handler(req, count);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    attempts: () => count,
  };
}

function sseResponse(frames: string[], opts?: { closeEarly?: boolean }): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(iter: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = '';
  for await (const chunk of iter) out += decoder.decode(chunk, { stream: true });
  out += decoder.decode();
  return out;
}

const fast = { backoffBaseMs: 1, retries: 3 };

describe('isRetryable', () => {
  test('retries 429 and 5xx only', () => {
    expect(isRetryable(429)).toBe(true);
    expect(isRetryable(500)).toBe(true);
    expect(isRetryable(503)).toBe(true);
    expect(isRetryable(599)).toBe(true);
    expect(isRetryable(400)).toBe(false);
    expect(isRetryable(401)).toBe(false);
    expect(isRetryable(404)).toBe(false);
    expect(isRetryable(200)).toBe(false);
  });
});

describe('HttpClient.postStream', () => {
  test('yields raw SSE chunks and completes on [DONE]', async () => {
    const server = startServer(() =>
      sseResponse([
        'data: {"delta":"he"}\n\n',
        'data: {"delta":"llo"}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    try {
      const client = new HttpClient(fast);
      const text = await collect(
        client.postStream(server.url, {
          body: { model: 'x' },
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('"he"');
      expect(text).toContain('"llo"');
      expect(text).toContain('[DONE]');
      expect(server.attempts()).toBe(1);
    } finally {
      server.stop();
    }
  });

  test('sends JSON body and content-type header', async () => {
    let seen: { ct: string | null; body: unknown } | null = null;
    const server = startServer(async (req) => {
      seen = {
        ct: req.headers.get('content-type'),
        body: await req.json(),
      };
      return sseResponse(['data: {"finish_reason":"stop"}\n\n']);
    });
    try {
      const client = new HttpClient(fast);
      await collect(
        client.postStream(server.url, {
          body: { hello: 'world' },
          signal: new AbortController().signal,
        }),
      );
      expect(seen).not.toBeNull();
      expect(seen!.ct).toBe('application/json');
      expect(seen!.body).toEqual({ hello: 'world' });
    } finally {
      server.stop();
    }
  });

  test('retries 500 then succeeds', async () => {
    const server = startServer((_req, attempt) => {
      if (attempt < 3) return new Response('boom', { status: 500 });
      return sseResponse(['data: {"finish_reason":"stop"}\n\n']);
    });
    try {
      const client = new HttpClient(fast);
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('finish_reason');
      expect(server.attempts()).toBe(3);
    } finally {
      server.stop();
    }
  });

  test('retries 429 then succeeds', async () => {
    const server = startServer((_req, attempt) => {
      if (attempt === 1) {
        return new Response('slow down', {
          status: 429,
          headers: { 'retry-after': '0' },
        });
      }
      return sseResponse(['data: [DONE]\n\n']);
    });
    try {
      const client = new HttpClient(fast);
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('[DONE]');
      expect(server.attempts()).toBe(2);
    } finally {
      server.stop();
    }
  });

  test('gives up after retries are exhausted on persistent 5xx', async () => {
    const server = startServer(() => new Response('nope', { status: 503 }));
    try {
      const client = new HttpClient({ ...fast, retries: 2 });
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ArgoError);
      expect((error as ArgoError).code).toBe(Codes.ProviderHttp);
      expect(server.attempts()).toBe(3); // 1 + 2 retries
    } finally {
      server.stop();
    }
  });

  test('does not retry non-retryable 4xx', async () => {
    const server = startServer(() => new Response('bad', { status: 400 }));
    try {
      const client = new HttpClient(fast);
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect((error as ArgoError).code).toBe(Codes.ProviderHttp);
      expect(server.attempts()).toBe(1);
    } finally {
      server.stop();
    }
  });

  test('maps 401 to ProviderAuth', async () => {
    const server = startServer(() => new Response('unauthorized', { status: 401 }));
    try {
      const client = new HttpClient(fast);
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect((error as ArgoError).code).toBe(Codes.ProviderAuth);
    } finally {
      server.stop();
    }
  });

  test('throws ProviderStreamCut when stream ends without terminal event', async () => {
    const server = startServer(() =>
      sseResponse(['data: {"delta":"partial"}\n\n']),
    );
    try {
      const client = new HttpClient({ ...fast, retries: 1 });
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ArgoError);
      expect((error as ArgoError).code).toBe(Codes.ProviderStreamCut);
      expect(server.attempts()).toBe(2);
    } finally {
      server.stop();
    }
  });

  test('recovers when a cut stream is followed by a complete one', async () => {
    const server = startServer((_req, attempt) => {
      if (attempt === 1) return sseResponse(['data: {"delta":"x"}\n\n']);
      return sseResponse(['data: [DONE]\n\n']);
    });
    try {
      const client = new HttpClient(fast);
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('[DONE]');
      expect(server.attempts()).toBe(2);
    } finally {
      server.stop();
    }
  });

  test('honors abort mid-stream with Codes.Abort', async () => {
    const server = startServer(() => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
          await new Promise((r) => setTimeout(r, 50));
          try {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch {
            /* closed */
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    try {
      const client = new HttpClient(fast);
      const controller = new AbortController();
      let error: unknown = null;
      try {
        for await (const _chunk of client.postStream(server.url, {
          body: {},
          signal: controller.signal,
        })) {
          controller.abort();
        }
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ArgoError);
      expect((error as ArgoError).code).toBe(Codes.Abort);
    } finally {
      server.stop();
    }
  });

  test('aborting before the request starts throws Codes.Abort', async () => {
    const server = startServer(() => sseResponse(['data: [DONE]\n\n']));
    try {
      const client = new HttpClient(fast);
      const controller = new AbortController();
      controller.abort();
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: controller.signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect((error as ArgoError).code).toBe(Codes.Abort);
      expect(server.attempts()).toBe(0);
    } finally {
      server.stop();
    }
  });

  test('handles CRLF framing and multi-line data fields', async () => {
    const server = startServer(() =>
      sseResponse([
        ': keep-alive\r\n\r\n',
        'data: {"a":1,\r\n',
        'data: "b":2}\r\n\r\n',
        'data: [DONE]\r\n\r\n',
      ]),
    );
    try {
      const client = new HttpClient(fast);
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('[DONE]');
      expect(server.attempts()).toBe(1);
    } finally {
      server.stop();
    }
  });

  test('treats anthropic message_stop as terminal', async () => {
    const server = startServer(() =>
      sseResponse([
        'data: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    );
    try {
      const client = new HttpClient({ ...fast, retries: 0 });
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('message_stop');
    } finally {
      server.stop();
    }
  });

  test('treats openai choices[].finish_reason as terminal', async () => {
    const server = startServer(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      ]),
    );
    try {
      const client = new HttpClient({ ...fast, retries: 0 });
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('finish_reason');
    } finally {
      server.stop();
    }
  });

  test('reassembles SSE frames split across byte chunks', async () => {
    const server = startServer(() => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"del'));
          controller.enqueue(encoder.encode('ta":"split"}\n'));
          controller.enqueue(encoder.encode('\ndata: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    try {
      const client = new HttpClient({ ...fast, retries: 0 });
      const text = await collect(
        client.postStream(server.url, {
          body: {},
          signal: new AbortController().signal,
        }),
      );
      expect(text).toContain('[DONE]');
      expect(server.attempts()).toBe(1);
    } finally {
      server.stop();
    }
  });

  test('headers timeout produces ProviderHttp error', async () => {
    const server = startServer(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return sseResponse(['data: [DONE]\n\n']);
    });
    try {
      const client = new HttpClient({
        headersTimeoutMs: 20,
        backoffBaseMs: 1,
        retries: 0,
      });
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ArgoError);
      expect((error as ArgoError).code).toBe(Codes.ProviderHttp);
    } finally {
      server.stop();
    }
  });

  test('chunk timeout produces ProviderStreamCut', async () => {
    const server = startServer(() => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
          await new Promise((r) => setTimeout(r, 300));
          try {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch {
            /* closed */
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    try {
      const client = new HttpClient({
        chunkTimeoutMs: 30,
        backoffBaseMs: 1,
        retries: 0,
      });
      let error: unknown = null;
      try {
        await collect(
          client.postStream(server.url, {
            body: {},
            signal: new AbortController().signal,
          }),
        );
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ArgoError);
      expect((error as ArgoError).code).toBe(Codes.ProviderStreamCut);
    } finally {
      server.stop();
    }
  });
});

describe('HttpClient.postJson', () => {
  test('parses JSON body', async () => {
    const server = startServer(
      () =>
        new Response(JSON.stringify({ ok: true, n: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    try {
      const client = new HttpClient(fast);
      const out = await client.postJson<{ ok: boolean; n: number }>(server.url, {
        body: { q: 1 },
        signal: new AbortController().signal,
      });
      expect(out).toEqual({ ok: true, n: 3 });
    } finally {
      server.stop();
    }
  });

  test('retries 5xx then succeeds', async () => {
    const server = startServer((_req, attempt) => {
      if (attempt === 1) return new Response('err', { status: 502 });
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
    });
    try {
      const client = new HttpClient(fast);
      const out = await client.postJson<{ ok: number }>(server.url, {
        body: {},
        signal: new AbortController().signal,
      });
      expect(out.ok).toBe(1);
      expect(server.attempts()).toBe(2);
    } finally {
      server.stop();
    }
  });

  test('throws ProviderHttp on invalid JSON', async () => {
    const server = startServer(() => new Response('not json', { status: 200 }));
    try {
      const client = new HttpClient(fast);
      let error: unknown = null;
      try {
        await client.postJson(server.url, {
          body: {},
          signal: new AbortController().signal,
        });
      } catch (err) {
        error = err;
      }
      expect((error as ArgoError).code).toBe(Codes.ProviderHttp);
    } finally {
      server.stop();
    }
  });

  test('returns undefined for empty body', async () => {
    const server = startServer(() => new Response('', { status: 204 }));
    try {
      const client = new HttpClient(fast);
      const out = await client.postJson<undefined>(server.url, {
        body: {},
        signal: new AbortController().signal,
      });
      expect(out).toBeUndefined();
    } finally {
      server.stop();
    }
  });
});

describe('HttpClient.get', () => {
  test('returns a Response', async () => {
    const server = startServer(
      () => new Response('hello', { status: 200 }),
    );
    try {
      const client = new HttpClient(fast);
      const res = await client.get(server.url, {
        signal: new AbortController().signal,
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('hello');
    } finally {
      server.stop();
    }
  });

  test('works without an explicit signal', async () => {
    const server = startServer(() => new Response('ok', { status: 200 }));
    try {
      const client = new HttpClient(fast);
      const res = await client.get(server.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
    } finally {
      server.stop();
    }
  });

  test('honors abort', async () => {
    const server = startServer(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return new Response('late', { status: 200 });
    });
    try {
      const client = new HttpClient(fast);
      const controller = new AbortController();
      controller.abort();
      let error: unknown = null;
      try {
        await client.get(server.url, { signal: controller.signal });
      } catch (err) {
        error = err;
      }
      expect((error as ArgoError).code).toBe(Codes.Abort);
    } finally {
      server.stop();
    }
  });
});
