import { describe, expect, test } from 'bun:test';
import {
  ToolCallView,
  displayWidth,
  truncate,
  formatDuration,
  previewValue,
  inputPreview,
  diffPair,
  type Theme,
  type Style,
} from '../src/tui/components/toolcall';

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#888888',
    accent: '#00aaff',
    error: '#ff4444',
    warn: '#ffaa00',
    success: '#00cc66',
    diffAdd: '#00cc66',
    diffDel: '#ff4444',
    diffWord: '#ffff00',
    codeBg: '#111111',
    user: '#00aaff',
    assistant: '#ffffff',
    tool: '#cc88ff',
    thinking: '#888888',
    perm: '#ffaa00',
    border: '#444444',
    sel: '#222222',
  },
};

/** Minimal in-memory cell buffer matching the CellBuffer surface. */
class FakeBuf {
  cells = new Map<string, { ch: string; style: Style }>();
  set(x: number, y: number, ch: string, style?: Style): void {
    this.cells.set(`${x},${y}`, { ch, style: style ?? {} });
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, ch, style);
  }
  text(x: number, y: number, s: string, style?: Style): void {
    let cx = x;
    for (const ch of s) {
      this.set(cx, y, ch, style);
      cx += displayWidth(ch);
    }
  }
  rowText(y: number, width = 100): string {
    let out = '';
    for (let x = 0; x < width; x++) {
      const c = this.cells.get(`${x},${y}`);
      out += c ? c.ch : ' ';
    }
    return out.trimEnd();
  }
  styleAt(x: number, y: number): Style | undefined {
    return this.cells.get(`${x},${y}`)?.style;
  }
}

function render(view: ToolCallView, width = 80): FakeBuf {
  const buf = new FakeBuf();
  view.rect = { x: 0, y: 0, w: width, h: view.height(width) };
  view.render({ buf, theme, focused: false, now: 0 });
  return buf;
}

describe('displayWidth / truncate', () => {
  test('counts ASCII as one cell', () => {
    expect(displayWidth('abc')).toBe(3);
  });

  test('counts wide CJK chars as two cells', () => {
    expect(displayWidth('日本')).toBe(4);
  });

  test('truncate leaves short strings alone', () => {
    expect(truncate('abc', 10)).toBe('abc');
  });

  test('truncate cuts and appends an ellipsis', () => {
    const out = truncate('abcdefghij', 5);
    expect(displayWidth(out)).toBeLessThanOrEqual(5);
    expect(out.endsWith('\u2026')).toBe(true);
  });

  test('truncate respects wide chars', () => {
    const out = truncate('日本語です', 5);
    expect(displayWidth(out)).toBeLessThanOrEqual(5);
  });
});

describe('formatDuration', () => {
  test('milliseconds', () => {
    expect(formatDuration(12)).toBe('12ms');
  });
  test('seconds', () => {
    expect(formatDuration(1500)).toBe('1.5s');
  });
  test('minutes', () => {
    expect(formatDuration(65_000)).toBe('1m05s');
  });
  test('guards against negatives / NaN', () => {
    expect(formatDuration(-5)).toBe('0ms');
    expect(formatDuration(Number.NaN)).toBe('0ms');
  });
});

describe('previewValue', () => {
  test('collapses whitespace in strings', () => {
    expect(previewValue('a\n  b\tc')).toBe('a b c');
  });
  test('truncates long strings', () => {
    const out = previewValue('x'.repeat(200));
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out.endsWith('\u2026')).toBe(true);
  });
  test('summarises arrays and objects', () => {
    expect(previewValue([1, 2, 3])).toBe('[3 items]');
    expect(previewValue({ a: 1, b: 2 })).toBe('{a, b}');
  });
  test('renders primitives', () => {
    expect(previewValue(42)).toBe('42');
    expect(previewValue(true)).toBe('true');
    expect(previewValue(null)).toBe('null');
  });
});

describe('inputPreview', () => {
  test('leads with the path for file tools', () => {
    const lines = inputPreview('read', { path: 'src/a.ts', offset: 10 });
    expect(lines[0]).toBe('src/a.ts');
    expect(lines[1]).toBe('offset: 10');
  });

  test('hides raw diff bodies for edit', () => {
    const lines = inputPreview('edit', {
      path: 'src/a.ts',
      old: 'x'.repeat(500),
      new: 'y'.repeat(500),
    });
    expect(lines).toEqual(['src/a.ts']);
  });

  test('caps the number of preview lines', () => {
    const input: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) input[`k${i}`] = i;
    const lines = inputPreview('shell', input);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines[lines.length - 1]).toBe('\u2026');
  });
});

