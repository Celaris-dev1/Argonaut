import { describe, expect, test } from 'bun:test';
import {
  MessageView,
  attachmentLabel,
  formatCost,
  formatTokens,
  renderBody,
  roleBadge,
  roleColor,
  stringWidth,
  truncate,
  wrapPlain,
  type Message,
  type RenderCtx,
  type Theme,
} from '../src/tui/components/message.ts';
import { parseMarkdown } from '../src/tui/md/parser.ts';

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    accent: '#7aa2f7',
    user: '#7dcfff',
    assistant: '#bb9af7',
    tool: '#e0af68',
    codeBg: '#161a23',
  },
};

/** In-memory cell buffer capturing text calls for assertions. */
class FakeBuf {
  lines = new Map<number, string>();
  styles = new Map<number, unknown>();
  fill(x: number, y: number, w: number, h: number, ch: string): void {
    for (let r = 0; r < h; r++) {
      const row = y + r;
      const prev = this.lines.get(row) ?? '';
      const padded = prev.length < x ? prev + ' '.repeat(x - prev.length) : prev;
      this.lines.set(row, padded.slice(0, x) + ch.repeat(w) + padded.slice(x + w));
    }
  }
  text(x: number, y: number, s: string, style?: unknown): void {
    const prev = this.lines.get(y) ?? '';
    const padded = prev.length < x ? prev + ' '.repeat(x - prev.length) : prev;
    this.lines.set(y, padded.slice(0, x) + s + padded.slice(x + s.length));
    if (style) this.styles.set(y, style);
  }
  set(): void {}
  clear(): void {}
  line(y: number): string {
    return (this.lines.get(y) ?? '').trimEnd();
  }
  all(): string {
    return [...this.lines.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v.trimEnd())
      .join('\n');
  }
}

function ctx(buf: FakeBuf): RenderCtx {
  return { buf: buf as never, theme, focused: false, now: 0 };
}

function msg(over: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    parts: [{ type: 'text', text: 'hello world' }],
    createdAt: 0,
    ...over,
  };
}

function render(m: Message, w = 40, h = 20): FakeBuf {
  const buf = new FakeBuf();
  const view = new MessageView(m);
  view.rect = { x: 0, y: 0, w, h };
  view.render(ctx(buf));
  return buf;
}

