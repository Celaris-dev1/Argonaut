import { describe, expect, test } from 'bun:test';
import { HeadlessPrompter } from '../src/permissions/prompt';
import type { PermissionRequest } from '../src/permissions/engine';
import type { PermissionMode } from '../src/core/types';

function req(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'prm_1',
    action: 'shell',
    pattern: 'shell(git push *)',
    detail: { command: 'git push origin main' },
    sessionId: 'ses_1',
    ...overrides,
  };
}

const MODES: PermissionMode[] = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'];

describe('HeadlessPrompter', () => {
  test('rejects in dont-ask mode and records the denial', async () => {
    const p = new HeadlessPrompter('dont-ask');
    const r = req();
    expect(await p.ask(r)).toBe('reject');
    expect(p.denials).toHaveLength(1);
    expect(p.denials[0]).toBe(r);
    expect(p.denialCount).toBe(1);
  });

  test('rejects in plan mode and records the denial', async () => {
    const p = new HeadlessPrompter('plan');
    expect(await p.ask(req())).toBe('reject');
    expect(p.denials).toHaveLength(1);
  });

  test('answers once in ask mode without recording a denial', async () => {
    const p = new HeadlessPrompter('ask');
    expect(await p.ask(req())).toBe('once');
    expect(p.denials).toHaveLength(0);
  });

  test('answers once in accept-edits mode', async () => {
    const p = new HeadlessPrompter('accept-edits');
    expect(await p.ask(req())).toBe('once');
    expect(p.denials).toHaveLength(0);
  });

  test('answers once in yolo mode', async () => {
    const p = new HeadlessPrompter('yolo');
    expect(await p.ask(req())).toBe('once');
    expect(p.denials).toHaveLength(0);
  });

  test('covers every mode with the expected reply', async () => {
    const expected: Record<PermissionMode, 'once' | 'reject'> = {
      ask: 'once',
      'accept-edits': 'once',
      plan: 'reject',
      'dont-ask': 'reject',
      yolo: 'once',
    };
    for (const mode of MODES) {
      const p = new HeadlessPrompter(mode);
      expect(await p.ask(req())).toBe(expected[mode]);
    }
  });

  test('records denials in order and keeps distinct requests', async () => {
    const p = new HeadlessPrompter('dont-ask');
    const a = req({ id: 'prm_a', action: 'write', pattern: 'write(src/**)' });
    const b = req({ id: 'prm_b', action: 'shell', pattern: 'shell(rm *)' });
    await p.ask(a);
    await p.ask(b);
    expect(p.denials.map((d) => d.id)).toEqual(['prm_a', 'prm_b']);
  });

  test('does not record denials for allowed requests interleaved with rejects', async () => {
    const p = new HeadlessPrompter('ask');
    await p.ask(req({ id: 'prm_ok' }));
    expect(p.denials).toHaveLength(0);
    p.setMode('dont-ask');
    await p.ask(req({ id: 'prm_no' }));
    expect(p.denials.map((d) => d.id)).toEqual(['prm_no']);
  });

  test('setMode changes subsequent answers', async () => {
    const p = new HeadlessPrompter('ask');
    expect(p.currentMode).toBe('ask');
    expect(await p.ask(req())).toBe('once');
    p.setMode('plan');
    expect(p.currentMode).toBe('plan');
    expect(await p.ask(req())).toBe('reject');
    p.setMode('yolo');
    expect(await p.ask(req())).toBe('once');
    expect(p.denials).toHaveLength(1);
  });

  test('reset clears recorded denials', async () => {
    const p = new HeadlessPrompter('dont-ask');
    await p.ask(req());
    await p.ask(req());
    expect(p.denialCount).toBe(2);
    p.reset();
    expect(p.denialCount).toBe(0);
    expect(p.denials).toHaveLength(0);
  });

  test('ask resolves asynchronously (returns a Promise)', () => {
    const p = new HeadlessPrompter('ask');
    const out = p.ask(req());
    expect(out).toBeInstanceOf(Promise);
    return out;
  });

  test('is deterministic across repeated calls in the same mode', async () => {
    const p = new HeadlessPrompter('dont-ask');
    const replies = await Promise.all([p.ask(req()), p.ask(req()), p.ask(req())]);
    expect(replies).toEqual(['reject', 'reject', 'reject']);
    expect(p.denialCount).toBe(3);
  });
});
