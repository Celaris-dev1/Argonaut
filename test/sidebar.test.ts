import { describe, expect, test } from 'bun:test';
import { Sidebar, type TodoItem, type Theme, type RenderCtx } from '../src/tui/components/sidebar';

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    border: '#444444',
    diffAdd: '#00ff00',
    diffDel: '#ff0000',
  },
};

class FakeBuf {
  cells = new Map<string, { ch: string; style: any }>();
  set(x: number, y: number, ch: string, style?: any) {
    this.cells.set(`${x},${y}`, { ch, style: style ?? {} });
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: any) {
    for (let r = y; r < y + h; r++) for (let c = x; c < x + w; c++) this.set(c, r, ch, style);
  }
  text(x: number, y: number, s: string, style?: any) {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s.charAt(i), style);
  }
  clear(_style?: any) {}
  row(y: number): string {
    let out = '';
    for (let x = 0; x < 40; x++) {
      const c = this.cells.get(`${x},${y}`);
      out += c ? c.ch : ' ';
    }
    return out.replace(/\s+$/, '');
  }
}

function render(sb: Sidebar, w = 30, h = 20): FakeBuf {
  const buf = new FakeBuf();
  sb.rect = { x: 0, y: 0, w, h };
  const ctx: RenderCtx = { buf: buf as any, theme, focused: false, now: 0 };
  sb.render(ctx);
  return buf;
}

const todos: TodoItem[] = [
  { content: 'write parser', status: 'completed' },
  { content: 'write tests', status: 'in_progress', activeForm: 'writing tests' },
  { content: 'ship it', status: 'pending' },
];

describe('Sidebar', () => {
  test('hidden by default, toggle shows', () => {
    const sb = new Sidebar();
    expect(sb.visible).toBe(false);
    sb.toggle();
    expect(sb.visible).toBe(true);
    sb.toggle();
    expect(sb.visible).toBe(false);
  });

  test('renders files and todos sections with counts', () => {
    const sb = new Sidebar();
    sb.visible = true;
    sb.setFilesChanged(['src/a.ts', { path: 'src/b.ts', status: 'added' }]);
    sb.setTodos(todos);
    const buf = render(sb);
    const text = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((y) => buf.row(y)).join('\n');
    expect(text).toContain('▾ Files (2)');
    expect(text).toContain('~ src/a.ts');
    expect(text).toContain('+ src/b.ts');
    expect(text).toContain('Todos 1/3');
    expect(text).toContain('[x] write parser');
    expect(text).toContain('[~] writing tests');
    expect(text).toContain('[ ] ship it');
    expect(text).toContain('MCP');
    expect(text).toContain('LSP');
    expect(text).toContain('available in wave 3');
  });

  test('empty state shows dim placeholders', () => {
    const sb = new Sidebar();
    sb.visible = true;
    const buf = render(sb);
    const text = [0,1,2,3,4,5,6,7,8,9].map((y) => buf.row(y)).join("\n");
    expect(text).toContain('no changes');
    expect(text).toContain('no todos');
  });

  test('section collapse hides children but keeps header', () => {
    const sb = new Sidebar();
    sb.visible = true;
    sb.setTodos(todos);
    expect(sb.toggleSection('todos')).toBe(false); // now collapsed
    const buf = render(sb);
    const text = [0, 1, 2, 3, 4, 5].map((y) => buf.row(y)).join('\n');
    expect(text).toContain('▸ Todos');
    expect(text).not.toContain('[x] write parser');
    expect(sb.toggleSection('todos')).toBe(true);
  });

  test('long lines are truncated to width', () => {
    const sb = new Sidebar();
    sb.visible = true;
    sb.setFilesChanged(['a'.repeat(100)]);
    const buf = render(sb, 20, 10);
    const line = buf.row(1);
    expect(line.length).toBeLessThanOrEqual(20); // inner width (w-1) incl. border col
    expect(line).toContain('…');
  });

  test('scroll clamps to content', () => {
    const sb = new Sidebar();
    sb.visible = true;
    sb.setTodos(todos);
    sb.rect = { x: 0, y: 0, w: 30, h: 3 };
    sb.scrollBy(100);
    expect(sb.scrollBy(1), undefined as any);
    const buf = render(sb, 30, 3);
    const text = [0,1,2,3,4,5,6,7,8,9].map((y) => buf.row(y)).join("\n");
    expect(text).toContain('available in wave 3'); // bottom of content visible
  });

  test('renders border column', () => {
    const sb = new Sidebar();
    sb.visible = true;
    const buf = render(sb, 10, 5);
    for (let y = 0; y < 5; y++) {
      expect(buf.cells.get(`9,${y}`)!.ch).toBe('│');
    }
  });
});
