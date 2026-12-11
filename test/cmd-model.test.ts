/**
 * Tests for the model/session slash commands (cmd-model).
 * Runs fully offline with a fake client + capturing print context.
 */
import { describe, expect, test } from 'bun:test';
import {
  agentCommand,
  compactCommand,
  contextCommand,
  costCommand,
  effortCommand,
  modeCommand,
  modelCommand,
  modelCommands,
  registerModelCommands,
  statusCommand,
  type SlashCtx,
} from '../src/tui/commands/model.ts';
import type { EffortLevel, PermissionMode, Usage } from '../src/core/types.ts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

interface Recorded {
  model?: string;
  agent?: string;
  mode?: PermissionMode;
  effort?: EffortLevel;
  compactFocus?: string | undefined;
}

function makeClient(record: Recorded, stateOverrides: Partial<ReturnType<typeof fakeState>> = {}) {
  const client = {
    setModel(spec: string) {
      record.model = spec;
    },
    setAgent(name: string) {
      record.agent = name;
    },
    setMode(m: PermissionMode) {
      record.mode = m;
    },
    setEffort(e: EffortLevel) {
      record.effort = e;
    },
    async compact(focus?: string) {
      record.compactFocus = focus;
    },
    state: () => fakeState(stateOverrides),
  };
  return client;
}

function fakeState(overrides: Record<string, unknown> = {}) {
  const usage: Usage = { input: 1234, output: 567, cacheRead: 89, cacheWrite: 10, reasoning: 0 };
  return {
    model: 'anthropic/claude-sonnet-4',
    agent: 'build',
    mode: 'ask' as PermissionMode,
    sessionCost: 0.1234,
    contextUsedPct: 42,
    tokens: usage,
    gitBranch: 'main',
    ...overrides,
  };
}

function makeCtx(client: unknown): { ctx: SlashCtx; lines: string[]; toasts: Array<{ msg: string; kind: string }> } {
  const lines: string[] = [];
  const toasts: Array<{ msg: string; kind: string }> = [];
  const ctx: SlashCtx = {
    app: { toast: (msg, kind = 'info') => toasts.push({ msg, kind }) },
    client: client as SlashCtx['client'],
    print: (text: string) => lines.push(text),
  };
  return { ctx, lines, toasts };
}

/* ------------------------------------------------------------------ */
/* Registry wiring                                                     */
/* ------------------------------------------------------------------ */

test('registers all eight commands', () => {
  const registered: string[] = [];
  registerModelCommands({ register: (c) => registered.push(c.name) });
  expect(registered).toEqual([
    'model',
    'agent',
    'mode',
    'effort',
    'compact',
    'context',
    'cost',
    'status',
  ]);
  expect(modelCommands).toHaveLength(8);
});

/* ------------------------------------------------------------------ */
/* /model                                                              */
/* ------------------------------------------------------------------ */

test('/model with a spec calls setModel', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record));
  await modelCommand.run('openai/gpt-5', ctx);
  expect(record.model).toBe('openai/gpt-5');
  expect(lines.join('\n')).toContain('openai/gpt-5');
});

test('/model with no args prints current model without switching', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record));
  await modelCommand.run('', ctx);
  expect(record.model).toBeUndefined();
  expect(lines.join('\n')).toContain('anthropic/claude-sonnet-4');
});

/* ------------------------------------------------------------------ */
/* /agent                                                              */
/* ------------------------------------------------------------------ */

test('/agent with a name calls setAgent', async () => {
  const record: Recorded = {};
  const { ctx } = makeCtx(makeClient(record));
  await agentCommand.run('plan', ctx);
  expect(record.agent).toBe('plan');
});

test('/agent with no args prints current agent', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record));
  await agentCommand.run('', ctx);
  expect(record.agent).toBeUndefined();
  expect(lines.join('\n')).toContain('build');
});

/* ------------------------------------------------------------------ */
/* /mode                                                               */
/* ------------------------------------------------------------------ */

test('/mode accepts every canonical mode', async () => {
  const modes: PermissionMode[] = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'];
  for (const m of modes) {
    const record: Recorded = {};
    const { ctx } = makeCtx(makeClient(record));
    await modeCommand.run(m, ctx);
    expect(record.mode).toBe(m);
  }
});

test('/mode accepts compacted aliases (acceptedits, dontask)', async () => {
  const record: Recorded = {};
  const { ctx } = makeCtx(makeClient(record));
  await modeCommand.run('acceptedits', ctx);
  expect(record.mode).toBe('accept-edits');
  await modeCommand.run('dontask', ctx);
  expect(record.mode).toBe('dont-ask');
});

test('/mode rejects unknown values without mutating the client', async () => {
  const record: Recorded = {};
  const { ctx, lines, toasts } = makeCtx(makeClient(record));
  await modeCommand.run('turbo', ctx);
  expect(record.mode).toBeUndefined();
  expect(lines.join(' ')).toContain('unknown mode');
  expect(toasts[0]?.kind).toBe('error');
});