describe('diffPair', () => {
  test('edit yields old/new', () => {
    expect(diffPair('edit', { old: 'a', new: 'b' })).toEqual({ oldText: 'a', newText: 'b' });
  });

  test('write yields empty old and full content as new', () => {
    expect(diffPair('write', { content: 'hello' })).toEqual({ oldText: '', newText: 'hello' });
  });

  test('multiedit joins edits', () => {
    const pair = diffPair('multiedit', {
      edits: [
        { old: 'a', new: 'b' },
        { old: 'c', new: 'd' },
      ],
    });
    expect(pair).toEqual({ oldText: 'a\nc', newText: 'b\nd' });
  });

  test('patch extracts +/- lines', () => {
    const patch = ['*** Begin Patch', '*** Update File: a.ts', '@@', '-old', '+new', '*** End Patch'].join('\n');
    expect(diffPair('patch', { patch })).toEqual({ oldText: 'old', newText: 'new' });
  });

  test('non-diff tool returns null', () => {
    expect(diffPair('read', { path: 'a' })).toBeNull();
  });

  test('edit with missing fields returns null', () => {
    expect(diffPair('edit', { old: 'a' })).toBeNull();
  });
});

describe('ToolCallView header', () => {
  test('collapsed by default and shows name + status label', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: { path: 'a.ts' } });
    expect(view.collapsed).toBe(true);
    const buf = render(view);
    const header = buf.rowText(0);
    expect(header).toContain('read');
    expect(header).toContain('queued');
    expect(header).toContain('\u25B8'); // collapsed arrow
  });

  test('running status shows the running label', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: {} });
    view.start(0);
    const buf = render(view);
    expect(buf.rowText(0)).toContain('running');
  });

  test('success shows done label and duration', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: { path: 'a.ts' } });
    view.finish({ text: 'ok' }, 12);
    const buf = render(view);
    const header = buf.rowText(0);
    expect(header).toContain('done');
    expect(header).toContain('12ms');
  });

  test('error shows failed label', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: {} });
    view.fail('boom', 5);
    const buf = render(view);
    expect(buf.rowText(0)).toContain('failed');
  });

  test('status glyph is coloured via the theme', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    view.finish({ text: 'ok' }, 3);
    const buf = render(view);
    const header = buf.rowText(0);
    const idx = header.indexOf('\u2713');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(buf.styleAt(idx, 0)?.fg).toBe(theme.colors['success']);
  });

  test('header is truncated to the width', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'a-very-long-tool-name-here', input: {} });
    const buf = render(view, 12);
    expect(displayWidth(buf.rowText(0))).toBeLessThanOrEqual(12);
  });
});

