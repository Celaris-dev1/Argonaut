import { describe, expect, test } from 'bun:test';
import {
  TodoPanel,
  todosFromToolInput,
  renderTodoLines,
  type TodoItem,
  type TodoTheme,
} from '../src/tui/todo-panel';

const theme: TodoTheme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    accent: '#00aaff',
    warn: '#ffaa00',
    success: '#00cc66',
    border: '#444444',
    sel: '#222222',
  },
};

/** Minimal in-memory cell buffer matching the CellBuffer surface. */
class FakeBuf {
  cells = new Map<string, { ch: string; style: any }>();
  set(x: number, y: number, ch: string, style?: any): void {
    this.cells.set(`${x},${y}`, { ch, style: style ?? {} });
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: any): void {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, ch, style);
  }
  text(x: number, y: number, s: string, style?: any): void {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s[i]!, style);
  }
  clear(): void {}
  rowText(y: number): string {
    let out = '';
    for (let x = 0; x < 80; x++) {
      const c = this.cells.get(`${x},${y}`);
      out += c ? c!.ch : ' ';
    }
    return out.trimEnd();
  }
}

function items(...specs: Array<[string, TodoItem['status']]>): TodoItem[] {
  return specs.map(([content, status]) => ({ content, status, activeForm: content }));
}

describe('todosFromToolInput', () => {
  test('parses a valid todo tool payload', () => {
    const out = todosFromToolInput({
      items: [
        { content: 'write tests', status: 'in_progress', activeForm: 'writing tests' },
        { content: 'ship it', status: 'pending' },
      ],
    });
    expect(out).not.toBeNull();
    expect(out!.length).toBe(2);
    expect(out![0]!.activeForm).toBe('writing tests');
    expect(out![1]!.activeForm).toBe('ship it'); // defaults to content
  });

  test('rejects non-todo payloads and malformed items', () => {
    expect(todosFromToolInput(null)).toBeNull();
    expect(todosFromToolInput({ name: 'edit' })).toBeNull();
    expect(todosFromToolInput({ items: 'nope' })).toBeNull();
    const out = todosFromToolInput({
      items: [{ content: '', status: 'pending' }, { content: 'ok', status: 'bogus' }, { content: 'fine', status: 'completed' }],
    });
    expect(out).toEqual([{ content: 'fine', status: 'completed', activeForm: 'fine' }]);
  });
});

describe('renderTodoLines', () => {
  test('header shows done/total and glyphs per status', () => {
    const lines = renderTodoLines(
      items(['a', 'pending'], ['b', 'in_progress'], ['c', 'completed']),
      60,
      theme,
      -1,
    );
    expect(lines[0]!.text).toBe('Todos (1/3 done)');
    expect(lines[1]!.text).toBe('[ ] a');
    expect(lines[2]!.text).toBe('[~] b');
    expect(lines[3]!.text).toBe('[x] c');
  });

  test('in_progress shows activeForm when distinct', () => {
    const lines = renderTodoLines(
      [{ content: 'refactor', status: 'in_progress', activeForm: 'refactoring module' }],
      60,
      theme,
      -1,
    );
    expect(lines[1]!.text).toBe('[~] refactor (refactoring module)');
  });

  test('empty list renders placeholder', () => {
    const lines = renderTodoLines([], 40, theme, -1);
    expect(lines[0]!.text).toBe('Todos (0/0 done)');
    expect(lines[1]!.text).toBe('No todos.');
  });

  test('selected row gets sel background and a text status label (a11y)', () => {
    const lines = renderTodoLines(items(['a', 'pending'], ['b', 'pending']), 60, theme, 1);
    expect(lines[2]!.style.bg).toBe(theme.colors.sel);
    expect(lines[2]!.text).toContain('pending');
    expect(lines[1]!.style.bg).toBeUndefined();
  });

  test('long text is clamped to width with ellipsis', () => {
    const lines = renderTodoLines(items(['x'.repeat(100), 'pending']), 20, theme, -1);
    expect(lines[1]!.text.length).toBe(20);
    expect(lines[1]!.text.endsWith('…')).toBe(true);
  });

  test('warns when more than one item is in progress', () => {
    const lines = renderTodoLines(items(['a', 'in_progress'], ['b', 'in_progress']), 60, theme, -1);
    expect(lines.some((l) => l.text.includes('warning: 2 items in progress'))).toBe(true);
  });
});

