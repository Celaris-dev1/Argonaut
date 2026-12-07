import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runLoop } from '../src/core/loop.ts';
import type { LoopOptions } from '../src/core/loop.ts';
import { EventBus } from '../src/core/event-bus.ts';
import type { EventName } from '../src/core/event-bus.ts';
import { SteeringQueue } from '../src/core/steering.ts';
import { TurnBudget } from '../src/core/budget.ts';
import { SnapshotStore } from '../src/core/snapshot.ts';
import { Db } from '../src/storage/db.ts';
import { SessionStore } from '../src/storage/sessions.ts';
import { PermissionEngine } from '../src/permissions/engine.ts';
import type { PermissionRequest } from '../src/permissions/engine.ts';
import type { Prompter } from '../src/permissions/prompt.ts';
import { ToolRegistry } from '../src/tools/interface.ts';
import { readTool } from '../src/tools/read.ts';
import { editTool } from '../src/tools/edit.ts';
import { writeTool } from '../src/tools/write.ts';
import type { LoadedConfig } from '../src/config/loader.ts';
import type { ResolvedAgent } from '../src/core/agents.ts';
import type { PermissionMode, Message, SessionMeta } from '../src/core/types.ts';
import type { ResolvedModel } from '../src/providers/interface.ts';
import { FakeProvider, fakeModel } from '../src/testkit/fake-provider.ts';
import type { FakeStep } from '../src/testkit/fake-provider.ts';

const HAS_GIT = Bun.which('git') !== null;

/* ------------------------------------------------------------------ */
/* harness                                                             */
/* ------------------------------------------------------------------ */

const EVENT_NAMES: EventName[] = [
  'session.start', 'session.end', 'message.start', 'message.part', 'message.end',
  'tool.start', 'tool.end', 'permission.request', 'permission.reply', 'loop.retry',
  'loop.compact', 'loop.budget', 'snapshot.created',
];

interface Recorded {
  name: EventName;
  payload: any;
}

interface Harness {
  dir: string;
  work: string;
  store: SessionStore;
  session: SessionMeta;
  bus: EventBus;
  events: Recorded[];
  steering: SteeringQueue;
  asked: PermissionRequest[];
  snapshot: SnapshotStore;
  cfg: LoadedConfig;
  prompt(text: string): Promise<void>;
}

function chainOf(provider: FakeProvider): ResolvedModel[] {
  return [{ provider, model: fakeModel(provider.id, 'model'), spec: `${provider.id}/model` }];
}

async function setup(files: Record<string, string> = {}, cfgConfig: LoadedConfig['config'] = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'argo-loop-'));
  const work = join(dir, 'project');
  await mkdir(work, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(work, rel, '..'), { recursive: true });
    await writeFile(join(work, rel), content);
  }

  const db = new Db(':memory:');
  const store = new SessionStore(db);
  const session = await store.create({
    id: 'ses_test',
    projectDir: work,
    title: 'test',
    agent: 'build',
    model: 'fake/model',
    archived: false,
  });

  const bus = new EventBus();
  const events: Recorded[] = [];
  for (const name of EVENT_NAMES) {
    bus.on(name, (payload) => events.push({ name, payload }));
  }

  const cfg: LoadedConfig = { config: cfgConfig, layers: [], invalidKeys: [] };
  const snapshot = new SnapshotStore(join(dir, 'data'), work);

  return {
    dir,
    work,
    store,
    session,
    bus,
    events,
    steering: new SteeringQueue(),
    asked: [],
    snapshot,
    cfg,
    async prompt(text: string) {
      await store.appendMessage({
        id: 'msg_user_1',
        sessionId: session.id,
        role: 'user',
        parts: [{ type: 'text', text }],
        createdAt: Date.now(),
      });
    },
  };
}

function tools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.add(readTool);
  registry.add(editTool);
  registry.add(writeTool);
  return registry;
}

const BUILD_AGENT: ResolvedAgent = { name: 'build', source: 'builtin', builtin: true };

