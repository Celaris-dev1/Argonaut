/**
 * `todo` tool — the model's live task checklist for the current session.
 *
 * Contract (§2): `items[{content,status,activeForm}]`, per-session state
 * persisted in the session store, rendered text output for the timeline.
 *
 * The tool always receives the *complete* list and replaces the stored one, so
 * the model never has to reason about deltas. State lives in `TodoState`, which
 * persists through whichever backend the caller supplies:
 *
 *   - a session store exposing `getTodos`/`setTodos` (preferred),
 *   - a `Db`-like handle (`query`/`exec`) writing the `todos` table,
 *   - nothing at all — an in-process map keeps the tool usable in isolation.
 *
 * Rendering is deterministic and cheap so the loop can re-emit it on every
 * change without extra work.
 */
import { ArgoError, Codes } from '../core/errors';
import { newId } from '../lib/id';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export interface TodoItem {
  content: string;
  status: TodoStatus;
  activeForm: string;
}

export interface TodoSummary {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
  cancelled: number;
}

/** Optional persistence hooks a session store may implement. */
export interface TodoPersistence {
  getTodos?(sessionId: string): Promise<TodoItem[] | null | undefined>;
  setTodos?(sessionId: string, items: TodoItem[]): Promise<void>;
}

/** Minimal `Db` surface used when a raw database handle is supplied. */
export interface TodoDb {
  query<T>(sql: string, params?: unknown[]): T[];
  exec(sql: string, params?: unknown[]): void;
}

export type TodoBackend = TodoPersistence | TodoDb;

const STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled'];

const GLYPHS: Record<TodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
  cancelled: '[-]',
};

/** Process-wide fallback storage, keyed by session id. */
const memory = new Map<string, TodoItem[]>();

function clone(items: readonly TodoItem[]): TodoItem[] {
  return items.map((i) => ({ content: i.content, status: i.status, activeForm: i.activeForm }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDbBackend(backend: TodoBackend | undefined): backend is TodoDb {
  if (!backend) return false;
  const candidate = backend as Partial<TodoDb>;
  return typeof candidate.query === 'function' && typeof candidate.exec === 'function';
}

function isStoreBackend(backend: TodoBackend | undefined): backend is TodoPersistence {
  if (!backend) return false;
  const candidate = backend as TodoPersistence;
  return typeof candidate.getTodos === 'function' || typeof candidate.setTodos === 'function';
}

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, `todo: ${message}`);
}

function parseItem(raw: unknown, index: number): TodoItem {
  if (!isRecord(raw)) fail(`items[${index}] must be an object`);
  const content = raw.content;
  if (typeof content !== 'string' || content.trim() === '') {
    fail(`items[${index}].content must be a non-empty string`);
  }
  const status = raw.status;
  if (typeof status !== 'string' || !STATUSES.includes(status as TodoStatus)) {
    fail(`items[${index}].status must be one of ${STATUSES.join(', ')}`);
  }
  const activeForm = raw.activeForm;
  if (activeForm !== undefined && typeof activeForm !== 'string') {
    fail(`items[${index}].activeForm must be a string`);
  }
  return {
    content,
    status: status as TodoStatus,
    activeForm: typeof activeForm === 'string' && activeForm.trim() !== '' ? activeForm : content,
  };
}

/** Validate raw tool input into a clean item list. */
export function parseTodoItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) fail('items must be an array');
  return raw.map(parseItem);
}

function summarize(items: readonly TodoItem[]): TodoSummary {
  const summary: TodoSummary = {
    total: items.length,
    pending: 0,
    inProgress: 0,
    completed: 0,
    cancelled: 0,
  };
  for (const item of items) {
    if (item.status === 'pending') summary.pending++;
    else if (item.status === 'in_progress') summary.inProgress++;
    else if (item.status === 'completed') summary.completed++;
    else summary.cancelled++;
  }
  return summary;
}

