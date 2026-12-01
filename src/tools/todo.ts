import { ArgoError, Codes } from '../core/errors.ts';
import type { ToolOutput } from '../core/types.ts';
import type { Tool, ToolCtx } from './interface.ts';

/**
 * Todo tool (contract §2).
 *
 * The model maintains a short, live-rendered checklist for the current session.
 * State is per-session and persisted through the session store when the store
 * exposes the optional todo hooks; otherwise it degrades to an in-process map so
 * the tool stays usable in isolation (tests, embedded use).
 */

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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseItem(raw: unknown, index: number): TodoItem {
  if (!isRecord(raw)) {
    throw new ArgoError(Codes.ToolFailed, `todo: items[${index}] must be an object`);
  }
  const content = raw.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new ArgoError(Codes.ToolFailed, `todo: items[${index}].content must be a non-empty string`);
  }
  const status = raw.status;
  if (typeof status !== 'string' || !STATUSES.includes(status as TodoStatus)) {
    throw new ArgoError(
      Codes.ToolFailed,
      `todo: items[${index}].status must be one of ${STATUSES.join(', ')}`,
    );
  }
  const activeForm = raw.activeForm;
  if (activeForm !== undefined && typeof activeForm !== 'string') {
    throw new ArgoError(Codes.ToolFailed, `todo: items[${index}].activeForm must be a string`);
  }
  return {
    content,
    status: status as TodoStatus,
    activeForm: typeof activeForm === 'string' && activeForm.trim() !== '' ? activeForm : content,
  };
}

function parseItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) {
    throw new ArgoError(Codes.ToolFailed, 'todo: items must be an array');
  }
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
    if (item.status === 'in_progress') {
      lines.push(`${glyph} ${item.content} (${item.activeForm})`);
    } else {
      lines.push(`${glyph} ${item.content}`);
    }
  }
  return lines.join('\n');
}

export class TodoState {
  constructor(private readonly persistence?: TodoPersistence) {}

  private async load(sessionId: string): Promise<TodoItem[]> {
    const store = this.persistence;
    if (store?.getTodos) {
      const stored = await store.getTodos(sessionId);
      if (Array.isArray(stored)) return clone(stored);
    }
    const local = memory.get(sessionId);
    return local ? clone(local) : [];
  }

  private async save(sessionId: string, items: TodoItem[]): Promise<void> {
    const snapshot = clone(items);
    memory.set(sessionId, snapshot);
    const store = this.persistence;
    if (store?.setTodos) {
      await store.setTodos(sessionId, clone(snapshot));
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

  /** Markdown-ish checklist used in the transcript timeline. */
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

const schema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      description: 'Full replacement list of todos for this session. Pass [] to clear.',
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
} as const;

export const todoTool: Tool<TodoInput> = {
  name: 'todo',
  description:
    'Maintain the session todo list. Send the complete list every time; pass an empty array to clear it. ' +
    'Keep exactly one item in_progress while working and mark items completed as soon as they are done.',
  schema: schema as unknown as Record<string, unknown>,
  isReadOnly: false,
  concurrencySafe: false,
  async execute(input: TodoInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, 'todo: aborted before execution');
    }
    const items = parseItems(input?.items);
    const state = new TodoState(ctx.sessions as unknown as TodoPersistence);
    await state.set(ctx.sessionId, items);
    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, 'todo: aborted after write');
    }
    const text = render(items);
    ctx.emitProgress?.(text);
    return { text };
  },
};

export default todoTool;