/** Approves every ask and remembers what it was asked. */
function approving(h: Harness): Prompter {
  return {
    async ask(req) {
      h.asked.push(req);
      return 'once';
    },
  };
}

function rejecting(h: Harness): Prompter {
  return {
    async ask(req) {
      h.asked.push(req);
      return 'reject';
    },
  };
}

interface RunOpts {
  chain: ResolvedModel[];
  prompter?: Prompter;
  mode?: PermissionMode;
  budget?: TurnBudget;
  signal?: AbortSignal;
  agent?: ResolvedAgent;
  allowedTools?: string[];
  disallowedTools?: string[];
  registry?: ToolRegistry;
}

function optionsFor(h: Harness, o: RunOpts): LoopOptions {
  return {
    session: h.session,
    agent: o.agent ?? BUILD_AGENT,
    chain: o.chain,
    store: h.store,
    tools: o.registry ?? tools(),
    permissions: new PermissionEngine(h.cfg as ConstructorParameters<typeof PermissionEngine>[0], h.work),
    prompter: o.prompter ?? approving(h),
    snapshot: h.snapshot,
    cfg: h.cfg,
    bus: h.bus,
    steering: h.steering,
    budget: o.budget ?? new TurnBudget({}),
    instructions: [],
    skills: [],
    allowedTools: o.allowedTools,
    disallowedTools: o.disallowedTools,
    signal: o.signal,
  };
}

async function transcript(h: Harness): Promise<Message[]> {
  return h.store.getMessages(h.session.id);
}

function textOf(m: Message): string {
  return m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
}

function toolResultsOf(messages: Message[]) {
  return messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool_result'));
}

/** Every tool_call in the transcript must have a matching tool_result. */
function assertTranscriptPaired(messages: Message[]): void {
  const calls = new Set<string>();
  const answered = new Set<string>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool_call') calls.add(p.id);
      if (p.type === 'tool_result') answered.add(p.callId);
    }
  }
  for (const id of calls) expect(answered.has(id)).toBe(true);
}

let h: Harness;

beforeEach(async () => {
  h = await setup({ 'notes.txt': 'hi\n', 'main.txt': 'const x = 1\n' });
});

