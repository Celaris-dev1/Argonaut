import { describe, expect, test } from 'bun:test';
import { EventBus, bus, type EventMap, type EventName } from '../src/core/event-bus';

const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

function collect(bus: EventBus) {
  const seen: Array<{ name: EventName; payload: any; ts: number }> = [];
  const iterable = bus.subscribe();
  const iterator = iterable[Symbol.asyncIterator]();
  const pump = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      seen.push(next.value);
    }
  })();
  return { seen, iterator, pump };
}

describe('EventBus.on / emit', () => {
  test('delivers typed payloads to the matching event only', () => {
    const b = new EventBus();
    const starts: EventMap['session.start'][] = [];
    const ends: EventMap['session.end'][] = [];
    b.on('session.start', (p) => starts.push(p));
    b.on('session.end', (p) => ends.push(p));

    b.emit('session.start', { sessionId: 'ses_1' });
    b.emit('session.end', { sessionId: 'ses_1', reason: 'done' });

    expect(starts).toEqual([{ sessionId: 'ses_1' }]);
    expect(ends).toEqual([{ sessionId: 'ses_1', reason: 'done' }]);
  });

  test('fans out to multiple listeners in registration order', () => {
    const b = new EventBus();
    const order: string[] = [];
    b.on('loop.budget', () => order.push('a'));
    b.on('loop.budget', () => order.push('b'));
    b.on('loop.budget', () => order.push('c'));
    b.emit('loop.budget', { sessionId: 'ses_1', spent: 1 });
    expect(order).toEqual(['a', 'b', 'c']);
  });

  test('emit with no listeners is a no-op', () => {
    const b = new EventBus();
    expect(() => b.emit('session.start', { sessionId: 'ses_x' })).not.toThrow();
  });

  test('unsubscribe stops delivery and is idempotent', () => {
    const b = new EventBus();
    let count = 0;
    const off = b.on('message.start', () => count++);
    b.emit('message.start', { sessionId: 's', messageId: 'm', role: 'user' });
    off();
    off();
    b.emit('message.start', { sessionId: 's', messageId: 'm', role: 'user' });
    expect(count).toBe(1);
  });

  test('unsubscribing during dispatch does not skip siblings', () => {
    const b = new EventBus();
    const seen: string[] = [];
    const offA = b.on('tool.start', () => {
      seen.push('a');
      offA();
    });
    b.on('tool.start', () => seen.push('b'));
    b.emit('tool.start', { sessionId: 's', callId: 'c', name: 'read', input: {} });
    expect(seen).toEqual(['a', 'b']);
    b.emit('tool.start', { sessionId: 's', callId: 'c', name: 'read', input: {} });
    expect(seen).toEqual(['a', 'b', 'b']);
  });

  test('subscribing during dispatch does not fire for the in-flight event', () => {
    const b = new EventBus();
    const seen: string[] = [];
    b.on('snapshot.created', () => {
      seen.push('first');
      b.on('snapshot.created', () => seen.push('late'));
    });
    b.emit('snapshot.created', { sessionId: 's', snapshotId: 'snap_1' });
    expect(seen).toEqual(['first']);
    b.emit('snapshot.created', { sessionId: 's', snapshotId: 'snap_2' });
    expect(seen).toEqual(['first', 'first', 'late']);
  });

  test('a throwing listener does not starve siblings; first error rethrown', () => {
    const b = new EventBus();
    const seen: string[] = [];
    const boom = new Error('boom');
    b.on('loop.retry', () => {
      seen.push('a');
      throw boom;
    });
    b.on('loop.retry', () => seen.push('b'));

    expect(() => b.emit('loop.retry', { sessionId: 's', attempt: 1, error: 'x', nextDelayMs: 1 })).toThrow(boom);
    expect(seen).toEqual(['a', 'b']);
  });

  test('multiple listener failures surface as AggregateError', () => {
    const b = new EventBus();
    b.on('loop.compact', () => {
      throw new Error('one');
    });
    b.on('loop.compact', () => {
      throw new Error('two');
    });
    let caught: unknown;
    try {
      b.emit('loop.compact', { sessionId: 's', phase: 'pre', keptTokens: 0 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toHaveLength(2);
  });

  test('re-entrant emit from a listener is delivered', () => {
    const b = new EventBus();
    const seen: string[] = [];
    b.on('message.end', () => {
      seen.push('end');
      b.emit('session.end', { sessionId: 's', reason: 'after' });
    });
    b.on('session.end', (p) => seen.push(p.reason));
    b.emit('message.end', { sessionId: 's', messageId: 'm', usage, costUsd: 0 });
    expect(seen).toEqual(['end', 'after']);
  });

  test('listener registry is cleaned up after all unsubscribes', () => {
    const b = new EventBus();
    const offs = [
      b.on('tool.end', () => {}),
      b.on('tool.end', () => {}),
    ];
    for (const off of offs) off();
    // No public introspection: assert behaviourally that nothing is delivered.
    let count = 0;
    b.emit('tool.end', { sessionId: 's', callId: 'c', output: { text: '' }, isError: false, durationMs: 1 });
    expect(count).toBe(0);
    b.on('tool.end', () => count++);
    b.emit('tool.end', { sessionId: 's', callId: 'c', output: { text: '' }, isError: false, durationMs: 1 });
    expect(count).toBe(1);
  });
});

describe('EventBus.subscribe', () => {
  test('streams events with name, payload and timestamp', async () => {
    const b = new EventBus();
    const { seen, iterator, pump } = collect(b);
    const before = Date.now();

    b.emit('session.start', { sessionId: 'ses_1' });
    b.emit('message.part', { sessionId: 'ses_1', messageId: 'msg_1', part: { type: 'text', text: 'hi' }, delta: 'hi' });
    await Promise.resolve();
    await Promise.resolve();

    expect(seen).toHaveLength(2);
    const [first, second] = seen;
    expect(first?.name).toBe('session.start');
    expect(first?.payload).toEqual({ sessionId: 'ses_1' });
    expect(second?.payload.delta).toBe('hi');
    expect(typeof first?.ts).toBe('number');
    expect(first?.ts).toBeGreaterThanOrEqual(before);

    await iterator.return?.();
    await pump;
  });

  test('buffers events emitted before the first next() call', async () => {
    const b = new EventBus();
    const iterable = b.subscribe();
    b.emit('session.start', { sessionId: 'ses_1' });
    b.emit('session.end', { sessionId: 'ses_1', reason: 'done' });

    const iterator = iterable[Symbol.asyncIterator]();
    const first = await iterator.next();
    const second = await iterator.next();
    expect(first.value?.name).toBe('session.start');
    expect(second.value?.name).toBe('session.end');
    await iterator.return?.();
  });

  test('next() resolves when an event arrives later', async () => {
    const b = new EventBus();
    const iterator = b.subscribe()[Symbol.asyncIterator]();
    const pending = iterator.next();
    b.emit('loop.budget', { sessionId: 's', spent: 3, limit: 10 });
    const result = await pending;
    expect(result.done).toBe(false);
    expect(result.value?.payload).toEqual({ sessionId: 's', spent: 3, limit: 10 });
    await iterator.return?.();
  });

  test('return() ends the iterator and releases the subscription', async () => {
    const b = new EventBus();
    const iterator = b.subscribe()[Symbol.asyncIterator]();
    const pending = iterator.next();
    const closed = await iterator.return?.();
    expect(closed?.done).toBe(true);
    expect((await pending).done).toBe(true);

    // Emitting after close must not throw or resurrect the subscriber.
    b.emit('session.start', { sessionId: 'ses_after' });
    expect((await iterator.next()).done).toBe(true);
  });

  test('return() discards events buffered before termination', async () => {
    const b = new EventBus();
    const iterator = b.subscribe()[Symbol.asyncIterator]();
    b.emit('session.start', { sessionId: 'ses_1' });
    b.emit('session.end', { sessionId: 'ses_1', reason: 'done' });
    await iterator.return?.();
    // Buffered-but-unread events must not leak out after the iterator closed.
    expect((await iterator.next()).done).toBe(true);
  });

  test('break out of for-await releases the subscription', async () => {
    const b = new EventBus();
    const iterable = b.subscribe();
    const seen: EventName[] = [];

    const run = (async () => {
      for await (const ev of iterable) {
        seen.push(ev.name);
        if (seen.length === 2) break;
      }
    })();

    b.emit('session.start', { sessionId: 's' });
    b.emit('message.start', { sessionId: 's', messageId: 'm', role: 'user' });
    await run;

    b.emit('session.end', { sessionId: 's', reason: 'x' });
    expect(seen).toEqual(['session.start', 'message.start']);
  });

  test('throw() rejects and releases the subscription', async () => {
    const b = new EventBus();
    const iterator = b.subscribe()[Symbol.asyncIterator]();
    await expect(iterator.throw?.(new Error('nope'))).rejects.toThrow('nope');
    expect((await iterator.next()).done).toBe(true);
    b.emit('session.start', { sessionId: 's' });
    expect((await iterator.next()).done).toBe(true);
  });

  test('a fresh iterator from the same iterable continues the stream', async () => {
    const b = new EventBus();
    const iterable = b.subscribe();
    b.emit('session.start', { sessionId: 's1' });
    const first = iterable[Symbol.asyncIterator]();
    expect((await first.next()).value?.payload).toEqual({ sessionId: 's1' });

    b.emit('session.end', { sessionId: 's1', reason: 'r' });
    const second = iterable[Symbol.asyncIterator]();
    expect((await second.next()).value?.name).toBe('session.end');
    await second.return?.();
  });

  test('multiple subscribers each receive every event', async () => {
    const b = new EventBus();
    const a = collect(b);
    const c = collect(b);
    b.emit('tool.start', { sessionId: 's', callId: 'c1', name: 'read', input: { path: 'x' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(a.seen).toHaveLength(1);
    expect(c.seen).toHaveLength(1);
    expect(a.seen[0]?.payload.callId).toBe('c1');
    await a.iterator.return?.();
    await c.iterator.return?.();
  });

  test('subscriber sees events emitted by a listener', async () => {
    const b = new EventBus();
    const { seen, iterator } = collect(b);
    b.on('permission.request', (p) => {
      b.emit('permission.reply', { sessionId: p.sessionId, requestId: p.req.id, reply: 'once' });
    });
    b.emit('permission.request', {
      sessionId: 's',
      req: { id: 'prm_1', action: 'shell', pattern: 'git push *', detail: {}, sessionId: 's' },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen.map((e) => e.name)).toEqual(['permission.request', 'permission.reply']);
    await iterator.return?.();
  });

  test('a throwing listener still lets subscribers receive the event', async () => {
    const b = new EventBus();
    const { seen, iterator } = collect(b);
    b.on('session.start', () => {
      throw new Error('listener blew up');
    });
    expect(() => b.emit('session.start', { sessionId: 's' })).toThrow('listener blew up');
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    await iterator.return?.();
  });

  test('stalled subscriber drops oldest events past the buffer cap', async () => {
    const b = new EventBus();
    const iterator = b.subscribe()[Symbol.asyncIterator]();
    for (let i = 0; i < 10_050; i++) b.emit('loop.budget', { sessionId: 's', spent: i });
    const first = await iterator.next();
    expect(first.value?.payload.spent).toBe(50);
    await iterator.return?.();
  });
});

describe('shared bus singleton', () => {
  test('is an EventBus and is stable across imports', () => {
    expect(bus).toBeInstanceOf(EventBus);
    const seen: string[] = [];
    const off = bus.on('session.start', (p) => seen.push(p.sessionId));
    bus.emit('session.start', { sessionId: 'ses_shared' });
    off();
    expect(seen).toEqual(['ses_shared']);
  });
});
