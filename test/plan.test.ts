import { describe, expect, test } from 'bun:test';
import { PlanStore, planEnterTool, planExitTool, planStore, planTools } from '../src/tools/plan';
import type { ToolCtx } from '../src/tools/interface';

interface Captured {
  name: string;
  payload: any;
}

function makeCtx(overrides: Partial<Record<string, unknown>> = {}): {
  ctx: ToolCtx;
  events: Captured[];
  plans: Array<{ sessionId: string; plan: string }>;
} {
  const events: Captured[] = [];
  const plans: Array<{ sessionId: string; plan: string }> = [];
  const controller = new AbortController();
  const ctx = {
    sessionId: 'ses_test',
    cwd: '/tmp/project',
    signal: controller.signal,
    permissions: {} as any,
    config: { config: { mode: 'ask' }, layers: [], invalidKeys: [] } as any,
    bus: {
      emit(name: string, payload: unknown) {
        events.push({ name, payload });
      },
      on() {
        return () => {};
      },
    } as any,
    snapshot: {} as any,
    sessions: {
      async setPlan(sessionId: string, plan: string) {
        plans.push({ sessionId, plan });
      },
    } as any,
    ...overrides,
  } as unknown as ToolCtx;
  return { ctx, events, plans };
}

describe('plan tool registration', () => {
  test('exposes plan_enter and plan_exit', () => {
    expect(planTools.map((t) => t.name)).toEqual(['plan_enter', 'plan_exit']);
    expect(planEnterTool.name).toBe('plan_enter');
    expect(planExitTool.name).toBe('plan_exit');
  });

  test('both tools are read-only and declare a plan schema', () => {
    for (const tool of planTools) {
      expect(tool.isReadOnly).toBe(true);
      expect(tool.schema).toMatchObject({ type: 'object', required: ['plan'] });
    }
  });
});

describe('plan_enter', () => {
  test('switches the session into plan mode and stores the plan', async () => {
    const store = new PlanStore();
    const sessionId = 'ses_enter';
    const { ctx, events, plans } = makeCtx({ sessionId });

    const out = await planEnterTool.execute({ plan: 'Step 1: read\nStep 2: edit' }, ctx);

    expect(out.text).toContain('Plan mode enabled');
    expect(out.text).toContain('Step 1: read');

    const state = store.get(sessionId);
    expect(state).toBeUndefined(); // isolated store untouched

    const global = planStore.get(sessionId);
    expect(global).toBeDefined();
    expect(global!.mode).toBe('plan');
    expect(global!.plan).toBe('Step 1: read\nStep 2: edit');
    expect(global!.previousMode).toBe('ask');
    expect(planStore.isPlanning(sessionId)).toBe(true);

    expect(plans).toEqual([{ sessionId, plan: 'Step 1: read\nStep 2: edit' }]);
    expect(events.map((e) => e.name)).toEqual(['plan.enter']);
    expect(events[0]!.payload).toMatchObject({ sessionId, mode: 'plan', previousMode: 'ask' });

    planStore.clear(sessionId);
  });

  test('remembers the configured mode as the mode to restore', async () => {
    const sessionId = 'ses_enter_cfg';
    const { ctx } = makeCtx({
      sessionId,
      config: { config: { mode: 'accept-edits' }, layers: [], invalidKeys: [] },
    });

    await planEnterTool.execute({ plan: 'do things' }, ctx);

    expect(planStore.get(sessionId)!.previousMode).toBe('accept-edits');
    planStore.clear(sessionId);
  });

  test('re-entering keeps the original previousMode and enteredAt', async () => {
    const sessionId = 'ses_reenter';
    const { ctx } = makeCtx({ sessionId });

    await planEnterTool.execute({ plan: 'first' }, ctx);
    const first = planStore.get(sessionId)!;
    await planEnterTool.execute({ plan: 'second' }, ctx);
    const second = planStore.get(sessionId)!;

    expect(second.plan).toBe('second');
    expect(second.previousMode).toBe(first.previousMode);
    expect(second.enteredAt).toBe(first.enteredAt);
    expect(second.mode).toBe('plan');
    planStore.clear(sessionId);
  });

  test('rejects an empty plan', async () => {
    const { ctx } = makeCtx({ sessionId: 'ses_empty' });
    await expect(planEnterTool.execute({ plan: '   ' }, ctx)).rejects.toMatchObject({ code: 'tool.failed' });
    await expect(planEnterTool.execute({} as any, ctx)).rejects.toMatchObject({ code: 'tool.failed' });
  });

  test('honours an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const { ctx } = makeCtx({ sessionId: 'ses_abort', signal: controller.signal });
    await expect(planEnterTool.execute({ plan: 'x' }, ctx)).rejects.toMatchObject({ code: 'abort' });
  });

  test('works without a bus or session store', async () => {
    const { ctx } = makeCtx({ sessionId: 'ses_bare', bus: undefined, sessions: undefined });
    const out = await planEnterTool.execute({ plan: 'bare plan' }, ctx);
    expect(out.text).toContain('bare plan');
    expect(planStore.plan('ses_bare')).toBe('bare plan');
    planStore.clear('ses_bare');
  });
});