function render(items: readonly TodoItem[]): string {
  if (items.length === 0) return 'No todos.';
  const summary = summarize(items);
  const lines: string[] = [`Todos (${summary.completed}/${summary.total} done)`];
  for (const item of items) {
    const glyph = GLYPHS[item.status];
    lines.push(item.status === 'in_progress' ? `${glyph} ${item.content} (${item.activeForm})` : `${glyph} ${item.content}`);
  }
  return lines.join('\n');
}

/**
 * Per-session todo list. Reads and writes go through the configured backend;
 * the in-process map is always updated too so repeated reads stay cheap and
 * consistent even when the backend is asynchronous or absent.
 */
export class TodoState {
  constructor(private readonly backend?: TodoBackend) {}

  private async load(sessionId: string): Promise<TodoItem[]> {
    const backend = this.backend;
    if (isStoreBackend(backend) && backend.getTodos) {
      const stored = await backend.getTodos(sessionId);
      if (Array.isArray(stored)) return clone(stored);
    } else if (isDbBackend(backend)) {
      const rows = backend.query<{ json: string }>(
        'SELECT json FROM todos WHERE session_id = ? ORDER BY idx ASC',
        [sessionId],
      );
      const items: TodoItem[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.json) as unknown;
          if (isRecord(parsed) && typeof parsed.content === 'string') {
            items.push(parseItem(parsed, items.length));
          }
        } catch {
          // Skip unreadable rows rather than failing the whole list.
        }
      }
      return items;
    }
    const local = memory.get(sessionId);
    return local ? clone(local) : [];
  }

  private async save(sessionId: string, items: readonly TodoItem[]): Promise<void> {
    const snapshot = clone(items);
    memory.set(sessionId, snapshot);

    const backend = this.backend;
    if (isStoreBackend(backend) && backend.setTodos) {
      await backend.setTodos(sessionId, clone(snapshot));
      return;
    }
    if (isDbBackend(backend)) {
      backend.exec('DELETE FROM todos WHERE session_id = ?', [sessionId]);
      snapshot.forEach((item, idx) => {
        backend.exec('INSERT INTO todos (session_id, idx, todo_id, json) VALUES (?, ?, ?, ?)', [
          sessionId,
          idx,
          newId('todo'),
          JSON.stringify(item),
        ]);
      });
    }
  }

  /** Current list for a session (empty when nothing was ever written). */
  async get(sessionId: string): Promise<TodoItem[]> {
    return this.load(sessionId);
  }

  /** Replace the whole list for a session. An empty list clears it. */
  async set(sessionId: string, items: readonly TodoItem[]): Promise<TodoItem[]> {
    const next = clone(items);
    await this.save(sessionId, next);
    return next;
  }

  /** Drop all todos for a session. */
  async clear(sessionId: string): Promise<void> {
    await this.save(sessionId, []);
  }

  /** Checklist text used in the transcript timeline. */
  render(items: readonly TodoItem[]): string {
    return render(items);
  }

  summary(items: readonly TodoItem[]): TodoSummary {
    return summarize(items);
  }
}

export interface TodoInput {
  items: TodoItem[];
}

const schema: Record<string, unknown> = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      description: 'Complete replacement list of todos for this session. Pass [] to clear.',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Imperative description of the task.' },
          status: {
            type: 'string',
            enum: [...STATUSES],
            description: 'pending | in_progress | completed | cancelled',
          },
          activeForm: {
            type: 'string',
            description: 'Present-continuous form shown while the task is in progress.',
          },
        },
        required: ['content', 'status', 'activeForm'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

export const todoTool: Tool<TodoInput> = {
  name: 'todo',
  description:
    'A task list the user can follow. Only for long work with several separate parts, not for a single fix or a question. ' +
    'Never call it on its own: send an update together with the calls of the next part. ' +
    'Send the complete list every time, with one item in_progress; an empty array clears it.',
  schema,
  isReadOnly: false,
  concurrencySafe: false,

  async execute(input: TodoInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'todo: aborted before execution');

    const items = parseTodoItems(input?.items);
    const state = new TodoState(ctx.sessions as unknown as TodoBackend);
    await state.set(ctx.sessionId, items);

    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'todo: aborted after write');

    const text = render(items);
    ctx.emitProgress?.(text);
    return { text };
  },
};

export default todoTool;