test('/mode with no args prints current mode', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record));
  await modeCommand.run('', ctx);
  expect(record.mode).toBeUndefined();
  expect(lines.join('\n')).toContain('mode: ask');
});

/* ------------------------------------------------------------------ */
/* /effort                                                             */
/* ------------------------------------------------------------------ */

test('/effort accepts every level', async () => {
  for (const e of ['low', 'medium', 'high', 'max'] as EffortLevel[]) {
    const record: Recorded = {};
    const { ctx } = makeCtx(makeClient(record));
    await effortCommand.run(e, ctx);
    expect(record.effort).toBe(e);
  }
});

test('/effort rejects unknown values', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record));
  await effortCommand.run('ultra', ctx);
  expect(record.effort).toBeUndefined();
  expect(lines.join(' ')).toContain('unknown effort');
});

/* ------------------------------------------------------------------ */
/* /compact                                                            */
/* ------------------------------------------------------------------ */

test('/compact forwards focus and works with no args', async () => {
  const record: Recorded = {};
  const { ctx } = makeCtx(makeClient(record));
  await compactCommand.run('keep the auth refactor', ctx);
  expect(record.compactFocus).toBe('keep the auth refactor');

  const record2: Recorded = {};
  const { ctx: ctx2 } = makeCtx(makeClient(record2));
  await compactCommand.run('', ctx2);
  expect(record2.compactFocus).toBeUndefined();
});

/* ------------------------------------------------------------------ */
/* /context                                                            */
/* ------------------------------------------------------------------ */

test('/context prints a bar and percentage', async () => {
  const { ctx, lines } = makeCtx(makeClient(makeClientRecord()));
  await contextCommand.run('', ctx);
  const out = lines.join('\n');
  expect(out).toContain('42%');
  expect(out).toMatch(/\[[#-]+\]/);
});

function makeClientRecord(): Recorded {
  return {};
}

/* ------------------------------------------------------------------ */
/* /cost                                                               */
/* ------------------------------------------------------------------ */

test('/cost prints the session spend', async () => {
  const { ctx, lines } = makeCtx(makeClient(makeClientRecord()));
  await costCommand.run('', ctx);
  expect(lines.join('\n')).toContain('$0.1234');
});

/* ------------------------------------------------------------------ */
/* /status                                                             */
/* ------------------------------------------------------------------ */

test('/status prints a full summary', async () => {
  const { ctx, lines } = makeCtx(
    makeClient(makeClientRecord(), { contextUsedPct: 88, gitBranch: '' }),
  );
  await statusCommand.run('', ctx);
  const out = lines.join('\n');
  expect(out).toContain('model:   anthropic/claude-sonnet-4');
  expect(out).toContain('agent:   build');
  expect(out).toContain('mode:    ask');
  expect(out).toContain('1,234 in / 567 out');
  expect(out).toContain('88%');
  expect(out).toContain('$0.1234');
  expect(out).toContain('branch:  (none)');
});

/* ------------------------------------------------------------------ */
/* Toast behavior                                                      */
/* ------------------------------------------------------------------ */

test('commands emit toasts when the app supports them', async () => {
  const { ctx, toasts } = makeCtx(makeClient(makeClientRecord()));
  await modelCommand.run('openai/gpt-5', ctx);
  expect(toasts).toHaveLength(1);
  expect(toasts[0]!.kind).toBe('info');
});

test('commands work when app has no toast (headless)', async () => {
  const record: Recorded = {};
  const lines: string[] = [];
  const ctx: SlashCtx = {
    app: {},
    client: makeClient(record) as SlashCtx['client'],
    print: (t) => lines.push(t),
  };
  await modelCommand.run('openai/gpt-5', ctx);
  expect(record.model).toBe('openai/gpt-5');
  expect(lines).toHaveLength(1);
});

test('/model paid Argo model on a free plan warns about substitution + upgrade', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record, { plan: 'scout' } as never));
  await modelCommand.run('argo/gpt-6-astra', ctx);
  expect(record.model).toBe('argo/gpt-6-astra');
  expect(lines.join('\n')).toContain('GPT-6 Astra');
  expect(lines.join('\n')).toContain('substitute');
  expect(lines.join('\n')).toContain('argoai.top/plans');
});

test('/model free Argo model shows pretty name, no warning', async () => {
  const record: Recorded = {};
  const { ctx, lines } = makeCtx(makeClient(record, { plan: 'scout' } as never));
  await modelCommand.run('argo/gpt-6.1-sol', ctx);
  expect(lines.join('\n')).toContain('GPT-6.1 Sol');
  expect(lines.join('\n')).not.toContain('substitute');
});
