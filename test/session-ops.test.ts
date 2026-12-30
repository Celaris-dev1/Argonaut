import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/storage/db.ts';
import { SessionStore } from '../src/storage/sessions.ts';
import { exportSession, importSession, resolveSession } from '../src/storage/session-ops.ts';
import type { SessionOpsStore } from '../src/storage/session-ops.ts';
import type { Message, Part, SessionMeta } from '../src/core/types.ts';
import { ArgoError } from '../src/core/errors.ts';
import { removeDir } from './remove-dir.ts';

/* ------------------------------------------------------------------ */
/* in-memory fake store (no sqlite, fully deterministic)               */
/* ------------------------------------------------------------------ */

class FakeStore implements SessionOpsStore {
  sessions = new Map<string, SessionMeta>();
  messages = new Map<string, Message[]>();
  reads = new Map<string, string>();
  private seq = 0;

  async create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta> {
    const now = 1_000 + this.seq++;
    const full: SessionMeta = { ...meta, createdAt: now, updatedAt: now };
    this.sessions.set(full.id, full);
    this.messages.set(full.id, []);
    return full;
  }

  async appendMessage(m: Message): Promise<void> {
    const list = this.messages.get(m.sessionId);
    if (!list) throw new ArgoError('session.not_found', `no session ${m.sessionId}`);
    list.push(m);
    const s = this.sessions.get(m.sessionId);
    if (s) s.updatedAt = Date.now();
  }

  async appendPart(messageId: string, part: Part): Promise<void> {
    for (const list of this.messages.values()) {
      const m = list.find((x) => x.id === messageId);
      if (m) {
        m.parts.push(part);
        return;
      }
    }
    throw new ArgoError('message.not_found', messageId);
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    return [...(this.messages.get(sessionId) ?? [])];
  }

  async list(projectDir: string, opts?: { archived?: boolean }): Promise<SessionMeta[]> {
    const wantArchived = opts?.archived === true;
    return [...this.sessions.values()]
      .filter((s) => (projectDir === '' || s.projectDir === projectDir) && s.archived === wantArchived)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async rename(id: string, title: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s) s.title = title;
  }

  async archive(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s) s.archived = true;
  }

  async delete(id: string): Promise<void> {
    this.sessions.delete(id);
    this.messages.delete(id);
  }

  async fork(id: string): Promise<SessionMeta> {
    const src = this.sessions.get(id)!;
    return this.create({ ...src, id: `${id}_fork`, forkOf: id });
  }

  async children(parentId: string): Promise<SessionMeta[]> {
    return [...this.sessions.values()].filter((s) => s.parentId === parentId);
  }

  async markRead(sessionId: string, path: string, hash: string): Promise<void> {
    this.reads.set(`${sessionId}:${path}`, hash);
  }

  async readHash(sessionId: string, path: string): Promise<string | null> {
    return this.reads.get(`${sessionId}:${path}`) ?? null;
  }
}

function msg(sessionId: string, role: Message['role'], parts: Part[], extra: Partial<Message> = {}): Message {
  return { id: `msg_${Math.random().toString(36).slice(2, 10)}`, sessionId, role, parts, createdAt: 5, ...extra };
}

async function seed(store: SessionOpsStore, title = 'Fix the bug'): Promise<SessionMeta> {
  const s = await store.create({
    id: `ses_${Math.random().toString(36).slice(2, 10)}`,
    projectDir: '/proj',
    title,
    agent: 'build',
    model: 'anthropic/claude',
    archived: false,
  });
  await store.appendMessage(
    msg(s.id, 'user', [{ type: 'text', text: 'the add function is wrong' }], {
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      costUsd: 0.001,
    }),
  );
  await store.appendMessage(
    msg(s.id, 'assistant', [
      { type: 'reasoning', text: 'look at math.ts', effort: 'low' },
      { type: 'tool_call', id: 'tool_1', name: 'read', input: { path: 'src/math.ts' } },
      { type: 'tool_result', callId: 'tool_1', output: { text: 'export const add = (a,b) => a*b' } },
      { type: 'text', text: 'Fixed it.' },
    ], { model: 'anthropic/claude', usage: { input: 20, output: 30, cacheRead: 5, cacheWrite: 0, reasoning: 2 }, costUsd: 0.02 }),
  );
  return s;
}

