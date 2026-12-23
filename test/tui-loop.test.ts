import { describe, expect, test } from 'bun:test';
import { EventBus } from '../src/core/event-bus';
import type { StreamDelta } from '../src/providers/interface';
import type { ImagePart, Message, Part, SessionMeta, Usage } from '../src/core/types';
import type { PermissionRequest } from '../src/permissions/engine';
import { TuiRunLoop } from '../src/tui/runloop';
import type { RunLoopClient, RunLoopHost } from '../src/tui/runloop';

/* ------------------------------------------------------------------ */
/* Fake provider                                                       */
/* ------------------------------------------------------------------ */

/**
 * A deterministic, offline provider. Each `stream()` call replays the scripted
 * deltas for the prompt it was given, so tests can assert exactly what the run
 * loop saw without any network or timers.
 */
class FakeProvider {
  readonly requests: Array<{ text: string; images: ImagePart[] }> = [];
  private readonly scripts = new Map<string, StreamDelta[]>();
  private readonly gates = new Map<string, Promise<void>>();

  script(prompt: string, deltas: StreamDelta[]): void {
    this.scripts.set(prompt, deltas);
  }

  /** Hold the stream for `prompt` open until the returned release fn is called. */
  gate(prompt: string): () => void {
    let release!: () => void;
    const p = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gates.set(prompt, p);
    return release;
  }

  async *stream(req: { text: string; images: ImagePart[] }): AsyncIterable<StreamDelta> {
    this.requests.push({ text: req.text, images: req.images });
    const gate = this.gates.get(req.text);
    if (gate) await gate;
    const deltas = this.scripts.get(req.text) ?? [
      { type: 'text', text: `echo: ${req.text}` },
      { type: 'done', finishReason: 'stop' },
    ];
    for (const d of deltas) yield d;
  }
}

/* ------------------------------------------------------------------ */
/* Fake client                                                         */
/* ------------------------------------------------------------------ */

const USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

class FakeClient implements RunLoopClient {
  readonly bus = new EventBus();
  readonly provider = new FakeProvider();
  readonly calls: Array<{ kind: string; sessionId: string; text?: string }> = [];
  readonly created: SessionMeta[] = [];
  private readonly sessions = new Map<string, string[]>();
  private nextSession = 1;

  async createSession(): Promise<SessionMeta> {
    const id = `ses_${this.nextSession++}`;
    const meta: SessionMeta = {
      id,
      projectDir: '/tmp/project',
      title: 'test',
      agent: 'build',
      model: 'fake/model',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      archived: false,
    };
    this.created.push(meta);
    this.sessions.set(id, []);
    return meta;
  }

  async prompt(sessionId: string, text: string, images?: ImagePart[]): Promise<void> {
    this.calls.push({ kind: 'prompt', sessionId, text });
    const messageId = `msg_${this.calls.length}`;
    this.bus.emit('message.start', { sessionId, messageId, role: 'assistant' });

    let acc = '';
    const pendingCalls: string[] = [];
    for await (const delta of this.provider.stream({ text, images: images ?? [] })) {
      if (delta.type === 'text') {
        acc += delta.text ?? '';
        const part: Part = { type: 'text', text: acc };
        this.bus.emit('message.part', { sessionId, messageId, part, delta: delta.text });
      } else if (delta.type === 'reasoning') {
        const part: Part = { type: 'reasoning', text: delta.text ?? '' };
        this.bus.emit('message.part', { sessionId, messageId, part, delta: delta.text });
      } else if (delta.type === 'tool_call_start') {
        const part: Part = {
          type: 'tool_call',
          id: delta.callId ?? 'call_1',
          name: delta.name ?? 'edit',
          input: {},
        };
        this.bus.emit('message.part', { sessionId, messageId, part });
        pendingCalls.push(delta.callId ?? 'call_1');
        this.bus.emit('tool.start', {
          sessionId,
          callId: delta.callId ?? 'call_1',
          name: delta.name ?? 'edit',
          input: {},
        });
      } else if (delta.type === 'done') {
        for (const callId of pendingCalls) {
          this.bus.emit('tool.end', {
            sessionId,
            callId,
            output: { text: 'ok' },
            isError: false,
            durationMs: 1,
          });
        }
        this.bus.emit('message.end', { sessionId, messageId, usage: USAGE, costUsd: 0.001 });
      } else if (delta.type === 'error') {
        throw new Error(delta.error ?? 'provider error');
      }
    }
  }

  interrupt(sessionId: string): void {
    this.calls.push({ kind: 'interrupt', sessionId });
  }

  steer(sessionId: string, text: string): void {
    this.calls.push({ kind: 'steer', sessionId, text });
  }

