import { describe, test, expect, afterEach } from 'bun:test';
import {
  webfetchTool,
  checkUrl,
  isPrivateIPv4,
  isPrivateIPv6,
  decodeEntities,
  htmlToText,
  htmlToMarkdown,
  registerWebFetchTool,
  MAX_RESPONSE_BYTES,
} from '../src/tools/webfetch';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

interface CtxOptions {
  allowPrivate?: boolean;
  signal?: AbortSignal;
  deny?: boolean;
  config?: Record<string, unknown>;
}

function makeCtx(opts: CtxOptions = {}): ToolCtx & { progress: string[] } {
  const progress: string[] = [];
  const config: Record<string, unknown> = {
    ...(opts.config ?? {}),
    ...(opts.allowPrivate ? { webfetch: { allowPrivate: true } } : {}),
  };
  return {
    sessionId: 'ses_webfetch',
    cwd: '/tmp/project',
    signal: opts.signal ?? new AbortController().signal,
    permissions: {
      check: () => ({ effect: opts.deny ? 'deny' : 'allow' }),
    } as unknown as ToolCtx['permissions'],
    config: { config, layers: [], invalidKeys: [] } as unknown as ToolCtx['config'],
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: {} as ToolCtx['sessions'],
    emitProgress: (text: string) => progress.push(text),
    progress,
  } as ToolCtx & { progress: string[] };
}

/** Start a throwaway HTTP server on loopback; returns its base URL + stop fn. */
function serve(
  handler: (req: Request) => Response | Promise<Response>,
): { url: string; stop: () => void } {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: handler });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

const servers: Array<() => void> = [];
afterEach(() => {
  while (servers.length) servers.pop()!();
});

function start(handler: (req: Request) => Response | Promise<Response>) {
  const s = serve(handler);
  servers.push(s.stop);
  return s;
}

async function run(input: Record<string, unknown>, ctx: ToolCtx) {
  return webfetchTool.execute(input as never, ctx);
}

/* ------------------------------------------------------------------ */
/* Shape                                                               */
/* ------------------------------------------------------------------ */

describe('webfetch tool shape', () => {
  test('declares a read-only, concurrency-safe tool', () => {
    expect(webfetchTool.name).toBe('webfetch');
    expect(webfetchTool.isReadOnly).toBe(true);
    expect(webfetchTool.concurrencySafe).toBe(true);
    expect(webfetchTool.description.length).toBeGreaterThan(20);
  });

  test('schema requires url and exposes format/prompt/timeout', () => {
    const schema = webfetchTool.schema as Record<string, any>;
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['url']);
    expect(schema.properties.url.type).toBe('string');
    expect(schema.properties.format.enum).toEqual(['md', 'markdown', 'text', 'html']);
    expect(schema.properties.prompt.type).toBe('string');
    expect(schema.properties.timeout.type).toBe('number');
    expect(schema.additionalProperties).toBe(false);
  });

  test('registers on a registry-like object', () => {
    const added: unknown[] = [];
    registerWebFetchTool({ add: (t) => added.push(t) });
    expect(added).toEqual([webfetchTool]);
  });
});

/* ------------------------------------------------------------------ */
/* SSRF guard                                                          */
/* ------------------------------------------------------------------ */

