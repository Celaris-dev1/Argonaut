import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { OutputWriter } from '../src/cli/output';
import type { StreamJsonEvent } from '../src/cli/output';

// ---------------------------------------------------------------------------
// Minimal in-test event bus. `src/cli/output.ts` only imports *types* from the
// rest of the tree, so the writer can be exercised in complete isolation.
// ---------------------------------------------------------------------------

type Handler = (payload: any) => void;

class FakeBus {
  private handlers = new Map<string, Set<Handler>>();

  on(name: string, fn: Handler): () => void {
    let set = this.handlers.get(name);
    if (!set) {
      set = new Set();
      this.handlers.set(name, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
    };
  }

  emit(name: string, payload: any): void {
    const set = this.handlers.get(name);
    if (!set) return;
    for (const fn of [...set]) fn(payload);
  }

  listenerCount(name: string): number {
    return this.handlers.get(name)?.size ?? 0;
  }

  totalListeners(): number {
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }
}

const SESSION = 'ses_test123';

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

function textPart(text: string) {
  return { type: 'text' as const, text };
}

function toolCallPart(id: string, name: string, input: Record<string, unknown>) {
  return { type: 'tool_call' as const, id, name, input };
}

function toolResultPart(callId: string, text: string) {
  return {
    type: 'tool_result' as const,
    callId,
    output: { text },
  };
}

function finalResult(overrides: Partial<Parameters<OutputWriter['final']>[0]> = {}) {
  return {
    result: 'all done',
    session_id: SESSION,
    cost: 0.0123,
    usage,
    permission_denials: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// stdout / stderr capture
// ---------------------------------------------------------------------------

let out: string[] = [];
let err: string[] = [];
let origOut: typeof process.stdout.write;
let origErr: typeof process.stderr.write;

beforeEach(() => {
  out = [];
  err = [];
  origOut = process.stdout.write.bind(process.stdout);
  origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (chunk: any) => {
    out.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    err.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  };
});

afterEach(() => {
  (process.stdout as any).write = origOut;
  (process.stderr as any).write = origErr;
});

function stdout(): string {
  return out.join('');
}

function stderr(): string {
  return err.join('');
}

function jsonLines(): StreamJsonEvent[] {
  return stdout()
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as StreamJsonEvent);
}

// ---------------------------------------------------------------------------
// text format
// ---------------------------------------------------------------------------

describe('OutputWriter — text format', () => {
  test('streams assistant text to stdout as parts arrive', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hello'),
      delta: 'Hello',
    });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hello world'),
      delta: ' world',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.001 });

    expect(stdout()).toBe('Hello world');
    expect(stderr()).toBe('');
  });

  test('routes tool activity to stderr, not stdout', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('tool.start', {
      sessionId: SESSION,
      callId: 'tool_1',
      name: 'read',
      input: { path: 'src/math.ts' },
    });
    bus.emit('tool.end', {
      sessionId: SESSION,
      callId: 'tool_1',
      output: { text: 'file body' },
      isError: false,
      durationMs: 12,
    });

    expect(stdout()).toBe('');
    expect(stderr()).toContain('[tool] read');
    expect(stderr()).toContain('src/math.ts');
  });

  test('reports tool errors on stderr', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('tool.start', { sessionId: SESSION, callId: 'tool_9', name: 'edit', input: {} });
    bus.emit('tool.end', {
      sessionId: SESSION,
      callId: 'tool_9',
      output: { text: 'no unique match' },
      isError: true,
      durationMs: 3,
    });

    expect(stderr()).toContain('[tool error] edit: no unique match');
  });

  test('final() prints the result when nothing was streamed', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    w.final(finalResult({ result: 'fixed the bug' }));

    expect(stdout()).toBe('fixed the bug\n');
  });

  test('final() does not duplicate text that was already streamed', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('fixed the bug\n'),
      delta: 'fixed the bug\n',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.001 });

    w.final(finalResult({ result: 'fixed the bug' }));

    expect(stdout()).toBe('fixed the bug\n');
  });

  test('final() does not re-print the last turn of a multi-turn session', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    for (const [id, text] of [
      ['msg_1', 'first'],
      ['msg_2', 'second'],
    ] as const) {
      bus.emit('message.start', { sessionId: SESSION, messageId: id, role: 'assistant' });
      bus.emit('message.part', { sessionId: SESSION, messageId: id, part: textPart(text), delta: text });
      bus.emit('message.end', { sessionId: SESSION, messageId: id, usage, costUsd: 0 });
    }

    w.final(finalResult({ result: 'second' }));

    expect(stdout()).toBe('firstsecond\n');
  });

  test('handles cumulative part snapshots without duplicating text', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hel') });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hello') });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hello world') });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0 });

    expect(stdout()).toBe('Hello world');
  });

  test('collapses cumulative snapshots into a single part in stream-json', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hel') });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hello') });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0 });

    const assistant = jsonLines().find((e) => e.type === 'assistant');
    expect((assistant!.message as any).parts).toEqual([textPart('Hello')]);
  });

  test('emits incremental stream_event deltas for cumulative snapshots', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', true);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hel') });
    bus.emit('message.part', { sessionId: SESSION, messageId: 'msg_1', part: textPart('Hello') });

    const deltas = jsonLines().filter((e) => e.type === 'stream_event');
    expect(deltas.map((d) => (d.event as any).delta.text)).toEqual(['Hel', 'lo']);
  });

  test('final() appends a trailing newline when the stream did not end with one', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('partial'),
      delta: 'partial',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.001 });

    w.final(finalResult({ result: 'partial' }));

    expect(stdout()).toBe('partial\n');
  });

  test('ignores user message text on stdout', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_u', role: 'user' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_u',
      part: textPart('please fix it'),
      delta: 'please fix it',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_u', usage, costUsd: 0 });

    expect(stdout()).toBe('');
  });

  test('reports permission denials on stderr', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);

    bus.emit('permission.request', {
      sessionId: SESSION,
      req: { id: 'prm_1', action: 'shell', pattern: 'rm -rf *', detail: {}, sessionId: SESSION },
    });
    bus.emit('permission.reply', { sessionId: SESSION, requestId: 'prm_1', reply: 'reject' });

    expect(stderr()).toContain('[permission denied] shell(rm -rf *)');
  });
});