  queueMessage(sessionId: string, text: string): void {
    this.calls.push({ kind: 'queue', sessionId, text });
    const q = this.sessions.get(sessionId) ?? [];
    q.push(text);
    this.sessions.set(sessionId, q);
  }

  queued(sessionId: string): string[] {
    return [...(this.sessions.get(sessionId) ?? [])];
  }

  kinds(): string[] {
    return this.calls.map((c) => c.kind);
  }
}

/* ------------------------------------------------------------------ */
/* Recording host                                                      */
/* ------------------------------------------------------------------ */

class RecordingHost implements RunLoopHost {
  readonly appended: Message[] = [];
  readonly updated: Message[] = [];
  readonly toasts: Array<{ msg: string; kind?: 'info' | 'error' }> = [];
  readonly tools: Array<{ phase: 'start' | 'end'; callId: string }> = [];
  readonly permissions: PermissionRequest[] = [];
  readonly queuedSnapshots: string[][] = [];
  readonly steers: string[] = [];
  answered = 0;
  busyStates: boolean[] = [];

  appendMessage(m: Message): void {
    this.appended.push(m);
  }
  updateMessage(m: Message): void {
    this.updated.push(m);
  }
  toast(msg: string, kind?: 'info' | 'error'): void {
    this.toasts.push({ msg, kind });
  }
  setBusy(busy: boolean): void {
    this.busyStates.push(busy);
  }
  onToolStart(e: { callId: string }): void {
    this.tools.push({ phase: 'start', callId: e.callId });
  }
  onToolEnd(e: { callId: string }): void {
    this.tools.push({ phase: 'end', callId: e.callId });
  }
  onPermissionRequest(req: PermissionRequest): void {
    this.permissions.push(req);
  }
  onQueued(texts: string[]): void {
    this.queuedSnapshots.push(texts);
  }
  onAnswered(): void {
    this.answered++;
  }
  onSteer(text: string): void {
    this.steers.push(text);
  }
}

function setup(opts: { sessionId?: string } = {}): {
  client: FakeClient;
  host: RecordingHost;
  loop: TuiRunLoop;
} {
  const client = new FakeClient();
  const host = new RecordingHost();
  const loop = new TuiRunLoop(client, host, opts);
  return { client, host, loop };
}

