import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/storage/db.ts';
import { SessionStore } from '../src/storage/sessions.ts';
import type { Message, Part, SessionMeta } from '../src/core/types.ts';

const PROJECT = '/tmp/argo-project';

function meta(overrides: Partial<SessionMeta> = {}): Omit<SessionMeta, 'createdAt' | 'updatedAt'> {
  return {
    id: overrides.id ?? 'ses_1',
    projectDir: overrides.projectDir ?? PROJECT,
    title: overrides.title ?? 'First session',
    agent: overrides.agent ?? 'build',
    model: overrides.model ?? 'anthropic/claude-sonnet-4',
    archived: overrides.archived ?? false,
    ...(overrides.parentId !== undefined ? { parentId: overrides.parentId } : {}),
    ...(overrides.forkOf !== undefined ? { forkOf: overrides.forkOf } : {}),
  };
}

function message(
  id: string,
  sessionId: string,
  parts: Part[] = [],
  extra: Partial<Message> = {},
): Message {
  return { id, sessionId, role: 'user', parts, createdAt: 1_700_000_000_000, ...extra };
}

let dir: string;
let db: Db;
let store: SessionStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-sessions-'));
  db = new Db(join(dir, 'test.db'));
  store = new SessionStore(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionStore.create', () => {
  test('stamps timestamps and returns the created meta', async () => {
    const before = Date.now();
    const created = await store.create(meta());
    const after = Date.now();

    expect(created.id).toBe('ses_1');
    expect(created.title).toBe('First session');
    expect(created.archived).toBe(false);
    expect(created.createdAt).toBeGreaterThanOrEqual(before);
    expect(created.createdAt).toBeLessThanOrEqual(after);
    expect(created.updatedAt).toBe(created.createdAt);
  });

  test('rejects duplicate ids', async () => {
    await store.create(meta());
    await expect(store.create(meta())).rejects.toThrow(/already exists/);
  });

  test('persists optional parentId and forkOf', async () => {
    await store.create(meta({ id: 'ses_parent' }));
    await store.create(meta({ id: 'ses_child', parentId: 'ses_parent', forkOf: 'ses_parent' }));

    const [child] = await store.children('ses_parent');
    expect(child!.id).toBe('ses_child');
    expect(child!.parentId).toBe('ses_parent');
    expect(child!.forkOf).toBe('ses_parent');
  });

  test('omits optional fields that were not supplied', async () => {
    const created = await store.create(meta());
    expect('parentId' in created).toBe(false);
    expect('forkOf' in created).toBe(false);
  });
});

describe('SessionStore.list', () => {
  test('filters by project and archived flag', async () => {
    await store.create(meta({ id: 'ses_a', title: 'A' }));
    await store.create(meta({ id: 'ses_b', title: 'B' }));
    await store.create(meta({ id: 'ses_c', title: 'C', projectDir: '/other' }));
    await store.create(meta({ id: 'ses_d', title: 'D', archived: true }));

    const active = await store.list(PROJECT);
    expect(active.map((s) => s.id).sort()).toEqual(['ses_a', 'ses_b']);

    const archived = await store.list(PROJECT, { archived: true });
    expect(archived.map((s) => s.id)).toEqual(['ses_d']);
    expect(archived[0]!.archived).toBe(true);

    expect(await store.list('/nowhere')).toEqual([]);
  });

  test('orders by updatedAt descending', async () => {
    await store.create(meta({ id: 'ses_old' }));
    await store.create(meta({ id: 'ses_new' }));
    // updatedAt is epoch ms: wait so the rename is strictly newer than both creates
    await new Promise((r) => setTimeout(r, 5));
    await store.rename('ses_old', 'renamed');
    const list = await store.list(PROJECT);
    expect(list[0]!.id).toBe('ses_old');
  });
});