// ---------------------------------------------------------------------------
// json format
// ---------------------------------------------------------------------------

describe('OutputWriter — json format', () => {
  test('emits nothing until final(), then one JSON object', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('json', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('hi'),
      delta: 'hi',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.001 });
    bus.emit('tool.start', { sessionId: SESSION, callId: 'tool_1', name: 'read', input: {} });

    expect(stdout()).toBe('');

    w.final(finalResult());

    const parsed = JSON.parse(stdout());
    expect(parsed.type).toBe('result');
    expect(parsed.subtype).toBe('success');
    expect(parsed.result).toBe('all done');
    expect(parsed.session_id).toBe(SESSION);
    expect(parsed.cost).toBeCloseTo(0.0123, 10);
    expect(parsed.usage).toEqual(usage);
    expect(parsed.permission_denials).toEqual([]);
    expect(parsed.is_error).toBe(false);
  });

  test('json output is a single line', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('json', false);
    w.attach(bus as any, SESSION);
    w.final(finalResult());

    expect(stdout().split('\n').filter((l) => l.length > 0)).toHaveLength(1);
  });

  test('passes permission denials through verbatim', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('json', false);
    w.attach(bus as any, SESSION);

    const denial = {
      id: 'prm_1',
      action: 'shell',
      pattern: 'git push *',
      detail: { argv: ['git', 'push'] },
      sessionId: SESSION,
    };
    w.final(finalResult({ permission_denials: [denial] }));

    const parsed = JSON.parse(stdout());
    expect(parsed.permission_denials).toHaveLength(1);
    expect(parsed.permission_denials[0]).toEqual(denial);
  });
});

// ---------------------------------------------------------------------------
// stream-json format
// ---------------------------------------------------------------------------