describe('ToolCallView body', () => {
  test('collapsed view renders only the header', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: { path: 'a.ts' } });
    expect(view.height(80)).toBe(1);
  });

  test('expanded view shows the input preview', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: { path: 'src/a.ts', offset: 10 } });
    view.expand();
    const buf = render(view);
    expect(buf.rowText(1)).toContain('src/a.ts');
    expect(buf.rowText(2)).toContain('offset: 10');
  });

  test('expanded edit shows an inline diff with +/- lines', () => {
    const view = new ToolCallView({
      callId: 'c1',
      name: 'edit',
      input: { path: 'a.ts', old: 'const x = 1;', new: 'const x = 2;' },
    });
    view.expand();
    const buf = render(view);
    const all = Array.from({ length: view.height(80) }, (_, i) => buf.rowText(i)).join('\n');
    expect(all).toContain('-const x = 1;');
    expect(all).toContain('+const x = 2;');
  });

  test('diff add/del lines are coloured', () => {
    const view = new ToolCallView({
      callId: 'c1',
      name: 'edit',
      input: { path: 'a.ts', old: 'aaa', new: 'bbb' },
    });
    view.expand();
    const buf = render(view);
    const lines = view.buildLines(80);
    const delIdx = lines.findIndex((l) => l.text.includes('-aaa'));
    const addIdx = lines.findIndex((l) => l.text.includes('+bbb'));
    expect(delIdx).toBeGreaterThan(0);
    expect(addIdx).toBeGreaterThan(0);
    expect(buf.styleAt(2, delIdx)?.fg).toBe(theme.colors['diffDel']);
    expect(buf.styleAt(2, addIdx)?.fg).toBe(theme.colors['diffAdd']);
  });

  test('write shows content as additions', () => {
    const view = new ToolCallView({
      callId: 'c1',
      name: 'write',
      input: { path: 'new.ts', content: 'line one\nline two' },
    });
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('+line one'))).toBe(true);
    expect(lines.some((l) => l.includes('+line two'))).toBe(true);
  });

  test('result body is shown when expanded', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: { command: 'ls' } });
    view.finish({ text: 'file-a\nfile-b' }, 8);
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('file-a'))).toBe(true);
    expect(lines.some((l) => l.includes('file-b'))).toBe(true);
  });

  test('spill-file notice replaces the body', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: { command: 'cat big' } });
    view.finish({ text: 'x'.repeat(10_000), spilledToFile: '/tmp/argo-out-1.txt' }, 20);
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('spilled to') && l.includes('/tmp/argo-out-1.txt'))).toBe(true);
    // The huge body must not be rendered.
    expect(lines.some((l) => l.includes('xxxxxxxxxx'))).toBe(false);
  });

  test('long result bodies are truncated with a notice', () => {
    const body = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: {} });
    view.finish({ text: body }, 1);
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('more lines'))).toBe(true);
  });

  test('error result body is still rendered', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'shell', input: {} });
    view.fail({ text: 'command not found' }, 2);
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('command not found'))).toBe(true);
  });
});

describe('ToolCallView interaction', () => {
  test('toggle flips collapsed state', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    expect(view.collapsed).toBe(true);
    view.toggle();
    expect(view.collapsed).toBe(false);
    view.toggle();
    expect(view.collapsed).toBe(true);
  });

  test('enter key toggles', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    expect(view.onKey({ key: 'enter', mods: [] })).toBe(true);
    expect(view.collapsed).toBe(false);
  });

  test('right expands, left collapses', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    view.onKey({ key: 'right', mods: [] });
    expect(view.collapsed).toBe(false);
    view.onKey({ key: 'left', mods: [] });
    expect(view.collapsed).toBe(true);
  });

  test('ctrl-modified keys are not consumed', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    expect(view.onKey({ key: 'enter', mods: ['ctrl'] })).toBe(false);
  });

  test('clicking the header toggles', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    view.rect = { x: 0, y: 5, w: 40, h: 1 };
    expect(view.onMouse({ kind: 'down', x: 3, y: 5, button: 0 })).toBe(true);
    expect(view.collapsed).toBe(false);
  });

  test('clicking outside the header is ignored', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    view.rect = { x: 0, y: 5, w: 40, h: 1 };
    expect(view.onMouse({ kind: 'down', x: 3, y: 9, button: 0 })).toBe(false);
  });
});

describe('ToolCallView state', () => {
  test('applyEnd routes success and error', () => {
    const ok = new ToolCallView({ callId: 'a', name: 'read', input: {} });
    ok.applyEnd({ text: 'fine' }, false, 4);
    expect(ok.getStatus()).toBe('success');
    expect(ok.isErrorResult()).toBe(false);

    const bad = new ToolCallView({ callId: 'b', name: 'read', input: {} });
    bad.applyEnd({ text: 'nope' }, true, 4);
    expect(bad.getStatus()).toBe('error');
    expect(bad.isErrorResult()).toBe(true);
  });

  test('setInput updates the preview', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: { path: 'a.ts' } });
    view.setInput({ path: 'b.ts' });
    view.expand();
    const lines = view.buildLines(80).map((l) => l.text);
    expect(lines.some((l) => l.includes('b.ts'))).toBe(true);
  });

  test('invalidate marks the view dirty until rendered', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    render(view);
    expect(view.needsRender()).toBe(false);
    view.toggle();
    expect(view.needsRender()).toBe(true);
    render(view);
    expect(view.needsRender()).toBe(false);
  });

  test('invisible views render nothing', () => {
    const view = new ToolCallView({ callId: 'c1', name: 'read', input: {} });
    view.visible = false;
    const buf = new FakeBuf();
    view.rect = { x: 0, y: 0, w: 40, h: 1 };
    view.render({ buf, theme, focused: false, now: 0 });
    expect(buf.rowText(0)).toBe('');
  });
});