afterEach(async () => {
  await rm(h.dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* scenarios                                                           */
/* ------------------------------------------------------------------ */

describe('runLoop', () => {
  test('(a) plain answer: streams text, persists it, ends with stop reason end', async () => {
    await h.prompt('say hello');
    const provider = new FakeProvider('fake', [{ text: 'Hello there' }]);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    expect(result.stopReason).toBe('end');
    expect(result.result).toBe('Hello there');
    expect(result.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    expect(provider.requests).toHaveLength(1);

    const messages = await transcript(h);
    const last = messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(textOf(last)).toBe('Hello there');
    expect(last.model).toBe('fake/model');

    const names = h.events.map((e) => e.name);
    expect(names).toContain('message.start');
    expect(names).toContain('message.end');
    expect(h.events.filter((e) => e.name === 'message.part').length).toBeGreaterThan(0);
  });

  test('(b) one read tool call then an answer; the tool result is sent back to the model', async () => {
    await h.prompt('what does notes.txt say?');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { text: 'It says hi' },
    ]);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    expect(result.stopReason).toBe('end');
    expect(result.result).toBe('It says hi');
    expect(provider.requests).toHaveLength(2);

    const second = provider.requests[1]!.messages;
    const sent = toolResultsOf(second);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain('hi');

    expect(h.events.find((e) => e.name === 'tool.start')?.payload.name).toBe('read');
    const end = h.events.find((e) => e.name === 'tool.end');
    expect(end?.payload.isError).toBe(false);
    assertTranscriptPaired(await transcript(h));
  });

  test('(c) a denied tool call is not executed, is answered with an error, and is recorded', async () => {
    await h.prompt('create out.txt');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'write', input: { path: join(h.work, 'out.txt'), content: 'x' } }] },
      { text: 'I could not write the file' },
    ]);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider), prompter: rejecting(h) }));

    expect(result.stopReason).toBe('end');
    expect(result.result).toBe('I could not write the file');
    expect(await Bun.file(join(h.work, 'out.txt')).exists()).toBe(false);
    expect(result.permissionDenials).toHaveLength(1);
    expect(result.permissionDenials![0]!.action).toBe('write');
    expect(h.events.map((e) => e.name)).toContain('permission.reply');

    const results = toolResultsOf(await transcript(h));
    expect(results).toHaveLength(1);
    expect(results[0]!.type === 'tool_result' && results[0]!.isError).toBe(true);
    assertTranscriptPaired(await transcript(h));
  });

  test('(c2) a deny rule refuses without prompting', async () => {
    h = await setup({}, { permissions: { rules: [{ action: 'write', pattern: '*', effect: 'deny' }] } });
    await h.prompt('create out.txt');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'write', input: { path: join(h.work, 'out.txt'), content: 'x' } }] },
      { text: 'blocked' },
    ]);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    expect(h.asked).toHaveLength(0);
    expect(result.permissionDenials).toHaveLength(1);
    expect(await Bun.file(join(h.work, 'out.txt')).exists()).toBe(false);
  });

  test('a call to a tool outside allowedTools is refused, never executed', async () => {
    await h.prompt('read it');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { text: 'done' },
    ]);

    await runLoop(optionsFor(h, { chain: chainOf(provider), allowedTools: ['edit'] }));

    expect(h.events.some((e) => e.name === 'tool.start')).toBe(false);
    const results = toolResultsOf(await transcript(h));
    expect(JSON.stringify(results[0])).toContain('not enabled');
  });

  test('(d) abort mid-run stops with interrupt and leaves a valid transcript', async () => {
    await h.prompt('read then keep going');
    const controller = new AbortController();
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { hang: true } satisfies FakeStep,
    ]);

    let assistantStarts = 0;
    h.bus.on('message.start', () => {
      assistantStarts += 1;
      if (assistantStarts === 2) setTimeout(() => controller.abort(), 10);
    });

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider), signal: controller.signal }));

    expect(result.stopReason).toBe('interrupt');
    expect(provider.requests).toHaveLength(2);
    assertTranscriptPaired(await transcript(h));
  });

  test('steering.interrupt() also stops the run', async () => {
    await h.prompt('loop forever');
    const provider = new FakeProvider('fake', [{ hang: true }]);
    setTimeout(() => h.steering.interrupt(), 10);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));
    expect(result.stopReason).toBe('interrupt');
  });

  test('(e) falls back to the second provider when the first fails with a permanent error', async () => {
    await h.prompt('hello');
    const primary = new FakeProvider('a', [{ error: '401 unauthorized' }]);
    const secondary = new FakeProvider('b', [{ text: 'from b' }]);
    const chain = [...chainOf(primary), ...chainOf(secondary)];

    const result = await runLoop(optionsFor(h, { chain }));

    expect(result.stopReason).toBe('end');
    expect(result.result).toBe('from b');
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toHaveLength(1);
    const last = (await transcript(h)).at(-1)!;
    expect(last.model).toBe('b/model');
    expect(h.events.some((e) => e.name === 'loop.retry')).toBe(true);
  });

  test('(f) takes exactly one snapshot before the first edit in a turn, and restore reverts it', async () => {
    await h.prompt('change the constant');
    const target = join(h.work, 'main.txt');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: target } }] },
      { calls: [{ name: 'edit', input: { path: target, old: '1', new: '2' } }] },
      { calls: [{ name: 'edit', input: { path: target, old: '2', new: '3' } }] },
      { text: 'changed' },
    ]);

    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    expect(result.stopReason).toBe('end');
    expect(await readFile(target, 'utf8')).toBe('const x = 3\n');

    const snapshots = h.events.filter((e) => e.name === 'snapshot.created');
    expect(snapshots).toHaveLength(1);
    const listed = await h.snapshot.list(h.session.id);
    expect(listed).toHaveLength(1);

    // The snapshot was taken before the edits, so restoring it brings back the original.
    await h.snapshot.restore(listed[0]!.id, { code: true });
    expect(await readFile(target, 'utf8')).toBe('const x = 1\n');
  });

  test.skipIf(!HAS_GIT)('(f2) the snapshot is taken before any edit lands, with the file still unchanged', async () => {
    await h.prompt('edit');
    const target = join(h.work, 'main.txt');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: target } }] },
      { calls: [{ name: 'edit', input: { path: target, old: '1', new: '9' } }] },
      { text: 'ok' },
    ]);
    await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    const [meta] = await h.snapshot.list(h.session.id);
    const changed = await h.snapshot.restore(meta!.id, { code: true });
    expect(changed).toEqual([target]);
    expect(await readFile(target, 'utf8')).toBe('const x = 1\n');
  });

  test('read-only concurrency-safe calls in one step all run and answer in call order', async () => {
    await h.prompt('read both');
    const provider = new FakeProvider('fake', [
      {
        calls: [
          { id: 'c_a', name: 'read', input: { path: join(h.work, 'notes.txt') } },
          { id: 'c_b', name: 'read', input: { path: join(h.work, 'main.txt') } },
        ],
      },
      { text: 'both read' },
    ]);
    await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    const ends = h.events.filter((e) => e.name === 'tool.end').map((e) => e.payload.callId);
    expect(ends.sort()).toEqual(['c_a', 'c_b']);
    const results = toolResultsOf(await transcript(h));
    expect(results.map((r) => (r.type === 'tool_result' ? r.callId : ''))).toEqual(['c_a', 'c_b']);
  });

  test('injected steering messages are delivered after the tool batch', async () => {
    await h.prompt('read it');
    h.steering.inject('also check the tests');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { text: 'ok' },
    ]);
    await runLoop(optionsFor(h, { chain: chainOf(provider) }));

    const second = provider.requests[1]!.messages;
    expect(second.some((m) => m.role === 'user' && textOf(m) === 'also check the tests')).toBe(true);
  });

  test('budget turn limit stops the run with turn_limit', async () => {
    await h.prompt('go');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { text: 'never reached' },
    ]);
    const result = await runLoop(optionsFor(h, { chain: chainOf(provider), budget: new TurnBudget({ maxTurns: 1 }) }));
    expect(result.stopReason).toBe('turn_limit');
    expect(provider.requests).toHaveLength(1);
  });

  test('agent step cap stops the run with step_cap', async () => {
    await h.prompt('go');
    const provider = new FakeProvider('fake', [
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
      { calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] },
    ]);
    const result = await runLoop(
      optionsFor(h, { chain: chainOf(provider), agent: { ...BUILD_AGENT, steps: 1 } }),
    );
    expect(result.stopReason).toBe('step_cap');
    expect(provider.requests).toHaveLength(1);
  });

  test('a provider that exhausts every chain entry raises the error to the caller', async () => {
    await h.prompt('hello');
    const provider = new FakeProvider('fake', []);
    const err = await runLoop(optionsFor(h, { chain: chainOf(provider) })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toContain('exhausted');
  });
});

describe('runLoop message shape', () => {
  test('usage and cost are summed across steps', async () => {
    await h.prompt('two steps');
    const provider = new FakeProvider(
      'fake',
      [{ calls: [{ name: 'read', input: { path: join(h.work, 'notes.txt') } }] }, { text: 'done' }],
      { usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 0 } },
    );
    const result = await runLoop(optionsFor(h, { chain: chainOf(provider) }));
    expect(result.usage).toEqual({ input: 6, output: 4, cacheRead: 2, cacheWrite: 0, reasoning: 0 });
  });
});

