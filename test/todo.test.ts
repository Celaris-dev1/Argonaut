import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';
import { TodoState, todoTool, parseTodoItems } from '../src/tools/todo';
import type { TodoItem } from '../src/tools/todo';
import { Db } from '../src/storage/db';
import { removeDir } from './remove-dir.ts';

/* ------------------------------------------------------------------ */
/* Stubs                                                               */
/* ------------------------------------------------------------------ */

/** Minimal session-store stand-in exposing only the todo hooks. */
class FakeSessions {
  readonly rows = new Map<string, TodoItem[]>();
  readonly writes: string[] = [];

  async getTodos(sessionId: string): Promise<TodoItem[] | null> {
    const row = this.rows.get(sessionId);
    return row ? row.map((i) => ({ ...i })) : null;
  }

  async setTodos(sessionId: string, items: TodoItem[]): Promise<void> {
    this.writes.push(sessionId);
    this.rows.set(sessionId, items.map((i) => ({ ...i })));
  }
}

function makeCtx(sessions: unknown, overrides: Partial<ToolCtx> = {}): ToolCtx {
  const progress: string[] = [];
  const ctx = {
    sessionId: 'ses_test',
    cwd: '/tmp/project',
    signal: new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] } as unknown as ToolCtx['config'],
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: sessions as ToolCtx['sessions'],
    emitProgress: (text: string) => progress.push(text),
    ...overrides,
  } as ToolCtx;
  (ctx as unknown as { progress: string[] }).progress = progress;
  return ctx;
}

const sample: TodoItem[] = [
  { content: 'Read the failing test', status: 'completed', activeForm: 'Reading the failing test' },
  { content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing the bug' },
  { content: 'Run the suite', status: 'pending', activeForm: 'Running the suite' },
];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-todo-'));
});

afterEach(async () => {
  await removeDir(dir);
});

/* ------------------------------------------------------------------ */
/* Tool metadata                                                       */
/* ------------------------------------------------------------------ */

