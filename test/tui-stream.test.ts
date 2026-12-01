import { describe, expect, test } from 'bun:test';
import { StreamAccumulator, type PartEvent } from '../src/tui/stream.ts';
import type { StreamDelta } from '../src/providers/interface.ts';
import type {
  Message,
  ReasoningPart,
  TextPart,
  ToolCallPart,
  ToolResultPart,
} from '../src/core/types.ts';

function deltas(ds: StreamDelta[]): Message {
  const acc = new StreamAccumulator();
  acc.begin('ses_1');
  for (const d of ds) acc.push(d);
  const m = acc.current();
  if (m === null) throw new Error('no message');
  return m;
}

function textOf(m: Message): string {
  return m.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

describe('StreamAccumulator', () => {
  test('folds text deltas into one text part', () => {
    const m = deltas([
      { type: 'text', text: 'Hel' },
      { type: 'text', text: 'lo' },
      { type: 'text', text: ' world' },
    ]);
    expect(m.parts.length).toBe(1);
    expect(textOf(m)).toBe('Hello world');
    expect(m.role).toBe('assistant');
    expect(m.sessionId).toBe('ses_1');
  });

  test('interleaves reasoning and text as ordered parts', () => {
    const m = deltas([
      { type: 'reasoning', text: 'think ' },
      { type: 'reasoning', text: 'hard' },
      { type: 'text', text: 'answer' },
      { type: 'reasoning', text: ' more' },
    ]);
    const kinds = m.parts.map((p) => p.type);
    expect(kinds).toEqual(['reasoning', 'text', 'reasoning']);
    const r0 = m.parts[0] as ReasoningPart;
    const r2 = m.parts[2] as ReasoningPart;
    expect(r0.text).toBe('think hard');
    expect(r2.text).toBe(' more');
  });

  test('folds tool_call start/delta/end into a parsed tool_call part', () => {
    const m = deltas([
      { type: 'text', text: 'running…' },
      { type: 'tool_call_start', callId: 'c1', name: 'edit' },
      { type: 'tool_call_delta', callId: 'c1', inputDelta: '{"path":"a' },
      { type: 'tool_call_delta', callId: 'c1', inputDelta: '.ts"}' },
      { type: 'tool_call_end', callId: 'c1' },
    ]);
    expect(m.parts.length).toBe(2);
    const call = m.parts[1] as ToolCallPart;
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('c1');
    expect(call.name).toBe('edit');
    expect(call.input).toEqual({ path: 'a.ts' });
  });

  test('malformed tool input JSON falls back to {} without throwing', () => {
    const m = deltas([
      { type: 'tool_call_start', callId: 'c2', name: 'shell' },
      { type: 'tool_call_delta', callId: 'c2', inputDelta: '{oops' },
      { type: 'tool_call_end', callId: 'c2' },
    ]);
    const call = m.parts[0] as ToolCallPart;
    expect(call.input).toEqual({});
  });

  test('two interleaved tool calls stay independent', () => {
    const m = deltas([
      { type: 'tool_call_start', callId: 'a', name: 'read' },
      { type: 'tool_call_start', callId: 'b', name: 'grep' },
      { type: 'tool_call_delta', callId: 'b', inputDelta: '{"q":"x"}' },
      { type: 'tool_call_delta', callId: 'a', inputDelta: '{"path":"f"}' },
      { type: 'tool_call_end', callId: 'a' },
      { type: 'tool_call_end', callId: 'b' },
    ]);
    const a = m.parts.find((p) => p.type === 'tool_call' && p.id === 'a') as ToolCallPart;
    const b = m.parts.find((p) => p.type === 'tool_call' && p.id === 'b') as ToolCallPart;
    expect(a.input).toEqual({ path: 'f' });
    expect(b.input).toEqual({ q: 'x' });
  });

  test('usage delta populates usage and finishReason', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    acc.push({ type: 'text', text: 'hi' });
    acc.push({
      type: 'usage',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      finishReason: 'stop',
    });
    acc.push({ type: 'done', finishReason: 'stop' });
    const m = acc.current();
    expect(m?.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    expect(acc.finishReason).toBe('stop');
  });

  test('error delta appends text part and sets finishReason', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    acc.push({ type: 'text', text: 'par' });
    acc.push({ type: 'error', error: 'boom' });
    const m = acc.current();
    expect(textOf(m!)).toBe('parboom');
    expect(acc.finishReason).toBe('error');
  });

  test('push before begin is a no-op', () => {
    const acc = new StreamAccumulator();
    acc.push({ type: 'text', text: 'x' });
    expect(acc.current()).toBeNull();
  });

  test('take() detaches and resets', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    acc.push({ type: 'text', text: 'done' });
    const m = acc.take();
    expect(textOf(m!)).toBe('done');
    expect(acc.current()).toBeNull();
    acc.push({ type: 'text', text: 'more' });
    expect(acc.current()).toBeNull();
  });

  test('message.part events: text delta appends, new parts upsert', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    const ev: PartEvent = { part: { type: 'text', text: '' }, delta: 'abc' };
    acc.push(ev);
    acc.push({ part: { type: 'text', text: 'def' }, delta: 'ghi' });
    acc.push({
      part: { type: 'tool_call', id: 't1', name: 'read', input: { path: 'x' } },
    });
    acc.push({
      part: { type: 'tool_call', id: 't1', name: 'read', input: { path: 'y' } },
    });
    acc.push({
      part: {
        type: 'tool_result',
        callId: 't1',
        output: { text: 'ok' },
      },
    });
    const m = acc.current()!;
    expect(textOf(m)).toBe('abcghi');
    const call = m.parts.find((p) => p.type === 'tool_call') as ToolCallPart;
    expect(call.input).toEqual({ path: 'y' });
    const res = m.parts.find((p) => p.type === 'tool_result') as ToolResultPart;
    expect(res.output.text).toBe('ok');
  });

  test('reasoning part event with delta appends to trailing reasoning', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    acc.push({ part: { type: 'reasoning', text: 'a' } });
    acc.push({ part: { type: 'reasoning', text: '' }, delta: 'b' });
    const m = acc.current()!;
    expect(m.parts.length).toBe(1);
    expect((m.parts[0] as ReasoningPart).text).toBe('ab');
  });

  test('begin resets state between messages', () => {
    const acc = new StreamAccumulator();
    acc.begin('ses_1');
    acc.push({ type: 'tool_call_start', callId: 'c', name: 'x' });
    acc.begin('ses_1');
    acc.push({ type: 'text', text: 'fresh' });
    const m = acc.current()!;
    expect(m.parts).toEqual([{ type: 'text', text: 'fresh' }]);
  });

  test('ids are unique across begins', () => {
    const acc = new StreamAccumulator();
    acc.begin('s');
    const id1 = acc.current()!.id;
    acc.begin('s');
    const id2 = acc.current()!.id;
    expect(id1).not.toBe(id2);
  });
});
