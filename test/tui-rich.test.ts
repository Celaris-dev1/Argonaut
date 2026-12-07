import { describe, expect, test } from 'bun:test';
import { RichRenderer, diffLines, isEcho, toolTitle, wrap } from '../src/tui/components/rich.ts';
import type { ToolState } from '../src/tui/components/rich.ts';
import type { Message } from '../src/core/types.ts';

const theme = { name: 't', mode: 'dark' as const, colors: { fg: '#fff', muted: '#888', accent: '#0af', success: '#0f0', error: '#f00' } };
const text = (lines: ReturnType<RichRenderer['render']>) =>
  lines.map((l) => (l.spans ? l.spans.map((s) => s.text).join('') : l.text));

function msg(parts: Message['parts'], role: Message['role'] = 'assistant'): Message {
  return { id: 'm', sessionId: 's', role, parts, createdAt: 0 };
}

describe('rich renderer', () => {
  test('drops reasoning the model repeats as its reply', () => {
    expect(isEcho('Let me read the files.', 'Let me read the files.')).toBe(true);
    expect(isEcho('Plan: check tests first', 'All done.')).toBe(false);
    const out = text(new RichRenderer().render(msg([
      { type: 'reasoning', text: 'Let me read the files.' },
      { type: 'text', text: 'Let me read the files.' },
    ]), 80, theme));
    expect(out.filter((l) => l.includes('Let me read')).length).toBe(1);
  });

  test('shows an edit as a diff once the tool finishes', () => {
    const tools = new Map<string, ToolState>([['c1', { status: 'success', output: 'ok' }]]);
    const out = text(new RichRenderer(tools).render(msg([
      { type: 'tool_call', id: 'c1', name: 'edit', input: { path: 'src/math.ts', old: 'return a * b;', new: 'return a + b;' } },
    ]), 80, theme));
    expect(out[0]).toContain('Edit src/math.ts');
    expect(out.join('\n')).toContain('- return a * b;');
    expect(out.join('\n')).toContain('+ return a + b;');
  });

  test('shell output is clipped to a few lines', () => {
    const tools = new Map<string, ToolState>([['c1', { status: 'success', output: 'a\nb\nc\nd\ne\nf\ng' }]]);
    const out = text(new RichRenderer(tools).render(msg([
      { type: 'tool_call', id: 'c1', name: 'shell', input: { command: 'bun test' } },
    ]), 80, theme));
    expect(out[0]).toContain('Run bun test');
    expect(out.join('\n')).toContain('… 2 earlier lines');
  });

  test('helpers', () => {
    expect(diffLines([{ old: 'x\ny', new: 'x\nz' }])).toEqual([{ kind: '-', text: 'y' }, { kind: '+', text: 'z' }]);
    expect(toolTitle({ type: 'tool_call', id: 'c', name: 'grep', input: { pattern: 'add' } })).toEqual({ verb: 'Search', arg: '"add"' });
    expect(wrap('one two three', 7)).toEqual(['one two', 'three']);
  });
});