describe('TodoPanel', () => {
  test('starts hidden, toggles visible', () => {
    const p = new TodoPanel();
    expect(p.visible).toBe(false);
    p.toggle();
    expect(p.visible).toBe(true);
    p.toggle();
    expect(p.visible).toBe(false);
  });

  test('setTodos stores a defensive copy', () => {
    const p = new TodoPanel();
    const src = items(['a', 'pending']);
    p.setTodos(src);
    src[0]!.status = 'completed';
    expect(p.todos()[0]!.status).toBe('pending');
  });

  test('renders todo list into the buffer when open', () => {
    const p = new TodoPanel();
    p.rect = { x: 0, y: 0, w: 40, h: 6 };
    p.setTodos(items(['task one', 'pending'], ['task two', 'in_progress']));
    p.open();
    const buf = new FakeBuf();
    p.render({ buf, theme, focused: false, now: 0 });
    const text = buf.rowText(1) + '\n' + buf.rowText(2) + '\n' + buf.rowText(3);
    expect(text).toContain('Todos (0/2 done)');
    expect(text).toContain('[ ] task one');
    expect(text).toContain('[~] task two');
  });

  test('does not render when closed', () => {
    const p = new TodoPanel();
    p.rect = { x: 0, y: 0, w: 40, h: 6 };
    p.setTodos(items(['a', 'pending']));
    const buf = new FakeBuf();
    p.render({ buf, theme, focused: false, now: 0 });
    expect(buf.rowText(1)).toBe('');
  });

  test('keyboard navigation when focused', () => {
    const p = new TodoPanel();
    p.setTodos(items(['a', 'pending'], ['b', 'pending'], ['c', 'pending']));
    p.open();
    p.focused = true;
    p.onKey({ key: 'down', mods: [] });
    p.onKey({ key: 'down', mods: [] });
    p.onKey({ key: 'down', mods: [] }); // clamped at last
    const lines = renderTodoLines(p.todos(), 60, theme, p['selected']);
    expect(lines[3]!.text).toContain('c');
    p.onKey({ key: 'space', mods: [] });
    expect(p.todos()[2]!.status).toBe('in_progress');
    p.onKey({ key: 'esc', mods: [] });
    expect(p.visible).toBe(false);
  });

  test('ignores keys when not focused', () => {
    const p = new TodoPanel();
    p.setTodos(items(['a', 'pending']));
    p.open();
    expect(p.onKey({ key: 'down', mods: [] })).toBe(false);
  });

  test('dirty flag lifecycle', () => {
    const p = new TodoPanel();
    expect(p.takeDirty()).toBe(true); // initial
    expect(p.takeDirty()).toBe(false);
    p.setTodos(items(['a', 'pending']));
    expect(p.takeDirty()).toBe(true);
    p.render({ buf: new FakeBuf(), theme, focused: false, now: 0 });
    expect(p.takeDirty()).toBe(false);
  });
});

describe('bus integration', () => {
  class FakeBus {
    private handlers = new Map<string, Array<(p: any) => void>>();
    on(name: string, fn: (p: any) => void): () => void {
      const list = this.handlers.get(name) ?? [];
      list.push(fn);
      this.handlers.set(name, list);
      return () => {
        const l = this.handlers.get(name);
        if (l) this.handlers.set(name, l.filter((f) => f !== fn));
      };
    }
    emit(name: string, payload: any): void {
      for (const fn of this.handlers.get(name) ?? []) fn(payload);
    }
  }

  test('live-updates from todo tool.start events', () => {
    const bus = new FakeBus();
    const p = new TodoPanel();
    p.attach(bus);
    p.open();

    bus.emit('tool.start', {
      sessionId: 's1',
      callId: 'c1',
      name: 'todo',
      input: {
        items: [
          { content: 'plan', status: 'completed', activeForm: 'planning' },
          { content: 'build', status: 'in_progress', activeForm: 'building' },
        ],
      },
    });
    expect(p.todos().length).toBe(2);
    expect(p.todos()[1]!.status).toBe('in_progress');

    // Non-todo tool events are ignored.
    bus.emit('tool.start', { sessionId: 's1', callId: 'c2', name: 'edit', input: {} });
    expect(p.todos().length).toBe(2);

    // tool.start marked dirty; consume it.
    expect(p.takeDirty()).toBe(true);
    expect(p.takeDirty()).toBe(false);
    bus.emit('tool.end', { sessionId: 's1', callId: 'c1', output: { text: 'Todos (1/2 done)' }, isError: false, durationMs: 1 });
    expect(p.takeDirty()).toBe(true);
  });

  test('detach stops listening', () => {
    const bus = new FakeBus();
    const p = new TodoPanel();
    const detach = p.attach(bus);
    detach();
    bus.emit('tool.start', { sessionId: 's', callId: 'c', name: 'todo', input: { items: [{ content: 'x', status: 'pending' }] } });
    expect(p.todos().length).toBe(0);
  });

  test('end-to-end: bus event then render shows the list', () => {
    const bus = new FakeBus();
    const p = new TodoPanel();
    p.attach(bus);
    p.rect = { x: 0, y: 0, w: 50, h: 5 };
    p.open();
    bus.emit('tool.start', {
      sessionId: 's',
      callId: 'c',
      name: 'todo',
      input: { items: [{ content: 'fix bug', status: 'in_progress', activeForm: 'fixing bug' }] },
    });
    const buf = new FakeBuf();
    p.render({ buf, theme, focused: false, now: 0 });
    const text = buf.rowText(1) + '\n' + buf.rowText(2);
    expect(text).toContain('Todos (0/1 done)');
    expect(text).toContain('[~] fix bug (fixing bug)');
  });
});
