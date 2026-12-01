import { describe, expect, test } from 'bun:test';
import { SteeringQueue } from '../src/core/steering';

describe('SteeringQueue', () => {
  test('starts empty with a live signal', () => {
    const q = new SteeringQueue();
    expect(q.peek()).toEqual([]);
    expect(q.pop()).toBeNull();
    expect(q.signal).toBeInstanceOf(AbortSignal);
    expect(q.signal.aborted).toBe(false);
  });

  test('inject is delivered before queued messages', () => {
    const q = new SteeringQueue();
    q.queue('end of turn');
    q.inject('after tools');
    expect(q.pop()).toBe('after tools');
    expect(q.pop()).toBe('end of turn');
    expect(q.pop()).toBeNull();
  });

  test('inject preserves FIFO order among injected messages', () => {
    const q = new SteeringQueue();
    q.inject('first');
    q.inject('second');
    q.inject('third');
    expect(q.pop()).toBe('first');
    expect(q.pop()).toBe('second');
    expect(q.pop()).toBe('third');
  });

  test('queue preserves FIFO order among queued messages', () => {
    const q = new SteeringQueue();
    q.queue('a');
    q.queue('b');
    expect(q.pop()).toBe('a');
    expect(q.pop()).toBe('b');
  });

  test('peek reports pending messages in delivery order without draining', () => {
    const q = new SteeringQueue();
    q.queue('q1');
    q.inject('i1');
    q.queue('q2');
    q.inject('i2');
    expect(q.peek()).toEqual(['i1', 'i2', 'q1', 'q2']);
    // peek is non-destructive
    expect(q.peek()).toEqual(['i1', 'i2', 'q1', 'q2']);
    expect(q.pop()).toBe('i1');
    expect(q.peek()).toEqual(['i2', 'q1', 'q2']);
  });

  test('retrieve removes an injected message by index', () => {
    const q = new SteeringQueue();
    q.inject('i1');
    q.inject('i2');
    expect(q.retrieve(0)).toBe('i1');
    expect(q.peek()).toEqual(['i2']);
  });

  test('retrieve removes a queued message by index', () => {
    const q = new SteeringQueue();
    q.queue('q1');
    q.queue('q2');
    expect(q.retrieve(1)).toBe('q2');
    expect(q.peek()).toEqual(['q1']);
  });

  test('retrieve indexes across injected then queued', () => {
    const q = new SteeringQueue();
    q.inject('i1');
    q.queue('q1');
    q.queue('q2');
    expect(q.retrieve(1)).toBe('q1');
    expect(q.peek()).toEqual(['i1', 'q2']);
  });

  test('retrieve returns null for out-of-range or invalid indexes', () => {
    const q = new SteeringQueue();
    q.queue('only');
    expect(q.retrieve(-1)).toBeNull();
    expect(q.retrieve(1)).toBeNull();
    expect(q.retrieve(1.5)).toBeNull();
    expect(q.retrieve(Number.NaN)).toBeNull();
    expect(q.peek()).toEqual(['only']);
  });

  test('blank and non-string input is ignored', () => {
    const q = new SteeringQueue();
    q.inject('   ');
    q.queue('');
    q.inject(undefined as unknown as string);
    expect(q.peek()).toEqual([]);
  });

  test('input is trimmed', () => {
    const q = new SteeringQueue();
    q.inject('  hello  ');
    expect(q.pop()).toBe('hello');
  });

  test('interrupt aborts the signal and fires the abort event', () => {
    const q = new SteeringQueue();
    let fired = 0;
    q.signal.addEventListener('abort', () => {
      fired += 1;
    });
    q.interrupt();
    expect(q.signal.aborted).toBe(true);
    expect(fired).toBe(1);
  });

  test('interrupt is idempotent', () => {
    const q = new SteeringQueue();
    let fired = 0;
    q.signal.addEventListener('abort', () => {
      fired += 1;
    });
    q.interrupt();
    q.interrupt();
    expect(fired).toBe(1);
  });

  test('interrupt keeps pending messages intact', () => {
    const q = new SteeringQueue();
    q.inject('keep me');
    q.queue('me too');
    q.interrupt();
    expect(q.peek()).toEqual(['keep me', 'me too']);
    expect(q.pop()).toBe('keep me');
  });

  test('messages can still be injected after an interrupt', () => {
    const q = new SteeringQueue();
    q.interrupt();
    q.inject('later');
    expect(q.pop()).toBe('later');
  });
});