describe('SessionStore.rename / archive / delete', () => {
  test('rename updates title and updatedAt', async () => {
    const created = await store.create(meta());
    await store.rename('ses_1', 'Better title');
    const [row] = await store.list(PROJECT);
    expect(row!.title).toBe('Better title');
    expect(row!.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
  });

  test('archive moves the session out of the default listing', async () => {
    await store.create(meta());
    await store.archive('ses_1');
    expect(await store.list(PROJECT)).toEqual([]);
    expect((await store.list(PROJECT, { archived: true }))[0]!.id).toBe('ses_1');
  });

  test('delete removes the session and its messages/parts/read set', async () => {
    await store.create(meta());
    await store.appendMessage(message('msg_1', 'ses_1', [{ type: 'text', text: 'hi' }]));
    await store.markRead('ses_1', '/tmp/argo-project/a.ts', 'hash-a');

    await store.delete('ses_1');

    expect(await store.list(PROJECT)).toEqual([]);
    expect(await store.getMessages('ses_1')).toEqual([]);
    expect(await store.readHash('ses_1', '/tmp/argo-project/a.ts')).toBeNull();
  });

  test('delete leaves other sessions untouched', async () => {
    await store.create(meta({ id: 'ses_1' }));
    await store.create(meta({ id: 'ses_2' }));
    await store.appendMessage(message('msg_1', 'ses_1', [{ type: 'text', text: 'one' }]));
    await store.appendMessage(message('msg_2', 'ses_2', [{ type: 'text', text: 'two' }]));

    await store.delete('ses_1');

    expect((await store.list(PROJECT)).map((s) => s.id)).toEqual(['ses_2']);
    expect((await store.getMessages('ses_2')).map((m) => m.id)).toEqual(['msg_2']);
  });

  test('operations on unknown sessions throw', async () => {
    await expect(store.rename('ses_missing', 'x')).rejects.toThrow(/not found/);
    await expect(store.archive('ses_missing')).rejects.toThrow(/not found/);
    await expect(store.delete('ses_missing')).rejects.toThrow(/not found/);
    await expect(store.fork('ses_missing')).rejects.toThrow(/not found/);
  });
});

describe('SessionStore.fork / children', () => {
  test('fork copies the conversation under a new id and links back', async () => {
    await store.create(meta({ id: 'ses_src', title: 'Source' }));
    await store.appendMessage(
      message('msg_1', 'ses_src', [{ type: 'text', text: 'first' }], { role: 'user' }),
    );
    await store.appendMessage(
      message('msg_2', 'ses_src', [{ type: 'text', text: 'second' }], {
        role: 'assistant',
        parentMessageId: 'msg_1',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        costUsd: 0.001,
        model: 'anthropic/claude-sonnet-4',
        agent: 'build',
      }),
    );

    const fork = await store.fork('ses_src');

    expect(fork.id).not.toBe('ses_src');
    expect(fork.id.startsWith('ses_')).toBe(true);
    expect(fork.forkOf).toBe('ses_src');
    expect(fork.parentId).toBe('ses_src');
    expect(fork.title).toBe('Source (fork)');
    expect(fork.archived).toBe(false);

    const copied = await store.getMessages(fork.id);
    expect(copied).toHaveLength(2);
    expect(copied.map((m) => m.id)).not.toContain('msg_1');
    expect(copied[0]!.sessionId).toBe(fork.id);
    expect((copied[0]!.parts[0] as { text: string }).text).toBe('first');
    // parentMessageId is remapped onto the copied message id.
    expect(copied[1]!.parentMessageId).toBe(copied[0]!.id);
    expect(copied[1]!.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    expect(copied[1]!.costUsd).toBeCloseTo(0.001);

    // Source is untouched.
    expect((await store.getMessages('ses_src')).map((m) => m.id)).toEqual(['msg_1', 'msg_2']);

    const kids = await store.children('ses_src');
    expect(kids.map((k) => k.id)).toEqual([fork.id]);
  });

  test('forking an empty session yields an empty conversation', async () => {
    await store.create(meta({ id: 'ses_src' }));
    const fork = await store.fork('ses_src');
    expect(await store.getMessages(fork.id)).toEqual([]);
  });

  test('children returns an empty array when there are none', async () => {
    await store.create(meta());
    expect(await store.children('ses_1')).toEqual([]);
  });
});

describe('SessionStore messages and parts', () => {
  test('round-trips every part type in order', async () => {
    await store.create(meta());
    const parts: Part[] = [
      { type: 'text', text: 'hello' },
      { type: 'reasoning', text: 'thinking', effort: 'high' },
      { type: 'tool_call', id: 'tool_1', name: 'read', input: { path: 'a.ts', limit: 10 } },
      {
        type: 'tool_result',
        callId: 'tool_1',
        output: { text: 'contents', truncated: true, spilledToFile: '/tmp/spill.txt' },
        isError: false,
      },
      { type: 'patch', patchText: '--- a\n+++ b\n' },
      { type: 'image', mime: 'image/png', blobHash: 'abc123' },
      { type: 'file', path: 'src/a.ts', mime: 'text/plain' },
    ];

    await store.appendMessage(message('msg_1', 'ses_1', parts, { role: 'assistant' }));

    const [got] = await store.getMessages('ses_1');
    expect(got!.role).toBe('assistant');
    expect(got!.parts).toEqual(parts);
  });

  test('preserves binary payloads as Uint8Array', async () => {
    await store.create(meta());
    const data = new Uint8Array([0, 1, 2, 250, 255]);
    await store.appendMessage(message('msg_1', 'ses_1', [{ type: 'image', mime: 'image/png', data }]));

    const [got] = await store.getMessages('ses_1');
    const part = got!.parts[0] as { type: 'image'; data: Uint8Array };
    expect(part.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(part.data)).toEqual([0, 1, 2, 250, 255]);
  });

  test('appendPart appends to an existing message in call order', async () => {
    await store.create(meta());
    await store.appendMessage(message('msg_1', 'ses_1', [{ type: 'text', text: 'a' }]));

    await store.appendPart('msg_1', { type: 'text', text: 'b' });
    await store.appendPart('msg_1', { type: 'text', text: 'c' });

    const [got] = await store.getMessages('ses_1');
    expect(got!.parts.map((p) => (p as { text: string }).text)).toEqual(['a', 'b', 'c']);
  });

  test('appendPart on an unknown message throws', async () => {
    await store.create(meta());
    await expect(store.appendPart('msg_missing', { type: 'text', text: 'x' })).rejects.toThrow(
      /message not found/,
    );
  });

  test('getMessages returns messages in insertion order with metadata intact', async () => {
    await store.create(meta());
    await store.appendMessage(message('msg_1', 'ses_1', [], { role: 'user' }));
    await store.appendMessage(
      message('msg_2', 'ses_1', [], {
        role: 'assistant',
        model: 'openai/gpt-5',
        agent: 'plan',
        costUsd: 0.25,
        usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5 },
      }),
    );

    const msgs = await store.getMessages('ses_1');
    expect(msgs.map((m) => m.id)).toEqual(['msg_1', 'msg_2']);
    expect(msgs[1]!.model).toBe('openai/gpt-5');
    expect(msgs[1]!.agent).toBe('plan');
    expect(msgs[1]!.costUsd).toBeCloseTo(0.25);
    expect(msgs[1]!.usage).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5 });
    // Optional fields stay absent rather than becoming null.
    expect('model' in msgs[0]!).toBe(false);
    expect('usage' in msgs[0]!).toBe(false);
  });

  test('getMessages is scoped to the session', async () => {
    await store.create(meta({ id: 'ses_1' }));
    await store.create(meta({ id: 'ses_2' }));
    await store.appendMessage(message('msg_1', 'ses_1', [{ type: 'text', text: 'one' }]));
    await store.appendMessage(message('msg_2', 'ses_2', [{ type: 'text', text: 'two' }]));

    expect((await store.getMessages('ses_1')).map((m) => m.id)).toEqual(['msg_1']);
    expect((await store.getMessages('ses_2')).map((m) => m.id)).toEqual(['msg_2']);
    expect(await store.getMessages('ses_unknown')).toEqual([]);
  });

  test('appending a message bumps the session updatedAt', async () => {
    const created = await store.create(meta());
    await store.appendMessage(message('msg_1', 'ses_1', []));
    const [row] = await store.list(PROJECT);
    expect(row!.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
  });
});