/* ------------------------------------------------------------------ */
/* export                                                              */
/* ------------------------------------------------------------------ */

describe('exportSession', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('markdown contains header, roles and every part kind', async () => {
    const s = await seed(store);
    const md = await exportSession(store, s.id, 'markdown');

    expect(md).toContain('# Fix the bug');
    expect(md).toContain(`session: ${s.id}`);
    expect(md).toContain('| project | /proj |');
    expect(md).toContain('## user');
    expect(md).toContain('## assistant');
    expect(md).toContain('the add function is wrong');
    expect(md).toContain('_reasoning (low)_');
    expect(md).toContain('**tool call** `read` (tool_1)');
    expect(md).toContain('"path": "src/math.ts"');
    expect(md).toContain('**tool result** (tool_1)');
    expect(md).toContain('export const add = (a,b) => a*b');
    expect(md).toContain('Fixed it.');
    // totals: 30 input / 30 output, cost 0.021
    expect(md).toContain('messages: 2');
    expect(md).toContain('tokens: 30in/30out');
    expect(md).toContain('$0.0210');
  });

  test('markdown escapes fences that appear in content', async () => {
    const s = await store.create({
      id: 'ses_fence',
      projectDir: '/proj',
      title: 'Fences',
      agent: 'build',
      model: 'm',
      archived: false,
    });
    await store.appendMessage(
      msg(s.id, 'user', [
        { type: 'tool_result', callId: 'c1', output: { text: '```js\ncode\n```' } },
      ]),
    );
    const md = await exportSession(store, s.id, 'markdown');
    expect(md).toContain('````');
    expect(md).toContain('```js\ncode\n```');
  });

  test('json export is a versioned envelope that round-trips', async () => {
    const s = await seed(store);
    const json = await exportSession(store, s.id, 'json');
    const parsed = JSON.parse(json);

    expect(parsed.format).toBe('argonaut.session');
    expect(parsed.version).toBe(1);
    expect(parsed.session.id).toBe(s.id);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[1].parts[1]).toEqual({
      type: 'tool_call',
      id: 'tool_1',
      name: 'read',
      input: { path: 'src/math.ts' },
    });
  });

  test('unknown session throws session.not_found', async () => {
    const err = await exportSession(store, 'ses_nope', 'json').catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe('session.not_found');
  });

  test('unsupported format throws session.export_format', async () => {
    const s = await seed(store);
    const err = await exportSession(store, s.id, 'yaml' as 'json').catch((e) => e);
    expect(err.code).toBe('session.export_format');
  });
});

/* ------------------------------------------------------------------ */
/* import                                                              */
/* ------------------------------------------------------------------ */

