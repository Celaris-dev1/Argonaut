import { describe, expect, test } from 'bun:test';
import { clearOldOutputs, CLEARED_OUTPUT, approxTokens } from '../src/core/transcript.ts';
import type { Message } from '../src/core/types.ts';

/** `n` steps of one call and one result of `tokens` tokens. */
function steps(n: number, tokens: number, name = 'read'): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < n; i++) {
    const base = { sessionId: 's', createdAt: i };
    out.push({ ...base, id: `c${i}`, role: 'assistant', parts: [{ type: 'tool_call', id: `t${i}`, name, input: {} }] });
    out.push({ ...base, id: `r${i}`, role: 'tool', parts: [{ type: 'tool_result', callId: `t${i}`, output: { text: 'x'.repeat(tokens * 4) } }] });
  }
  return out;
}

const cleared = (messages: Message[]): number =>
  messages.filter((m) => m.parts.some((p) => p.type === 'tool_result' && p.output.text === CLEARED_OUTPUT)).length;

describe('clearOldOutputs', () => {
  test('leaves a short transcript untouched', () => {
    const messages = steps(20, 2_000);
    expect(clearOldOutputs(messages)).toBe(messages);
  });

  test('clears the oldest outputs and keeps at least 40k tokens of the newest', () => {
    const messages = steps(40, 2_000);
    const out = clearOldOutputs(messages);
    expect(cleared(out)).toBe(20);
    expect(out.at(-1)).toEqual(messages.at(-1)!);
    expect(approxTokens(out)).toBeGreaterThan(40_000);
  });

  test('the cleared prefix does not move on every step, so prompt caches survive', () => {
    const counts = Array.from({ length: 10 }, (_, i) => cleared(clearOldOutputs(steps(30 + i, 2_000))));
    expect(new Set(counts)).toEqual(new Set([10]));
  });

  test('skill instructions are never cleared', () => {
    expect(cleared(clearOldOutputs(steps(60, 2_000, 'skill')))).toBe(0);
  });
});