describe('SessionStore read set (edit gating)', () => {
  test('readHash is null before a file is read', async () => {
    await store.create(meta());
    expect(await store.readHash('ses_1', '/tmp/argo-project/src/a.ts')).toBeNull();
  });

  test('markRead records and overwrites the hash', async () => {
    await store.create(meta());
    const path = '/tmp/argo-project/src/a.ts';

    await store.markRead('ses_1', path, 'hash-v1');
    expect(await store.readHash('ses_1', path)).toBe('hash-v1');

    await store.markRead('ses_1', path, 'hash-v2');
    expect(await store.readHash('ses_1', path)).toBe('hash-v2');
  });

  test('read set is per session and per path', async () => {
    await store.create(meta({ id: 'ses_1' }));
    await store.create(meta({ id: 'ses_2' }));

    await store.markRead('ses_1', '/p/a.ts', 'a1');
    await store.markRead('ses_1', '/p/b.ts', 'b1');

    expect(await store.readHash('ses_1', '/p/a.ts')).toBe('a1');
    expect(await store.readHash('ses_1', '/p/b.ts')).toBe('b1');
    expect(await store.readHash('ses_2', '/p/a.ts')).toBeNull();
  });
});

describe('SessionStore schema compatibility', () => {
  test('works on a database that has already run the shared migrations', async () => {
    const migratedDir = mkdtempSync(join(tmpdir(), 'argo-sessions-mig-'));
    const migratedDb = new Db(join(migratedDir, 'migrated.db'));
    try {
      migratedDb.migrate();
      const migratedStore = new SessionStore(migratedDb);

      await migratedStore.create(meta({ id: 'ses_mig' }));
      await migratedStore.appendMessage(
        message('msg_mig', 'ses_mig', [{ type: 'text', text: 'after migrate' }]),
      );

      const [got] = await migratedStore.getMessages('ses_mig');
      expect(got!.parts).toEqual([{ type: 'text', text: 'after migrate' }]);
      expect((await migratedStore.list(PROJECT)).map((s) => s.id)).toEqual(['ses_mig']);
    } finally {
      migratedDb.close();
      rmSync(migratedDir, { recursive: true, force: true });
    }
  });

  test('data survives reopening the database', async () => {
    await store.create(meta({ id: 'ses_persist' }));
    await store.appendMessage(
      message('msg_persist', 'ses_persist', [{ type: 'text', text: 'durable' }]),
    );
    await store.markRead('ses_persist', '/p/x.ts', 'h1');
    db.close();

    const reopened = new Db(join(dir, 'test.db'));
    try {
      const reopenedStore = new SessionStore(reopened);
      const [got] = await reopenedStore.getMessages('ses_persist');
      expect(got!.parts).toEqual([{ type: 'text', text: 'durable' }]);
      expect(await reopenedStore.readHash('ses_persist', '/p/x.ts')).toBe('h1');
    } finally {
      reopened.close();
      // afterEach closes `db` again; guard by reassigning to the live handle.
      db = reopened;
    }
  });
});

