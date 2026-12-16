/**
 * Loopback stand-in for the Argo service, for offline tests only. It serves the
 * sign-in endpoints (/cli/device, /cli/token, /cli/me, /cli/refresh) and the chat
 * endpoint (/v1/chat/completions), and it checks every chat request the way the
 * server does: bearer token (a real one, or the `argonaut-anon` placeholder for
 * signed-out free models), device and version headers, a fresh timestamp, a
 * non-empty tools array, and the request signature over the exact body bytes.
 *
 * Nothing in the product imports this module.
 */
import { createHash, createHmac } from 'node:crypto';
import type { Server } from 'bun';

export const STUB_SIGNING_KEY = '65dbe80da36a679e3b485dcad58885ac0974a25ea6409054';

export interface ArgoStubOptions {
  /** How many token polls answer 428 before approval (default 1). */
  pendingPolls?: number;
  /** Answer token polls with 410 (expired) instead. */
  expireCode?: boolean;
  /** What the chat endpoint does: a tool call then an answer (default), or a fixed failure. */
  chat?: 'edit-then-answer' | 'rate-limited' | 'blocked' | 'unavailable' | 'unauthorized';
  /** Token the sign-in returns. */
  token?: string;
  /** Epoch seconds the token expires at. */
  expiresAtSeconds?: number;
  /** Token refresh returns this token. */
  refreshedToken?: string;
}

export interface ArgoStubRecord {
  path: string;
  headers: Record<string, string>;
  body: string;
  /** Whether the chat signature and headers verified. */
  verified: boolean;
  reason?: string;
}

export interface ArgoStub {
  url: string;
  records: ArgoStubRecord[];
  close(): void;
}

const DEVICE_RE = /^[0-9a-f]{32}$/;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Server-side check of one chat request. Returns the reason it fails, or null when it verifies. */
function verifyChat(
  headers: Headers,
  raw: string,
  tokens: Set<string>,
  now: number,
): string | null {
  const auth = headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ') || !tokens.has(auth.slice(7))) return 'bad bearer token';
  const device = headers.get('x-argonaut-device') ?? '';
  if (!DEVICE_RE.test(device)) return 'missing or malformed device id';
  if (!headers.get('x-argonaut-version')) return 'missing version header';
  const session = headers.get('x-argonaut-session') ?? '';
  if (!/^ses_/.test(session) && session !== '') return 'malformed session id';
  const ts = headers.get('x-argonaut-ts') ?? '';
  if (!/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return 'stale or missing timestamp';
  const expected = createHmac('sha256', STUB_SIGNING_KEY)
    .update(`${ts}\n${device}\n${session}\n${sha256Hex(raw)}`)
    .digest('hex');
  if (headers.get('x-argonaut-sig') !== expected) return 'signature does not match the body';
  let parsed: { tools?: unknown };
  try {
    parsed = JSON.parse(raw) as { tools?: unknown };
  } catch {
    return 'body is not JSON';
  }
  if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) return 'request has no tools';
  return null;
}

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Chat answers in turn: read the fixture, edit it, then answer. Turns are counted by prior tool results. */
function chatReply(raw: string): Response {
  const parsed = JSON.parse(raw) as { messages: Array<{ role: string }> };
  const toolResults = parsed.messages.filter((m) => m.role === 'tool').length;
  if (toolResults === 0) return toolCallReply('call_read_1', 'read', { path: 'src/math.ts' });
  if (toolResults === 1) {
    return toolCallReply('call_edit_1', 'edit', {
      path: 'src/math.ts',
      old: 'return a * b;',
      new: 'return a + b;',
    });
  }
  return sse([
    { id: 'c2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Fixed add() to sum its arguments.' }, finish_reason: null }] },
    { id: 'c2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    '[DONE]',
  ]);
}

function toolCallReply(id: string, name: string, input: Record<string, unknown>): Response {
  return sse([
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
          },
          finish_reason: null,
        },
      ],
    },
    { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
}

export function startArgoStub(options: ArgoStubOptions = {}): ArgoStub {
  const tokens = new Set<string>([options.token ?? 'argo_token_1', 'argonaut-anon']);
  const current = { token: options.token ?? 'argo_token_1' };
  const refreshed = options.refreshedToken ?? 'argo_token_2';
  const expiresAt = options.expiresAtSeconds ?? Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  const records: ArgoStubRecord[] = [];
  let polls = 0;
  const deviceCode = 'dc_test_1';

  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const raw = req.method === 'POST' ? await req.text() : '';
      const origin = `http://127.0.0.1:${server.port ?? 0}`;

      if (url.pathname === '/v1/chat/completions') {
        const reason = verifyChat(req.headers, raw, tokens, Date.now());
        records.push({
          path: url.pathname,
          headers: Object.fromEntries(req.headers.entries()),
          body: raw,
          verified: reason === null,
          ...(reason === null ? {} : { reason }),
        });
        if (reason !== null) return json(403, { error: { message: reason } });
        switch (options.chat ?? 'edit-then-answer') {
          case 'rate-limited':
            return json(429, { error: { message: 'Daily limit reached. Try again tomorrow.' } });
          case 'blocked':
            return json(403, { error: { message: 'This account is blocked for abuse review.' } });
          case 'unavailable':
            return json(503, { error: { message: 'busy' } });
          case 'unauthorized':
            return json(401, { error: { message: 'token expired' } });
          default:
            return chatReply(raw);
        }
      }

      const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      records.push({ path: url.pathname, headers: Object.fromEntries(req.headers.entries()), body: raw, verified: true });

      if (url.pathname === '/cli/device' && req.method === 'POST') {
        const body = JSON.parse(raw) as { client?: string; device?: unknown };
        if (body.client !== 'argonaut' || !DEVICE_RE.test(String(body.device))) return json(400, { error: 'bad device' });
        return json(200, {
          device_code: deviceCode,
          user_code: 'ABCD-1234',
          verify_url: `${origin}/device`,
          interval: 0,
          expires_in: 600,
        });
      }
      if (url.pathname === '/cli/token' && req.method === 'POST') {
        if (options.expireCode) return json(410, { error: 'expired' });
        const body = JSON.parse(raw) as { device_code?: string };
        if (body.device_code !== deviceCode) return json(400, { error: 'unknown code' });
        polls += 1;
        if (polls <= (options.pendingPolls ?? 1)) return json(428, { error: 'authorization_pending' });
        return json(200, { token: current.token, expires_at: expiresAt, plan: 'pro' });
      }
      if (url.pathname === '/cli/me' && req.method === 'GET') {
        // No token (or the anon placeholder) is the anonymous plan, not an error.
        if (bearer === '' || bearer === 'argonaut-anon') {
          return json(200, {
            plan: 'anon',
            limits: { model: 'qwen4-35b-a3b-abliterated', qwen_daily_tokens: { used: 0, limit: 10_000_000 }, astra_daily_tokens: { used: 0, limit: 5_000_000 }, symbiosis_palamedes_cerberus_daily_tokens: { used: 0, limit: 10_000_000 } },
          });
        }
        if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
        return json(200, { plan: 'pro', limits: { daily_messages: { used: 3, limit: 50 } } });
      }
      if (url.pathname === '/cli/refresh' && req.method === 'POST') {
        if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
        tokens.add(refreshed);
        current.token = refreshed;
        return json(200, { token: refreshed, expires_at: expiresAt });
      }
      return json(404, { error: 'not found' });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port ?? 0}`,
    records,
    close: () => server.stop(true),
  };
}