describe('SSRF guard', () => {
  test('accepts public http(s) URLs', () => {
    expect(checkUrl('https://example.com/docs').ok).toBe(true);
    expect(checkUrl('http://example.com').ok).toBe(true);
    expect(checkUrl('https://sub.example.com/a/b?c=d').ok).toBe(true);
  });

  test('rejects non-http protocols and garbage', () => {
    expect(checkUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkUrl('ftp://example.com').ok).toBe(false);
    expect(checkUrl('not a url').ok).toBe(false);
    expect(checkUrl('').ok).toBe(false);
  });

  test('blocks loopback, RFC1918, link-local and metadata hosts', () => {
    for (const url of [
      'http://localhost/',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://[fe80::1]/',
      'http://metadata.google.internal/',
    ]) {
      const res = checkUrl(url);
      expect(res.ok).toBe(false);
      expect(res.reason).toBeDefined();
    }
  });

  test('allowPrivate lets private hosts through', () => {
    expect(checkUrl('http://127.0.0.1:8080/', { allowPrivate: true }).ok).toBe(true);
    expect(checkUrl('http://localhost/', { allowPrivate: true }).ok).toBe(true);
  });

  test('isPrivateIPv4 / isPrivateIPv6 classify ranges', () => {
    expect(isPrivateIPv4('10.0.0.1')).toBe(true);
    expect(isPrivateIPv4('172.31.255.255')).toBe(true);
    expect(isPrivateIPv4('172.32.0.1')).toBe(false);
    expect(isPrivateIPv4('8.8.8.8')).toBe(false);
    expect(isPrivateIPv4('169.254.169.254')).toBe(true);
    expect(isPrivateIPv6('::1')).toBe(true);
    expect(isPrivateIPv6('fd00::1')).toBe(true);
    expect(isPrivateIPv6('2001:4860:4860::8888')).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* HTML conversion                                                     */
/* ------------------------------------------------------------------ */

describe('HTML conversion', () => {
  test('decodes named and numeric entities', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &#65; &#x42;')).toBe('a & b <c> A B');
    expect(decodeEntities('&unknown;')).toBe('&unknown;');
  });

  test('htmlToText strips tags and drops script/style', () => {
    const html = `<html><head><title>T</title><style>.x{}</style></head>
      <body><h1>Hello</h1><p>World &amp; friends</p><script>alert(1)</script></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain('Hello');
    expect(text).toContain('World & friends');
    expect(text).not.toContain('<h1>');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('.x{}');
  });

  test('htmlToMarkdown renders headings, links, lists, code and pre', () => {
    const html = `<body>
      <h2>Title</h2>
      <p>See <a href="https://example.com">the docs</a>.</p>
      <ul><li>one</li><li>two</li></ul>
      <p>Use <code>npm i</code>.</p>
      <pre><code>line1
line2</code></pre>
    </body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain('## Title');
    expect(md).toContain('[the docs](https://example.com)');
    expect(md).toContain('- one');
    expect(md).toContain('- two');
    expect(md).toContain('`npm i`');
    expect(md).toContain('```');
    expect(md).toContain('line1\nline2');
  });

  test('htmlToMarkdown keeps emphasis and blockquotes', () => {
    const md = htmlToMarkdown('<p><strong>bold</strong> and <em>it</em></p><blockquote>quoted</blockquote>');
    expect(md).toContain('**bold**');
    expect(md).toContain('*it*');
    expect(md).toContain('> quoted');
  });
});

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

describe('fetching', () => {
  test('fetches HTML and converts to markdown by default', async () => {
    const srv = start(
      () =>
        new Response('<html><body><h1>Docs</h1><p>Hello <b>world</b></p></body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    const out = await run({ url: srv.url }, makeCtx({ allowPrivate: true }));
    expect(out.text).toContain('URL:');
    expect(out.text).toContain('# Docs');
    expect(out.text).toContain('**world**');
  });

  test('format=text strips markup', async () => {
    const srv = start(
      () => new Response('<html><body><h1>Docs</h1><p>Plain</p></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
    );
    const out = await run({ url: srv.url, format: 'text' }, makeCtx({ allowPrivate: true }));
    expect(out.text).toContain('Docs');
    expect(out.text).toContain('Plain');
    expect(out.text).not.toContain('# Docs');
  });

  test('format=html returns the raw body', async () => {
    const raw = '<html><body><h1>Raw</h1></body></html>';
    const srv = start(() => new Response(raw, { headers: { 'content-type': 'text/html' } }));
    const out = await run({ url: srv.url, format: 'html' }, makeCtx({ allowPrivate: true }));
    expect(out.text).toContain(raw);
  });

  test('non-HTML bodies pass through untouched', async () => {
    const srv = start(
      () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    );
    const out = await run({ url: srv.url }, makeCtx({ allowPrivate: true }));
    expect(out.text).toContain('{"ok":true}');
  });

  test('echoes the prompt hint in the header', async () => {
    const srv = start(() => new Response('hi', { headers: { 'content-type': 'text/plain' } }));
    const out = await run(
      { url: srv.url, prompt: 'summarise pricing' },
      makeCtx({ allowPrivate: true }),
    );
    expect(out.text).toContain('Prompt: summarise pricing');
  });

  test('emits progress', async () => {
    const srv = start(() => new Response('ok', { headers: { 'content-type': 'text/plain' } }));
    const ctx = makeCtx({ allowPrivate: true });
    await run({ url: srv.url }, ctx);
    expect(ctx.progress.some((p) => p.includes('fetching'))).toBe(true);
  });

  test('rejects private hosts without allowPrivate', async () => {
    const srv = start(() => new Response('ok'));
    const err = (await run({ url: srv.url }, makeCtx()).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('blocked');
  });

  test('surfaces HTTP error statuses', async () => {
    const srv = start(() => new Response('nope', { status: 404, statusText: 'Not Found' }));
    const err = (await run({ url: srv.url }, makeCtx({ allowPrivate: true })).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('404');
  });

  test('honours an already-aborted signal', async () => {
    const srv = start(() => new Response('ok'));
    const ac = new AbortController();
    ac.abort();
    const err = (await run({ url: srv.url }, makeCtx({ allowPrivate: true, signal: ac.signal })).catch(
      (e) => e,
    )) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.Abort);
  });

  test('times out slow responses', async () => {
    const srv = start(async () => {
      await new Promise((r) => setTimeout(r, 1500));
      return new Response('late');
    });
    // 1000ms is the clamp floor, so a 1500ms handler must hit the timeout.
    const err = (await run(
      { url: srv.url, timeout: 1000 },
      makeCtx({ allowPrivate: true }),
    ).then(
      () => undefined,
      (e) => e,
    )) as ArgoError | undefined;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err!.message).toContain('timed out');
  });

  test('caps oversized responses at 10 MiB', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61); // 1 MiB of 'a'
    const srv = start(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 12; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/plain' } });
    });
    const out = await run({ url: srv.url }, makeCtx({ allowPrivate: true }));
    expect(out.truncated).toBe(true);
    expect(out.text).toContain('truncated');
    // Header + 10 MiB body; allow generous slack for the notice.
    expect(out.text.length).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + 1024);
  });

  test('permission deny blocks the fetch', async () => {
    const srv = start(() => new Response('ok'));
    const err = (await run({ url: srv.url }, makeCtx({ allowPrivate: true, deny: true }).valueOf() as never).catch(
      (e) => e,
    )) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.PermissionDenied);
  });

  test('rejects an invalid format value', async () => {
    const err = (await run({ url: 'https://example.com', format: 'xml' }, makeCtx()).catch(
      (e) => e,
    )) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('format');
  });

  test('rejects a missing url', async () => {
    const err = (await run({}, makeCtx()).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
  });
});
