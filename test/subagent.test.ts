import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { subagentTool, sendMessageTool, MAX_CONCURRENT_SUBAGENTS, MAX_SUBAGENT_DEPTH, createBuiltinTools } from '../src/tools/subagent.ts';
import type { ToolCtx } from '../src/tools/interface.ts';
import { EventBus } from '../src/core/event-bus.ts';
import { SnapshotStore } from '../src/core/snapshot.ts';
import { PermissionEngine } from '../src/permissions/engine.ts';
import { Db } from '../src/storage/db.ts';
import { SessionStore } from '../src/storage/sessions.ts';
import { ArgoError } from '../src/core/errors.ts';
import { registry } from '../src/providers/interface.ts';
import { FakeProvider } from '../src/testkit/fake-provider.ts';
import type { FakeStep } from '../src/testkit/fake-provider.ts';
import type { LoadedConfig } from '../src/config/loader.ts';

let dir: string;
let work: string;
let store: SessionStore;
let controller: AbortController;
let config: LoadedConfig;
let providerSeq = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-sub-'));
  work = join(dir, 'project');
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'notes.txt'), 'hello\n');
  store = new SessionStore(new Db(':memory:'));
  controller = new AbortController();
  config = { config: { model: 'x/y' }, layers: [], invalidKeys: [] };
});

afterEach(async () => {
  controller.abort();
  await rm(dir, { recursive: true, force: true });
});

/** A fresh provider id per test so registered instances never collide. */
function provide(steps: FakeStep[]): FakeProvider {
  providerSeq += 1;
  const provider = new FakeProvider(`subfake${providerSeq}`, steps);
  registry.registerInstance(provider);
  return provider;
}

function ctxFor(sessionId: string): ToolCtx {
  return {
    sessionId,
    cwd: work,
    signal: controller.signal,
    permissions: new PermissionEngine(config as ConstructorParameters<typeof PermissionEngine>[0], work),
    config,
    bus: new EventBus(),
    snapshot: new SnapshotStore(join(dir, 'data'), work),
    sessions: store,
  };
}

/** Model spec `<provider>/model` so the child resolves to the provider under test. */
let parentSeq = 0;

async function parentWithModel(provider: FakeProvider, id = `ses_parent${++parentSeq}`): Promise<string> {
  await store.create({ id, projectDir: work, title: id, agent: 'build', model: `${provider.id}/model`, archived: false });
  return id;
}