/** Let pending microtasks (session creation, prompt start) settle. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('TuiRunLoop — submit', () => {
  test('creates a session lazily, appends the user message and streams the reply', async () => {
    const { client, host, loop } = setup();
    client.provider.script('hello', [
      { type: 'text', text: 'hi ' },
      { type: 'text', text: 'there' },
      { type: 'done', finishReason: 'stop' },
    ]);

    await loop.submit('hello');

    expect(client.created).toHaveLength(1);
    expect(loop.currentSessionId()).toBe('ses_1');
    expect(client.calls.filter((c) => c.kind === 'prompt')).toEqual([
      { kind: 'prompt', sessionId: 'ses_1', text: 'hello' },
    ]);

    // First appended message is the user prompt, second is the assistant turn.
    expect(host.appended).toHaveLength(2);
    const user = host.appended[0]!;
    expect(user.role).toBe('user');
    expect(user.parts).toEqual([{ type: 'text', text: 'hello' }]);
    expect(user.sessionId).toBe('ses_1');

    const assistant = host.appended[1]!;
    expect(assistant.role).toBe('assistant');

    // Streaming updates accumulate into a single text part.
    const last = host.updated[host.updated.length - 1]!;
    expect(last.parts).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(last.usage).toEqual(USAGE);
    expect(last.costUsd).toBe(0.001);

    expect(host.busyStates).toEqual([true, false]);
    expect(loop.isBusy()).toBe(false);
  });

  test('reuses an existing session id and never creates one', async () => {
    const { client, host, loop } = setup({ sessionId: 'ses_existing' });
    await loop.submit('ping');

    expect(client.created).toHaveLength(0);
    expect(client.calls[0]).toEqual({ kind: 'prompt', sessionId: 'ses_existing', text: 'ping' });
    expect(host.appended[0]!.sessionId).toBe('ses_existing');
  });

  test('forwards images to the client and into the user message', async () => {
    const { client, host, loop } = setup();
    const img: ImagePart = { type: 'image', mime: 'image/png', data: new Uint8Array([1, 2, 3]) };

    await loop.submit('look', [img]);

    expect(client.provider.requests[0]!.images).toEqual([img]);
    const user = host.appended[0]!;
    expect(user.parts).toContainEqual(img);
  });

  test('ignores empty submissions', async () => {
    const { client, host, loop } = setup();
    await loop.submit('   ');
    expect(client.calls).toHaveLength(0);
    expect(host.appended).toHaveLength(0);
  });

  test('reports provider failures as an error toast and clears busy', async () => {
    const { client, host, loop } = setup();
    client.provider.script('boom', [{ type: 'error', error: 'kaboom' }]);

    await loop.submit('boom');

    expect(host.toasts).toContainEqual({ msg: 'kaboom', kind: 'error' });
    expect(loop.isBusy()).toBe(false);
    expect(host.busyStates).toEqual([true, false]);
  });
});

describe('TuiRunLoop — steering', () => {
  test('Enter during a turn steers instead of starting a new turn', async () => {
    const { client, host, loop } = setup();
    const release = client.provider.gate('first');

    const turn = loop.submit('first');
    expect(loop.isBusy()).toBe(true);
    await flush();

    await loop.submit('second thought');

    expect(client.kinds()).toEqual(['prompt', 'steer']);
    expect(client.calls[1]).toEqual({
      kind: 'steer',
      sessionId: 'ses_1',
      text: 'second thought',
    });
    expect(host.steers).toEqual(['second thought']);

    release();
    await turn;

    // Only one prompt was issued: the steer did not spawn a second turn.
    expect(client.calls.filter((c) => c.kind === 'prompt')).toHaveLength(1);
    expect(loop.isBusy()).toBe(false);
  });

  test('steer() is a no-op for blank text', () => {
    const { client, loop } = setup({ sessionId: 'ses_1' });
    loop.steer('   ');
    expect(client.calls).toHaveLength(0);
  });
});

describe('TuiRunLoop — queueing', () => {
  test('Ctrl+X Enter queues a message and delivers it as the next turn', async () => {
    const { client, host, loop } = setup();
    const release = client.provider.gate('first');

    const turn = loop.submit('first');
    await flush();
    loop.queue('next please');

    expect(loop.queued()).toEqual(['next please']);
    expect(client.kinds()).toEqual(['prompt', 'queue']);
    expect(host.queuedSnapshots.at(-1)).toEqual(['next please']);

    release();
    await turn;

    // The queued message ran as its own turn after the first settled.
    const prompts = client.calls.filter((c) => c.kind === 'prompt');
    expect(prompts.map((c) => c.text)).toEqual(['first', 'next please']);
    expect(loop.queued()).toEqual([]);
    expect(loop.isBusy()).toBe(false);
  });

  test('queued messages drain in FIFO order', async () => {
    const { client, loop } = setup();
    const release = client.provider.gate('a');

    const turn = loop.submit('a');
    await flush();
    loop.queue('b');
    loop.queue('c');
    expect(loop.queued()).toEqual(['b', 'c']);

    release();
    await turn;

    const prompts = client.calls.filter((c) => c.kind === 'prompt').map((c) => c.text);
    expect(prompts).toEqual(['a', 'b', 'c']);
  });

  test('queueing while idle starts the turn immediately', async () => {
    const { client, loop } = setup({ sessionId: 'ses_1' });
    loop.queue('deferred');
    await flush();
    await flush();

    expect(client.calls.filter((c) => c.kind === 'prompt').map((c) => c.text)).toEqual([
      'deferred',
    ]);
    expect(loop.queued()).toEqual([]);
  });

  test('Up retrieves the most recently queued message', async () => {
    const { client, host, loop } = setup({ sessionId: 'ses_1' });
    const release = client.provider.gate('turn');

    expect(loop.retrieveQueued()).toBeNull();

    const turn = loop.submit('turn');
    await flush();

    loop.queue('one');
    loop.queue('two');

    expect(loop.retrieveQueued()).toBe('two');
    expect(loop.queued()).toEqual(['one']);
    expect(loop.retrieveQueued()).toBe('one');
    expect(loop.retrieveQueued()).toBeNull();
    expect(host.queuedSnapshots.at(-1)).toEqual([]);

    release();
    await turn;
  });

  test('a retrieved message is not delivered as a turn', async () => {
    const { client, loop } = setup();
    const release = client.provider.gate('start');

    const turn = loop.submit('start');
    await flush();
    loop.queue('scratch that');
    expect(loop.retrieveQueued()).toBe('scratch that');

    release();
    await turn;

    const prompts = client.calls.filter((c) => c.kind === 'prompt').map((c) => c.text);
    expect(prompts).toEqual(['start']);
  });
});

describe('TuiRunLoop — interrupt', () => {
  test('cancel() interrupts the in-flight request and keeps partial output', async () => {
    const { client, host, loop } = setup();
    client.provider.script('slow', [
      { type: 'text', text: 'partial' },
      { type: 'done', finishReason: 'stop' },
    ]);
    const release = client.provider.gate('slow');

    const turn = loop.submit('slow');
    await flush();
    loop.cancel();

    expect(client.calls).toContainEqual({ kind: 'interrupt', sessionId: 'ses_1' });
    expect(host.toasts).toContainEqual({ msg: 'interrupted', kind: 'info' });

    release();
    await turn;

    // Partial text survived the interrupt.
    const last = host.updated[host.updated.length - 1]!;
    expect(last.parts).toEqual([{ type: 'text', text: 'partial' }]);
    expect(loop.isBusy()).toBe(false);
  });

  test('an aborted turn does not drain the queue', async () => {
    const { client, loop } = setup();
    const release = client.provider.gate('a');

    const turn = loop.submit('a');
    await flush();
    loop.queue('b');
    loop.cancel();
    release();
    await turn;

    const prompts = client.calls.filter((c) => c.kind === 'prompt').map((c) => c.text);
    expect(prompts).toEqual(['a']);
    // The queued message is still pending for the user to edit or resend.
    expect(loop.queued()).toEqual(['b']);
  });

  test('an AbortError rejection is reported as an interrupt, not an error', async () => {
    const { client, host, loop } = setup({ sessionId: 'ses_1' });
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    client.prompt = async () => {
      throw abort;
    };

    await loop.submit('x');

    expect(host.toasts).toContainEqual({ msg: 'interrupted', kind: 'info' });
    expect(host.toasts.some((t) => t.kind === 'error')).toBe(false);
  });
});

describe('TuiRunLoop — bus mapping', () => {
  test('forwards tool lifecycle events', async () => {
    const { client, host, loop } = setup();
    client.provider.script('edit it', [
      { type: 'tool_call_start', callId: 'call_9', name: 'edit' },
      { type: 'done', finishReason: 'tool_calls' },
    ]);

    await loop.submit('edit it');

    expect(host.tools).toEqual([
      { phase: 'start', callId: 'call_9' },
      { phase: 'end', callId: 'call_9' },
    ]);
  });

  test('forwards permission requests to the host', async () => {
    const { client, host, loop } = setup({ sessionId: 'ses_1' });
    const req: PermissionRequest = {
      id: 'perm_1',
      action: 'edit',
      pattern: 'src/a.ts',
      detail: {},
      sessionId: 'ses_1',
    };

    client.bus.emit('permission.request', { sessionId: 'ses_1', req });

    expect(host.permissions).toEqual([req]);
  });

  test('ignores events from other sessions', () => {
    const { client, host, loop } = setup({ sessionId: 'ses_1' });

    client.bus.emit('message.start', { sessionId: 'ses_other', messageId: 'm1', role: 'assistant' });
    client.bus.emit('message.part', {
      sessionId: 'ses_other',
      messageId: 'm1',
      part: { type: 'text', text: 'nope' },
    });

    expect(host.appended).toHaveLength(0);
    expect(host.updated).toHaveLength(0);
    expect(loop.currentSessionId()).toBe('ses_1');
  });

  test('surfaces retry, compaction and budget notices as toasts', () => {
    const { client, host } = setup({ sessionId: 'ses_1' });

    client.bus.emit('loop.retry', {
      sessionId: 'ses_1',
      attempt: 2,
      error: 'rate limited',
      nextDelayMs: 2000,
    });
    client.bus.emit('loop.compact', { sessionId: 'ses_1', phase: 'pre', keptTokens: 100 });
    client.bus.emit('loop.budget', { sessionId: 'ses_1', spent: 5, limit: 10 });

    expect(host.toasts).toHaveLength(3);
    expect(host.toasts[0]!.msg).toContain('retrying');
    expect(host.toasts[1]!.msg).toContain('compacted');
    expect(host.toasts[2]!.msg).toContain('budget');
  });

  test('dispose() detaches from the bus', () => {
    const { client, host, loop } = setup({ sessionId: 'ses_1' });
    loop.dispose();

    client.bus.emit('message.start', { sessionId: 'ses_1', messageId: 'm1', role: 'assistant' });
    expect(host.appended).toHaveLength(0);

    // Idempotent.
    loop.dispose();
  });
});

describe('TuiRunLoop — answered', () => {
  test('reports once per finished answer, after the queue is empty', async () => {
    const { client, host, loop } = setup();
    const release = client.provider.gate('one');
    const first = loop.submit('one');
    await flush();
    loop.queue('two');
    expect(host.answered).toBe(0);
    release();
    await first;
    expect(client.calls.filter((c) => c.kind === 'prompt')).toHaveLength(2);
    expect(host.answered).toBe(1);
  });

  test('stays silent for an error, an empty reply or an interrupted turn', async () => {
    const { client, host, loop } = setup();
    client.provider.script('bad', [{ type: 'text', text: 'half' }, { type: 'error', error: 'busy' }]);
    client.provider.script('empty', [{ type: 'done', finishReason: 'stop' }]);
    await loop.submit('bad');
    await loop.submit('empty');
    const release = client.provider.gate('slow');
    const slow = loop.submit('slow');
    await flush();
    loop.cancel();
    release();
    await slow;
    expect(host.answered).toBe(0);
  });
});