describe('SessionStore hidden messages (rewind and redo)', () => {
  test('removeFrom hides the message and everything after it, and restoreMessages brings them back', async () => {
    await store.create(meta({ id: 'ses_hide' }));
    for (const id of ['msg_1', 'msg_2', 'msg_3']) {
      await store.appendMessage(message(id, 'ses_hide', [{ type: 'text', text: id }]));
    }

    const removed = await store.removeFrom('ses_hide', 'msg_2');
    expect(removed).toEqual(['msg_2', 'msg_3']);
    expect((await store.getMessages('ses_hide')).map((m) => m.id)).toEqual(['msg_1']);

    await store.restoreMessages('ses_hide', removed);
    expect((await store.getMessages('ses_hide')).map((m) => m.id)).toEqual(['msg_1', 'msg_2', 'msg_3']);
    expect((await store.getMessages('ses_hide'))[1]!.parts).toEqual([{ type: 'text', text: 'msg_2' }]);
  });

  test('removeFrom of an unknown message changes nothing', async () => {
    await store.create(meta({ id: 'ses_none' }));
    await store.appendMessage(message('msg_a', 'ses_none', [{ type: 'text', text: 'a' }]));
    expect(await store.removeFrom('ses_none', 'msg_zzz')).toEqual([]);
    expect(await store.getMessages('ses_none')).toHaveLength(1);
  });

  test('purgeRemoved deletes hidden messages and their parts for good', async () => {
    await store.create(meta({ id: 'ses_purge' }));
    await store.appendMessage(message('msg_keep', 'ses_purge', [{ type: 'text', text: 'keep' }]));
    await store.appendMessage(message('msg_gone', 'ses_purge', [{ type: 'text', text: 'gone' }]));
    await store.removeFrom('ses_purge', 'msg_gone');

    await store.purgeRemoved('ses_purge');
    await store.restoreMessages('ses_purge', ['msg_gone']);
    expect((await store.getMessages('ses_purge')).map((m) => m.id)).toEqual(['msg_keep']);
  });
});