describe('todo tool metadata', () => {
  test('name, description and schema are well formed', () => {
    expect(todoTool.name).toBe('todo');
    expect(todoTool.description.length).toBeGreaterThan(20);
    expect(todoTool.isReadOnly).toBe(false);
    expect(todoTool.concurrencySafe).toBe(false);
    expect(todoTool.schema.type).toBe('object');
    expect(todoTool.schema.required).toEqual(['items']);
    const items = (todoTool.schema.properties as Record<string, any>).items;
    expect(items.type).toBe('array');
    expect(items.items.required).toEqual(['content', 'status', 'activeForm']);
    expect(items.items.properties.status.enum).toEqual([
      'pending',
      'in_progress',
      'completed',
      'cancelled',
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

describe('TodoState rendering', () => {
  test('renders a checklist with progress header', async () => {
    const state = new TodoState();
    const text = state.render(sample);
    expect(text.split('\n')[0]).toBe('Todos (1/3 done)');
    expect(text).toContain('[x] Read the failing test');
    expect(text).toContain('[~] Fix the bug (Fixing the bug)');
    expect(text).toContain('[ ] Run the suite');
  });

  test('empty list renders a placeholder', () => {
    expect(new TodoState().render([])).toBe('No todos.');
  });

  test('summary counts every status', () => {
    const summary = new TodoState().summary([
      ...sample,
      { content: 'Skipped', status: 'cancelled', activeForm: 'Skipping' },
    ]);
    expect(summary).toEqual({
      total: 4,
      pending: 1,
      inProgress: 1,
      completed: 1,
      cancelled: 1,
    });
  });
});

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

describe('TodoState persistence', () => {
  test('round-trips through the session store', async () => {
    const sessions = new FakeSessions();
    const state = new TodoState(sessions);
    await state.set('ses_a', sample);
    expect(sessions.writes).toEqual(['ses_a']);
    expect(await state.get('ses_a')).toEqual(sample);
  });

  test('sessions are isolated from each other', async () => {
    const sessions = new FakeSessions();
    const state = new TodoState(sessions);
    await state.set('ses_a', sample);
    await state.set('ses_b', []);
    expect(await state.get('ses_a')).toHaveLength(3);
    expect(await state.get('ses_b')).toHaveLength(0);
  });

  test('clear empties the list', async () => {
    const sessions = new FakeSessions();
    const state = new TodoState(sessions);
    await state.set('ses_a', sample);
    await state.clear('ses_a');
    expect(await state.get('ses_a')).toEqual([]);
  });

  test('falls back to memory without a backend', async () => {
    const state = new TodoState();
    await state.set('ses_mem', sample);
    expect(await state.get('ses_mem')).toHaveLength(3);
  });

  test('persists through a raw Db handle', async () => {
    const db = new Db(join(dir, 'argo.db'));
    db.migrate();
    db.exec(
      'INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      ['ses_db', dir, 't', 'build', 'm', Date.now(), Date.now()],
    );

    const state = new TodoState(db);
    await state.set('ses_db', sample);
    expect(await state.get('ses_db')).toEqual(sample);

    // Replacement, not append.
    await state.set('ses_db', [sample[0]!]);
    expect(await state.get('ses_db')).toEqual([sample[0]!]);

    const rows = db.query<{ idx: number }>('SELECT idx FROM todos WHERE session_id = ?', ['ses_db']);
    expect(rows.map((r) => r.idx)).toEqual([0]);
  });

  test('returned lists are copies', async () => {
    const state = new TodoState();
    await state.set('ses_copy', sample);
    const first = await state.get('ses_copy');
    first[0]!.content = 'mutated';
    expect((await state.get('ses_copy'))[0]!.content).toBe('Read the failing test');
  });
});

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

describe('parseTodoItems', () => {
  test('accepts a valid list', () => {
    expect(parseTodoItems(sample)).toEqual(sample);
  });

  test('defaults activeForm to content', () => {
    const parsed = parseTodoItems([{ content: 'Do it', status: 'pending' }]);
    expect(parsed[0]!.activeForm).toBe('Do it');
  });

  test('rejects a non-array', () => {
    expect(() => parseTodoItems({})).toThrow(ArgoError);
  });

  test('rejects an empty content', () => {
    expect(() => parseTodoItems([{ content: '  ', status: 'pending', activeForm: 'x' }])).toThrow(
      /content/,
    );
  });

  test('rejects an unknown status', () => {
    expect(() => parseTodoItems([{ content: 'x', status: 'doing', activeForm: 'x' }])).toThrow(
      /status/,
    );
  });

  test('rejects a non-string activeForm', () => {
    expect(() => parseTodoItems([{ content: 'x', status: 'pending', activeForm: 3 }])).toThrow(
      /activeForm/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* execute()                                                           */
/* ------------------------------------------------------------------ */

describe('todo tool execute', () => {
  test('stores the list and returns rendered text', async () => {
    const sessions = new FakeSessions();
    const ctx = makeCtx(sessions);
    const out = await todoTool.execute({ items: sample }, ctx);

    expect(out.text.split('\n')[0]).toBe('Todos (1/3 done)');
    expect(out.spilledToFile).toBeUndefined();
    expect(await sessions.getTodos('ses_test')).toEqual(sample);
  });

  test('emits progress with the rendered list', async () => {
    const ctx = makeCtx(new FakeSessions());
    await todoTool.execute({ items: sample }, ctx);
    const progress = (ctx as unknown as { progress: string[] }).progress;
    expect(progress).toHaveLength(1);
    expect(progress[0]).toContain('Fix the bug');
  });

  test('empty array clears the list', async () => {
    const sessions = new FakeSessions();
    const ctx = makeCtx(sessions);
    await todoTool.execute({ items: sample }, ctx);
    const out = await todoTool.execute({ items: [] }, ctx);
    expect(out.text).toBe('No todos.');
    expect(await sessions.getTodos('ses_test')).toEqual([]);
  });

  test('invalid input throws tool.failed', async () => {
    const ctx = makeCtx(new FakeSessions());
    const err = await todoTool.execute({ items: 'nope' as unknown as TodoItem[] }, ctx).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe(Codes.ToolFailed);
  });

  test('aborted signal throws abort before writing', async () => {
    const sessions = new FakeSessions();
    const controller = new AbortController();
    controller.abort();
    const ctx = makeCtx(sessions, { signal: controller.signal });
    const err = await todoTool.execute({ items: sample }, ctx).catch((e) => e);
    expect((err as ArgoError).code).toBe(Codes.Abort);
    expect(sessions.writes).toEqual([]);
  });

  test('works without a session store', async () => {
    const ctx = makeCtx(undefined);
    const out = await todoTool.execute({ items: sample }, ctx);
    expect(out.text).toContain('Fix the bug');
  });
});