describe('OutputWriter — stream-json format', () => {
  test('emits a system/init event on attach', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    const events = jsonLines();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'system', subtype: 'init', session_id: SESSION });
  });

  test('emits assistant, tool_use, tool_result and result events', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: toolCallPart('tool_1', 'read', { path: 'src/math.ts' }),
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.002 });

    bus.emit('tool.start', {
      sessionId: SESSION,
      callId: 'tool_1',
      name: 'read',
      input: { path: 'src/math.ts' },
    });
    bus.emit('tool.end', {
      sessionId: SESSION,
      callId: 'tool_1',
      output: { text: 'export const add = (a,b) => a*b' },
      isError: false,
      durationMs: 7,
    });

    w.final(finalResult());

    const events = jsonLines();
    const types = events.map((e) => e.type);
    expect(types).toEqual(['system', 'assistant', 'tool_use', 'tool_result', 'result']);

    const assistant = events[1]!;
    expect(assistant.session_id).toBe(SESSION);
    expect((assistant.message as any).role).toBe('assistant');
    expect((assistant.message as any).parts).toHaveLength(1);
    expect(assistant.usage).toEqual(usage);
    expect(assistant.cost_usd).toBeCloseTo(0.002, 10);

    const toolUse = events[2];
    expect(toolUse).toMatchObject({
      type: 'tool_use',
      id: 'tool_1',
      name: 'read',
      input: { path: 'src/math.ts' },
    });

    const toolResult = events[3];
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tool_1',
      name: 'read',
      content: 'export const add = (a,b) => a*b',
      is_error: false,
      duration_ms: 7,
    });

    const result = events[4]!;
    expect(result).toMatchObject({
      type: 'result',
      subtype: 'success',
      result: 'all done',
      session_id: SESSION,
      is_error: false,
    });
    expect(result.cost).toBeCloseTo(0.0123, 10);
    expect(result.usage).toEqual(usage);
    expect(result.permission_denials).toEqual([]);
  });

  test('emits user events for user messages', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_u', role: 'user' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_u',
      part: textPart('fix the bug'),
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_u', usage, costUsd: 0 });

    const events = jsonLines();
    expect(events.map((e) => e.type)).toEqual(['system', 'user']);
    expect((events[1]!.message as any).parts[0]).toEqual(textPart('fix the bug'));
  });

  test('emits api_retry for loop.retry', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('loop.retry', {
      sessionId: SESSION,
      attempt: 2,
      error: 'provider.http 503',
      nextDelayMs: 2000,
    });

    const retry = jsonLines().find((e) => e.type === 'api_retry');
    expect(retry).toMatchObject({
      type: 'api_retry',
      attempt: 2,
      error: 'provider.http 503',
      delay_ms: 2000,
    });
  });

  test('emits permission_denied only for rejected replies', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    const req = {
      id: 'prm_1',
      action: 'shell',
      pattern: 'git push *',
      detail: { argv: ['git', 'push'] },
      sessionId: SESSION,
    };
    bus.emit('permission.request', { sessionId: SESSION, req });
    bus.emit('permission.reply', { sessionId: SESSION, requestId: 'prm_1', reply: 'once' });
    bus.emit('permission.request', { sessionId: SESSION, req: { ...req, id: 'prm_2' } });
    bus.emit('permission.reply', { sessionId: SESSION, requestId: 'prm_2', reply: 'reject' });

    const denied = jsonLines().filter((e) => e.type === 'permission_denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      type: 'permission_denied',
      request_id: 'prm_2',
      action: 'shell',
      pattern: 'git push *',
      reply: 'reject',
    });
  });

  test('does not emit stream_event deltas unless includePartial is set', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hel'),
      delta: 'Hel',
    });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hello'),
      delta: 'lo',
    });

    expect(jsonLines().filter((e) => e.type === 'stream_event')).toHaveLength(0);
  });

  test('emits stream_event deltas when includePartial is set', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', true);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hel'),
      delta: 'Hel',
    });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('Hello'),
      delta: 'lo',
    });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: { type: 'reasoning', text: 'think' },
      delta: 'think',
    });

    const deltas = jsonLines().filter((e) => e.type === 'stream_event');
    expect(deltas).toHaveLength(3);
    expect((deltas[0]!.event as any).delta).toEqual({ type: 'text_delta', text: 'Hel' });
    expect((deltas[1]!.event as any).delta).toEqual({ type: 'text_delta', text: 'lo' });
    expect((deltas[2]!.event as any).delta).toEqual({ type: 'thinking_delta', thinking: 'think' });
  });

  test('every line is independently parseable JSON (NDJSON)', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', true);
    w.attach(bus as any, SESSION);

    bus.emit('message.start', { sessionId: SESSION, messageId: 'msg_1', role: 'assistant' });
    bus.emit('message.part', {
      sessionId: SESSION,
      messageId: 'msg_1',
      part: textPart('multi\nline\ntext'),
      delta: 'multi\nline\ntext',
    });
    bus.emit('message.end', { sessionId: SESSION, messageId: 'msg_1', usage, costUsd: 0.001 });
    w.final(finalResult({ result: 'multi\nline\ntext' }));

    const lines = stdout().split('\n').filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// lifecycle / cross-cutting
// ---------------------------------------------------------------------------

describe('OutputWriter — lifecycle', () => {
  test('ignores events from other sessions', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    bus.emit('tool.start', {
      sessionId: 'ses_other',
      callId: 'tool_x',
      name: 'read',
      input: {},
    });
    bus.emit('tool.start', {
      sessionId: SESSION,
      callId: 'tool_y',
      name: 'write',
      input: {},
    });

    const toolUses = jsonLines().filter((e) => e.type === 'tool_use');
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]!.id).toBe('tool_y');
  });

  test('final() is idempotent', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('json', false);
    w.attach(bus as any, SESSION);

    w.final(finalResult());
    w.final(finalResult());

    expect(stdout().split('\n').filter((l) => l.length > 0)).toHaveLength(1);
  });

  test('detaches bus listeners after final()', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);

    expect(bus.totalListeners()).toBeGreaterThan(0);
    w.final(finalResult());
    expect(bus.totalListeners()).toBe(0);

    const before = stdout();
    bus.emit('tool.start', { sessionId: SESSION, callId: 'tool_1', name: 'read', input: {} });
    expect(stdout()).toBe(before);
  });

  test('re-attaching replaces previous subscriptions', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('stream-json', false);
    w.attach(bus as any, SESSION);
    const first = bus.totalListeners();
    w.attach(bus as any, SESSION);
    expect(bus.totalListeners()).toBe(first);
  });

  test('text format writes nothing for a silent session', () => {
    const bus = new FakeBus();
    const w = new OutputWriter('text', false);
    w.attach(bus as any, SESSION);
    w.final(finalResult({ result: '' }));
    expect(stdout()).toBe('');
    expect(stderr()).toBe('');
  });
});