describe('stringWidth / truncate / wrapPlain', () => {
  test('counts wide characters as two columns', () => {
    expect(stringWidth('abc')).toBe(3);
    expect(stringWidth('日本')).toBe(4);
  });

  test('truncate respects display width and adds ellipsis', () => {
    expect(truncate('abcdef', 10)).toBe('abcdef');
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('abcdef', 0)).toBe('');
  });

  test('wrapPlain wraps and preserves blank lines', () => {
    const lines = wrapPlain('one two three four', 8);
    for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(8);
    expect(lines.length).toBeGreaterThan(1);
    expect(wrapPlain('a\n\nb', 10)).toEqual(['a', '', 'b']);
  });

  test('wrapPlain hard-breaks long tokens', () => {
    expect(wrapPlain('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });
});

describe('formatters', () => {
  test('formatCost scales precision with magnitude', () => {
    expect(formatCost(0)).toBe('$0.0000');
    expect(formatCost(0.0031)).toBe('$0.0031');
    expect(formatCost(0.5)).toBe('$0.500');
    expect(formatCost(2.5)).toBe('$2.50');
  });

  test('formatTokens compacts large counts', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });

  test('roleBadge pairs glyph with a label (a11y)', () => {
    expect(roleBadge('user')).toEqual({ glyph: '❯', label: 'you' });
    expect(roleBadge('assistant')).toEqual({ glyph: '●', label: 'assistant' });
    expect(roleBadge('tool')).toEqual({ glyph: '⚙', label: 'tool' });
    expect(roleBadge('system').label).toBe('system');
  });

  test('roleColor maps roles to theme slots', () => {
    expect(roleColor('user')).toBe('user');
    expect(roleColor('assistant')).toBe('assistant');
    expect(roleColor('tool')).toBe('tool');
    expect(roleColor('system')).toBe('muted');
  });

  test('attachmentLabel names images and files', () => {
    expect(attachmentLabel({ type: 'image', mime: 'image/png' }, 2)).toBe('[Image #2]');
    expect(attachmentLabel({ type: 'file', path: 'src/a.ts', mime: 'text/plain' }, 1)).toBe(
      '[File a.ts]',
    );
  });
});

describe('renderBody', () => {
  test('renders headings, code fences and lists', () => {
    const nodes = parseMarkdown('# Title\n\n```ts\nconst a = 1;\n```\n\n- one\n- two');
    const lines = renderBody(nodes, 30, theme);
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('# Title');
    expect(text).toContain('```ts');
    expect(text).toContain('const a = 1;');
    expect(text).toContain('• one');
    expect(text).toContain('• two');
  });

  test('code lines carry the code background', () => {
    const lines = renderBody(parseMarkdown('```\nx\n```'), 20, theme);
    const codeLine = lines.find((l) => l.text === 'x');
    expect(codeLine?.style.bg).toBe(theme.colors['codeBg']);
  });

  test('quotes are prefixed with a bar', () => {
    const lines = renderBody(parseMarkdown('> quoted'), 20, theme);
    expect(lines[0]!.text.startsWith('│ ')).toBe(true);
  });
});

describe('MessageView', () => {
  test('renders role header with glyph and label', () => {
    const buf = render(msg({ role: 'user', parts: [{ type: 'text', text: 'hi' }] }));
    expect(buf.line(0)).toContain('❯ you:');
    expect(buf.line(0)).toContain('hi');
  });

  test('assistant body is markdown-rendered', () => {
    const buf = render(msg({ parts: [{ type: 'text', text: '**bold** and `code`' }] }));
    expect(buf.line(0)).toContain('● assistant:');
    expect(buf.all()).toContain('bold');
  });

  test('long bodies wrap onto indented continuation lines', () => {
    const long = 'word '.repeat(40).trim();
    const buf = render(msg({ parts: [{ type: 'text', text: long }] }), 20, 40);
    const lines = buf.all().split('\n').filter((l) => l !== '');
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines.slice(1)) expect(l.startsWith('  ')).toBe(true);
  });

  test('attachment chips render for file and image parts', () => {
    const buf = render(
      msg({
        parts: [
          { type: 'text', text: 'see attached' },
          { type: 'image', mime: 'image/png' },
          { type: 'file', path: 'src/x.ts', mime: 'text/plain' },
        ],
      }),
    );
    const all = buf.all();
    expect(all).toContain('[Image #1]');
    expect(all).toContain('[File x.ts]');
  });

  test('footer shows tokens, cost and model when present', () => {
    const buf = render(
      msg({
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        costUsd: 0.0031,
        model: 'fake-mini',
      }),
    );
    const all = buf.all();
    expect(all).toContain('1.2k tok');
    expect(all).toContain('$0.0031');
    expect(all).toContain('fake-mini');
  });

  test('footer is omitted when there is no usage or cost', () => {
    const view = new MessageView(msg());
    expect(view.footer()).toBeNull();
    const buf = render(msg());
    expect(buf.all()).not.toContain('tok');
  });

  test('footer includes agent when set', () => {
    const view = new MessageView(msg({ agent: 'build' }));
    expect(view.footer()).toBe('@build');
  });

  test('clips to the component rect height', () => {
    const long = 'line\n'.repeat(30);
    const buf = render(msg({ parts: [{ type: 'text', text: long }] }), 30, 5);
    expect(buf.all().split('\n').length).toBeLessThanOrEqual(5);
  });

  test('invisible component renders nothing', () => {
    const buf = new FakeBuf();
    const view = new MessageView(msg());
    view.visible = false;
    view.rect = { x: 0, y: 0, w: 20, h: 5 };
    view.render(ctx(buf));
    expect(buf.all()).toBe('');
  });

  test('setMessage swaps content and marks dirty', () => {
    const view = new MessageView(msg());
    view.render(ctx(new FakeBuf()));
    expect(view.isDirty()).toBe(false);
    view.setMessage(msg({ parts: [{ type: 'text', text: 'changed' }] }));
    expect(view.isDirty()).toBe(true);
    expect(view.bodyText()).toBe('changed');
  });

  test('heightFor matches rendered line count', () => {
    const view = new MessageView(msg({ parts: [{ type: 'text', text: 'a\nb\nc' }] }));
    const buf = render(view.message(), 40, 20);
    const rendered = buf.all().split('\n').filter((l) => l !== '').length;
    expect(view.heightFor(40)).toBe(rendered);
  });

  test('bodyText joins only text parts', () => {
    const view = new MessageView(
      msg({
        parts: [
          { type: 'text', text: 'a' },
          { type: 'tool_call', id: 'c1', name: 'read', input: {} },
          { type: 'text', text: 'b' },
        ],
      }),
    );
    expect(view.bodyText()).toBe('a\nb');
  });

  test('empty message renders just the header', () => {
    const buf = render(msg({ parts: [] }));
    expect(buf.line(0)).toBe('● assistant:');
  });
});
