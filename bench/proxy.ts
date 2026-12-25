/**
 * The one door between the agents and the model. Every agent sends its requests here, so all of them
 * get the same model, the same limits and the same retries, and tokens are counted in one place.
 *
 * Each run has its own address (`/<run>/v1`), which is how a request is matched to a run.
 */
export interface Upstream {
  url: string;
  model: string;
  /** Requests allowed per minute, over all runs. */
  perMinute: number;
  /** Optional extras this provider understands. They are passed on from every agent that sends them. */
  accepts?: string[];
  /** Takes thinking back as structured content, the way Mistral sends it. */
  thinking?: boolean;
}

export interface Usage {
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Replies that came without a token count. */
  uncounted: number;
  /** Time spent waiting for the provider's limits, which says nothing about the agent. */
  waitedMs: number;
  /** Requests the model refused as malformed. */
  rejected: string[];
  /** The conversation as the agent last sent it, and the reply it got. */
  lastMessages: any[];
  lastReply: string;
  /** Every tool call the model made: name and arguments. */
  calls: string[];
}

const RETRY = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
/** Optional extras that not every provider accepts. They go for every agent alike. */
const EXTRAS = ['store', 'metadata', 'user', 'service_tier', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'reasoning_effort', 'verbosity', 'parallel_tool_calls', 'stream_options'];

export function startProxy(upstream: Upstream) {
  const runs = new Map<string, Usage>();
  const started: number[] = [];

  /** Wait for a place under the per-minute limit. */
  async function turn(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (started.length > 0 && now - started[0]! >= 60_000) started.shift();
      if (started.length < upstream.perMinute) return void started.push(now);
      await Bun.sleep(60_000 - (now - started[0]!) + 50);
    }
  }

  async function forward(body: any, usage: Usage, signal: AbortSignal): Promise<Response> {
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      const before = Date.now();
      await turn();
      waited += Date.now() - before;
      const sent = Date.now();
      const res = await fetch(`${upstream.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        // Not tied to the agent's connection: some hang up once they have the text, before the token count.
      }).catch((e: Error) => new Response(e.message, { status: 503 }));
      if (!RETRY.has(res.status) || attempt === 7 || signal.aborted) {
        usage.waitedMs += waited;
        return res;
      }
      const pause = Number(res.headers.get('retry-after')) * 1000 || Math.min(30_000, 1500 * 2 ** attempt);
      await res.body?.cancel();
      await Bun.sleep(pause);
      waited += Date.now() - sent;
    }
  }

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    async fetch(req) {
      const [, run = '', ...rest] = new URL(req.url).pathname.split('/');
      const usage = runs.get(run);
      if (!usage) return new Response('unknown run', { status: 404 });
      const path = rest.join('/');
      if (path.endsWith('models')) return Response.json({ object: 'list', data: [{ id: upstream.model, object: 'model' }] });
      if (!path.endsWith('chat/completions')) return new Response(`not served: ${path}`, { status: 404 });

      const asked: any = await req.json();
      const body = { ...asked, model: upstream.model };
      for (const key of EXTRAS) if (!upstream.accepts?.includes(key)) delete body[key];
      if (body.stream) body.stream_options = { include_usage: true };
      if (body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
        delete body.max_completion_tokens;
      }
      body.messages = body.messages.map(({ reasoning_content, reasoning, reasoning_details: _, ...m }: any) => {
        const thinking = reasoning_content ?? reasoning;
        if (thinking && upstream.thinking) return { ...m, content: structured(thinking, m.content) };
        return m.role === 'developer' ? { ...m, role: 'system' } : m;
      });

      const res = await forward(body, usage, req.signal);
      usage.requests++;
      const main = Array.isArray(asked.tools) && asked.tools.length > 0;
      if (main) usage.lastMessages = body.messages;
      if (!res.ok || !res.body) {
        const text = await res.text();
        usage.rejected.push(`${res.status} ${text.slice(0, 300)}`);
        return new Response(text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'text/plain' } });
      }
      const [toAgent, toUs] = res.body.pipeThrough(common()).tee();
      void read(toUs, usage, main).catch(() => void usage.uncounted++);
      return new Response(toAgent, { status: 200, headers: { 'content-type': res.headers.get('content-type') ?? 'text/event-stream' } });
    },
  });

  return {
    open(run: string): string {
      runs.set(run, { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, uncounted: 0, waitedMs: 0, rejected: [], lastMessages: [], lastReply: '', calls: [] });
      return `http://127.0.0.1:${server.port}/${run}/v1`;
    },
    /** What the run used. Later requests from it are refused. */
    close(run: string): Usage {
      const usage = runs.get(run)!;
      runs.delete(run);
      return usage;
    },
    stop: () => server.stop(true),
  };
}

/**
 * Mistral sends thinking as structured content, which clients for the common format cannot read.
 * Everyone gets it the way other providers send it: text as a string, thinking in `reasoning_content`.
 */
function common(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = '';
  const line = (l: string): string => {
    const json = l.startsWith('data: ') ? l.slice(6) : l;
    if (!json.startsWith('{') || !json.includes('"thinking"')) return l;
    try {
      const data = JSON.parse(json);
      for (const choice of data.choices ?? []) {
        const part = choice.delta ?? choice.message;
        if (!Array.isArray(part?.content)) continue;
        const thinking = part.content.flatMap((c: any) => (c.type === 'thinking' ? [plain(c.thinking)] : [])).join('');
        part.content = plain(part.content);
        if (thinking) part.reasoning_content = thinking;
      }
      return (json === l ? '' : 'data: ') + JSON.stringify(data);
    } catch {
      return l;
    }
  };
  return new TransformStream({
    transform(chunk, out) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
      rest = lines.pop()!;
      if (lines.length > 0) out.enqueue(encoder.encode(lines.map((l) => line(l) + '\n').join('')));
    },
    flush: (out) => out.enqueue(encoder.encode(line(rest))),
  });
}

/** The way back, for agents that show the model its own thinking again. */
const structured = (thinking: string, text: unknown) => [
  { type: 'thinking', thinking: [{ type: 'text', text: thinking }] },
  ...(text ? [{ type: 'text', text: plain(text) }] : []),
];

const plain = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: any) => (c?.type === 'text' ? c.text : '')).join('') : '';

/** Count a reply's tokens and note its text and tool calls. */
async function read(stream: ReadableStream<Uint8Array>, usage: Usage, main: boolean): Promise<void> {
  const raw = await new Response(stream).text();
  const events = raw.startsWith('{') ? [raw] : raw.split('\n').filter((l) => l.startsWith('data: {')).map((l) => l.slice(6));
  let text = '';
  let counted = false;
  const calls: { name: string; args: string }[] = [];
  for (const event of events) {
    const data = JSON.parse(event);
    if (data.usage) {
      counted = true;
      usage.inputTokens += data.usage.prompt_tokens ?? 0;
      usage.outputTokens += data.usage.completion_tokens ?? 0;
      usage.cachedTokens += data.usage.prompt_tokens_details?.cached_tokens ?? 0;
    }
    const part = data.choices?.[0]?.delta ?? data.choices?.[0]?.message;
    text += plain(part?.content);
    for (const [i, call] of (part?.tool_calls ?? []).entries()) {
      const slot = (calls[call.index ?? i] ??= { name: '', args: '' });
      slot.name += call.function?.name ?? '';
      slot.args += call.function?.arguments ?? '';
    }
  }
  if (!counted) usage.uncounted++;
  if (!main) return;
  if (text.trim()) usage.lastReply = text;
  usage.calls.push(...calls.filter(Boolean).map((c) => `${c.name} ${c.args}`));
}