describe('plan_exit', () => {
  test('restores the previous mode and records the final plan', async () => {
    const sessionId = 'ses_exit';
    const { ctx, events, plans } = makeCtx({ sessionId });

    await planEnterTool.execute({ plan: 'draft' }, ctx);
    const out = await planExitTool.execute({ plan: 'final plan' }, ctx);

    expect(out.text).toContain('Plan mode disabled');
    expect(out.text).toContain('final plan');

    const state = planStore.get(sessionId)!;
    expect(state.mode).toBe('ask');
    expect(state.plan).toBe('final plan');
    expect(planStore.isPlanning(sessionId)).toBe(false);

    expect(plans).toEqual([
      { sessionId, plan: 'draft' },
      { sessionId, plan: 'final plan' },
    ]);
    expect(events.map((e) => e.name)).toEqual(['plan.enter', 'plan.exit']);
    expect(events[1]!.payload).toMatchObject({ sessionId, mode: 'ask' });

    planStore.clear(sessionId);
  });

  test('restores a non-default previous mode', async () => {
    const sessionId = 'ses_exit_yolo';
    const { ctx } = makeCtx({
      sessionId,
      config: { config: { mode: 'yolo' }, layers: [], invalidKeys: [] },
    });

    await planEnterTool.execute({ plan: 'p' }, ctx);
    await planExitTool.execute({ plan: 'p2' }, ctx);

    expect(planStore.mode(sessionId)).toBe('yolo');
    planStore.clear(sessionId);
  });

  test('fails when the session is not in plan mode', async () => {
    const { ctx } = makeCtx({ sessionId: 'ses_not_planning' });
    await expect(planExitTool.execute({ plan: 'p' }, ctx)).rejects.toMatchObject({ code: 'tool.failed' });
  });

  test('rejects an empty plan', async () => {
    const sessionId = 'ses_exit_empty';
    const { ctx } = makeCtx({ sessionId });
    await planEnterTool.execute({ plan: 'p' }, ctx);
    await expect(planExitTool.execute({ plan: '' }, ctx)).rejects.toMatchObject({ code: 'tool.failed' });
    planStore.clear(sessionId);
  });
});

describe('PlanStore', () => {
  test('tracks independent sessions', () => {
    const store = new PlanStore();
    store.enter('a', 'plan a', 'ask', 1000);
    store.enter('b', 'plan b', 'accept-edits', 2000);

    expect(store.plan('a')).toBe('plan a');
    expect(store.plan('b')).toBe('plan b');
    expect(store.get('b')!.previousMode).toBe('accept-edits');
    expect(store.list()).toHaveLength(2);

    store.clear('a');
    expect(store.get('a')).toBeUndefined();
    expect(store.list()).toHaveLength(1);
  });

  test('never restores into plan mode', () => {
    const store = new PlanStore();
    store.enter('c', 'p', 'plan');
    expect(store.get('c')!.previousMode).toBe('ask');
    store.exit('c', 'p2');
    expect(store.mode('c')).toBe('ask');
  });

  test('exit without prior enter falls back to the supplied mode', () => {
    const store = new PlanStore();
    store.exit('d', 'p', 'dont-ask');
    expect(store.mode('d')).toBe('dont-ask');
  });
});