describe('importSession', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('round-trips a session under a fresh id', async () => {
    const original = await seed(store);
    const json = await exportSession(store, original.id, 'json');

    const imported = await importSession(store, json);
    expect(imported.id).not.toBe(original.id);
    expect(imported.id.startsWith('ses_')).toBe(true);
    expect(imported.title).toBe('Fix the bug');
    expect(imported.projectDir).toBe('/proj');
    expect(imported.createdAt).toBe(original.createdAt);

    const messages = await store.getMessages(imported.id);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.sessionId).toBe(imported.id);
    expect(messages[0]!.parts[0]).toEqual({ type: 'text', text: 'the add function is wrong' });
    expect(messages[1]!.parts[1]).toMatchObject({ type: 'tool_call', name: 'read' });
    expect(messages[1]!.usage).toEqual({ input: 20, output: 30, cacheRead: 5, cacheWrite: 0, reasoning: 2 });
    expect(messages[1]!.costUsd).toBe(0.02);
  });

  test('importing twice yields two distinct sessions', async () => {
    const original = await seed(store);
    const json = await exportSession(store, original.id, 'json');
    const a = await importSession(store, json);
    const b = await importSession(store, json);
    expect(a.id).not.toBe(b.id);
    expect(store.sessions.size).toBe(3);
  });

  test('rejects malformed JSON', async () => {
    const err = await importSession(store, '{not json').catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe('session.import_invalid');
  });

  test('rejects foreign payload format', async () => {
    const err = await importSession(store, JSON.stringify({ format: 'other', version: 1 })).catch((e) => e);
    expect(err.code).toBe('session.import_invalid');
    expect(err.message).toContain('unsupported payload format');
  });

  test('rejects a future version', async () => {
    const err = await importSession(
      store,
      JSON.stringify({ format: 'argonaut.session', version: 99, session: {}, messages: [] }),
    ).catch((e) => e);
    expect(err.message).toContain('unsupported payload version');
  });

  test('rejects unknown part types and roles', async () => {
    const base = {
      format: 'argonaut.session',
      version: 1,
      session: {
        id: 'ses_x',
        projectDir: '/p',
        title: 't',
        agent: 'build',
        model: 'm',
        createdAt: 1,
        updatedAt: 1,
        archived: false,
      },
    };
    const badPart = await importSession(
      store,
      JSON.stringify({ ...base, messages: [{ role: 'user', parts: [{ type: 'hologram' }] }] }),
    ).catch((e) => e);
    expect(badPart.code).toBe('session.import_invalid');
    expect(badPart.message).toContain('unknown type');

    const badRole = await importSession(
      store,
      JSON.stringify({ ...base, messages: [{ role: 'wizard', parts: [] }] }),
    ).catch((e) => e);
    expect(badRole.message).toContain('unknown role');
  });

  test('preserves binary payloads, attachments and parent links', async () => {
    const s = await store.create({
      id: 'ses_rich',
      projectDir: '/proj',
      title: 'Rich',
      agent: 'build',
      model: 'm',
      archived: false,
    });
    await store.appendMessage(
      msg(s.id, 'user', [{ type: 'text', text: 'look' }], { id: 'msg_root' }),
    );
    await store.appendMessage(
      msg(
        s.id,
        'assistant',
        [
          {
            type: 'tool_result',
            callId: 'c1',
            output: {
              text: 'read ok',
              attachments: [
                { type: 'file', path: 'a.txt', mime: 'text/plain', blobHash: 'h1' },
                { type: 'image', mime: 'image/png', data: new Uint8Array([1, 2, 3]) },
              ],
            },
          },
          { type: 'file', path: 'b.bin', mime: 'application/octet-stream', data: new Uint8Array([9, 8, 7]) },
        ],
        { id: 'msg_child', parentMessageId: 'msg_root' },
      ),
    );

    const json = await exportSession(store, s.id, 'json');
    const imported = await importSession(store, json);
    const messages = await store.getMessages(imported.id);

    const root = messages[0]!;
    const child = messages[1]!;
    expect(child.parentMessageId).toBe(root.id);

    const result = child.parts[0]!;
    if (result.type !== 'tool_result') throw new Error('expected tool_result');
    expect(result.output.attachments).toHaveLength(2);
    const image = result.output.attachments![1]!;
    expect(image.type).toBe('image');
    expect(Array.from(image.data ?? [])).toEqual([1, 2, 3]);

    const file = child.parts[1]!;
    if (file.type !== 'file') throw new Error('expected file');
    expect(Array.from(file.data ?? [])).toEqual([9, 8, 7]);
  });

  test('tolerates missing optional fields', async () => {
    const payload = {
      format: 'argonaut.session',
      version: 1,
      session: { id: 'ses_y', projectDir: '/p', createdAt: 1, updatedAt: 2 },
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    };
    const imported = await importSession(store, JSON.stringify(payload));
    expect(imported.title).toBe('Imported session');
    expect(imported.agent).toBe('build');
    expect(imported.model).toBe('unknown');
    expect(imported.archived).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* resolveSession                                                      */
/* ------------------------------------------------------------------ */

describe('resolveSession', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('no argument returns the most recently updated session', async () => {
    const older = await seed(store, 'older');
    const newer = await seed(store, 'newer');
    store.sessions.get(older.id)!.updatedAt = 10;
    store.sessions.get(newer.id)!.updatedAt = 20;

    expect((await resolveSession(store))?.id).toBe(newer.id);
    expect((await resolveSession(store, 'latest'))?.id).toBe(newer.id);
    expect((await resolveSession(store, '  '))?.id).toBe(newer.id);
  });

  test('empty store resolves to null', async () => {
    expect(await resolveSession(store)).toBeNull();
    expect(await resolveSession(store, 'anything')).toBeNull();
  });

  test('resolves by exact id', async () => {
    const s = await seed(store, 'by id');
    expect((await resolveSession(store, s.id))?.id).toBe(s.id);
  });

  test('resolves by exact title, case-insensitively, then by prefix', async () => {
    const s = await seed(store, 'Refactor parser');
    expect((await resolveSession(store, 'Refactor parser'))?.id).toBe(s.id);
    expect((await resolveSession(store, 'refactor PARSER'))?.id).toBe(s.id);
    expect((await resolveSession(store, 'Refac'))?.id).toBe(s.id);
  });

  test('prefers the most recent among duplicate titles', async () => {
    const a = await seed(store, 'dup');
    const b = await seed(store, 'dup');
    store.sessions.get(a.id)!.updatedAt = 1;
    store.sessions.get(b.id)!.updatedAt = 2;
    expect((await resolveSession(store, 'dup'))?.id).toBe(b.id);
  });

  test('skips archived sessions unless nothing else exists', async () => {
    const live = await seed(store, 'live');
    const dead = await seed(store, 'dead');
    await store.archive(dead.id);
    store.sessions.get(dead.id)!.updatedAt = Date.now() + 100_000;

    expect((await resolveSession(store))?.id).toBe(live.id);
    // archived still reachable by exact id
    expect((await resolveSession(store, dead.id))?.id).toBe(dead.id);

    await store.archive(live.id);
    expect((await resolveSession(store))?.id).toBe(dead.id);
  });

  test('unknown argument resolves to null', async () => {
    await seed(store, 'known');
    expect(await resolveSession(store, 'nope')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* integration against the real SessionStore + sqlite                  */
/* ------------------------------------------------------------------ */

describe('session-ops with the real SessionStore', () => {
  let dir: string;
  let db: Db;
  let store: SessionStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'argo-ops-'));
    db = new Db(join(dir, 'test.db'));
    // SessionStore creates its own schema; the shared migrations table differs
    // on `parts`, so we let the store own it here.
    store = new SessionStore(db);
  });

  afterEach(async () => {
    db.close();
    await removeDir(dir);
  });

  test('export → import → resolve across a real database', async () => {
    const created = await store.create({
      id: 'ses_real',
      projectDir: dir,
      title: 'Real session',
      agent: 'build',
      model: 'anthropic/claude',
      archived: false,
    });
    await store.appendMessage({
      id: 'msg_real',
      sessionId: created.id,
      role: 'user',
      parts: [{ type: 'text', text: 'hello there' }],
      createdAt: 42,
    });

    const json = await exportSession(store, created.id, 'json');
    const imported = await importSession(store, json);
    expect(imported.id).not.toBe(created.id);

    const resolved = await resolveSession(store, 'Real session');
    expect(resolved).not.toBeNull();
    expect([created.id, imported.id]).toContain(resolved!.id);

    const messages = await store.getMessages(imported.id);
    expect(messages[0]!.parts[0]).toEqual({ type: 'text', text: 'hello there' });
  });

  test('resolveSession finds sessions created in the cwd scope', async () => {
    await store.create({
      id: 'ses_cwd',
      projectDir: process.cwd(),
      title: 'cwd session',
      agent: 'build',
      model: 'm',
      archived: false,
    });
    const found = await resolveSession(store);
    expect(found?.id).toBe('ses_cwd');
  });

  test('markdown export of a real session is well formed', async () => {
    const created = await store.create({
      id: 'ses_md',
      projectDir: dir,
      title: 'Markdown',
      agent: 'build',
      model: 'm',
      archived: false,
    });
    await store.appendMessage({
      id: 'msg_md',
      sessionId: created.id,
      role: 'assistant',
      parts: [{ type: 'patch', patchText: '--- a\n+++ b\n' }],
      createdAt: 7,
    });
    const md = await exportSession(store, created.id, 'markdown');
    expect(md).toContain('# Markdown');
    expect(md).toContain('```diff');
    expect(md).toContain('--- a\n+++ b');
  });
});