describe('subagent', () => {
  test('foreground call runs a child session and returns its answer and id', async () => {
    const provider = provide([{ text: 'child answer' }]);
    const parent = await parentWithModel(provider);

    const out = await subagentTool.execute(
      { agent: 'general', description: 'look around', prompt: 'find the notes' },
      ctxFor(parent),
    );

    const id = /session: (\S+)/.exec(out.text)?.[1];
    expect(id).toBeDefined();
    expect(out.text).toContain('child answer');

    const child = await store.get(id!);
    expect(child?.parentId).toBe(parent);
    const sent = provider.requests[0]!.messages.find((m) => m.role === 'user');
    expect(JSON.stringify(sent?.parts)).toContain('find the notes');
  });

  test('a child can use tools: it reads a file before answering', async () => {
    const provider = provide([
      { calls: [{ name: 'read', input: { path: join(work, 'notes.txt') } }] },
      { text: 'the file says hello' },
    ]);
    const parent = await parentWithModel(provider);

    const out = await subagentTool.execute({ agent: 'explore', description: 'read', prompt: 'read notes' }, ctxFor(parent));
    expect(out.text).toContain('the file says hello');
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain('hello');
  });

  test('refuses to nest beyond the depth limit', async () => {
    const provider = provide([{ text: 'never' }]);
    // root -> a -> b -> c is depth 3, the limit: c may not start another subagent.
    await parentWithModel(provider, 'ses_root');
    await store.create({ id: 'ses_a', projectDir: work, title: 'a', agent: 'build', model: `${provider.id}/model`, parentId: 'ses_root', archived: false });
    await store.create({ id: 'ses_b', projectDir: work, title: 'b', agent: 'build', model: `${provider.id}/model`, parentId: 'ses_a', archived: false });
    await store.create({ id: 'ses_c', projectDir: work, title: 'c', agent: 'build', model: `${provider.id}/model`, parentId: 'ses_b', archived: false });
    expect(MAX_SUBAGENT_DEPTH).toBe(3);

    const err = await subagentTool
      .execute({ agent: 'general', description: 'deep', prompt: 'go deeper' }, ctxFor('ses_c'))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).message).toContain('depth limit');
    expect(provider.requests).toHaveLength(0);
  });

  test('a session may still start a child one level below the limit', async () => {
    const provider = provide([{ text: 'shallow ok' }]);
    await parentWithModel(provider, 'ses_root');
    await store.create({ id: 'ses_a', projectDir: work, title: 'a', agent: 'build', model: `${provider.id}/model`, parentId: 'ses_root', archived: false });

    const out = await subagentTool.execute({ agent: 'general', description: 'x', prompt: 'x' }, ctxFor('ses_a'));
    expect(out.text).toContain('shallow ok');
  });

  test('caps concurrent children per parent session', async () => {
    const hang = Array.from({ length: MAX_CONCURRENT_SUBAGENTS + 2 }, (): FakeStep => ({ hang: true }));
    const provider = provide(hang);
    const parent = await parentWithModel(provider);
    const ctx = ctxFor(parent);

    for (let i = 0; i < MAX_CONCURRENT_SUBAGENTS; i++) {
      await subagentTool.execute({ agent: 'general', description: `bg ${i}`, prompt: 'wait', background: true }, ctx);
    }
    const err = await subagentTool
      .execute({ agent: 'general', description: 'one too many', prompt: 'wait', background: true }, ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).message).toContain(`limit ${MAX_CONCURRENT_SUBAGENTS}`);
  });

  test('background call returns the session id without waiting for the answer', async () => {
    const provider = provide([{ hang: true }]);
    const parent = await parentWithModel(provider);
    const out = await subagentTool.execute(
      { agent: 'general', description: 'bg', prompt: 'wait', background: true },
      ctxFor(parent),
    );
    expect(out.text).toContain('started in background');
    expect(out.text).toMatch(/session: ses_/);
  });
});

describe('send_message', () => {
  test('continues a child that the caller started', async () => {
    const provider = provide([{ text: 'first' }, { text: 'second' }]);
    const parent = await parentWithModel(provider);
    const ctx = ctxFor(parent);
    const first = await subagentTool.execute({ agent: 'general', description: 'd', prompt: 'p1' }, ctx);
    const id = /session: (\S+)/.exec(first.text)![1]!;

    const again = await sendMessageTool.execute({ id, text: 'follow up' }, ctx);
    expect(again.text).toContain('second');
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain('follow up');
  });

  test('refuses a session that the caller did not start', async () => {
    const provider = provide([{ text: 'x' }]);
    const parent = await parentWithModel(provider, 'ses_mine');
    await store.create({ id: 'ses_other', projectDir: work, title: 'o', agent: 'build', model: `${provider.id}/model`, archived: false });

    const err = await sendMessageTool
      .execute({ id: 'ses_other', text: 'hi' }, ctxFor(parent))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).message).toContain('started by this session');
  });
});

describe('builtin tool set', () => {
  test('includes the subagent tools and the core file tools', () => {
    const names = createBuiltinTools().list().map((t) => t.name);
    for (const expected of ['read', 'write', 'edit', 'shell', 'subagent', 'send_message']) {
      expect(names).toContain(expected);
    }
  });

  test('the shared builtinTools singleton stays empty', async () => {
    const { builtinTools } = await import('../src/tools/interface.ts');
    expect(builtinTools.list()).toEqual([]);
  });
});
