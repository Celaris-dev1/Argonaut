import { describe, expect, test } from 'bun:test';
import { PermissionDialog } from '../src/tui/dialogs/permission';
import type { PermissionRequest, PermissionReply } from '../src/permissions/engine';

const THEME = {
  name: 'test',
  mode: 'dark' as const,
  colors: { bg: '#000000', fg: '#cccccc', muted: '#666666', accent: '#00ff00', perm: '#00aaff', border: '#444444' },
};

class FakeBuffer {
  cells = new Map<string, { ch: string }>();
  fill(x: number, y: number, w: number, h: number, ch: string) {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.cells.set(`${i},${j}`, { ch });
  }
  text(x: number, y: number, s: string) {
    for (let i = 0; i < s.length; i++) this.cells.set(`${x + i},${y}`, { ch: s[i]! });
  }
  set(x: number, y: number, ch: string) {
    this.cells.set(`${x},${y}`, { ch });
  }
  screen(): string {
    const rows: string[] = [];
    for (let j = 0; j < 16; j++) {
      let line = '';
      for (let i = 0; i < 60; i++) line += this.cells.get(`${i},${j}`)?.ch ?? ' ';
      rows.push(line);
    }
    return rows.join('\n');
  }
}

function makeReq(over: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'req-1',
    action: 'edit',
    pattern: './src/**',
    detail: { file: 'src/a.ts', diff: '-old\n+new' },
    sessionId: 's1',
    ...over,
  };
}

function key(k: string, char?: string): any {
  return { key: k, char, mods: [] };
}

function screen(d: PermissionDialog): string {
  const buf = new FakeBuffer();
  d.render({ buf, theme: THEME, focused: true, now: 0 });
  return buf.screen();
}

describe('PermissionDialog', () => {
  test('renders action, pattern and options', () => {
    const d = new PermissionDialog(makeReq(), () => {});
    const s = screen(d);
    expect(s).toContain('Permission required');
    expect(s).toContain('Edit file');
    expect(s).toContain('./src/**');
    expect(s).toContain('Allow once');
    expect(s).toContain('Always allow (save rule)');
    expect(s).toContain('Reject (with feedback)');
  });

  test('shows detail lines when toggled with d', () => {
    const d = new PermissionDialog(makeReq(), () => {});
    expect(screen(d)).not.toContain('diff: -old');
    d.onKey(key('char', 'd'));
    const s = screen(d);
    expect(s).toContain('diff: -old');
    expect(s).toContain('diff: +new');
  });

  test('enter on default selection replies once', async () => {
    const replies: PermissionReply[] = [];
    const d = new PermissionDialog(makeReq(), (r) => replies.push(r));
    d.onKey(key('enter'));
    expect(replies).toEqual(['once']);
    expect(await d.result).toBe('once');
    expect(d.visible).toBe(false);
  });

  test('arrow keys move selection; always replies', async () => {
    const replies: PermissionReply[] = [];
    const d = new PermissionDialog(makeReq(), (r) => replies.push(r));
    d.onKey(key('down'));
    expect(d.selection).toBe('always');
    d.onKey(key('enter'));
    expect(replies).toEqual(['always']);
    expect(await d.result).toBe('always');
  });

  test('y / a / n shortcuts', () => {
    const replies: PermissionReply[] = [];
    const d = new PermissionDialog(makeReq(), (r) => replies.push(r));
    d.onKey(key('char', 'a'));
    expect(replies).toEqual(['always']);
  });

  test('reject with feedback collects text and passes it to callback', async () => {
    let got = null as { r: PermissionReply; fb?: string } | null;
    const d = new PermissionDialog(makeReq(), (r, fb) => {
      got = { r, fb };
    });
    d.onKey(key('char', 'n'));
    for (const c of 'needs tests') d.onKey(key('char', c));
    expect(d.feedbackText).toBe('needs tests');
    d.onKey(key('enter'));
    expect(got).toEqual({ r: 'reject', fb: 'needs tests' });
    expect(await d.result).toBe('reject');
  });

  test('esc rejects without feedback', async () => {
    let got = null as { r: PermissionReply; fb?: string } | null;
    const d = new PermissionDialog(makeReq(), (r, fb) => {
      got = { r, fb };
    });
    d.onKey(key('esc'));
    expect(got).toEqual({ r: 'reject', fb: undefined });
    expect(await d.result).toBe('reject');
  });

  test('dismiss() without reply rejects', async () => {
    const replies: PermissionReply[] = [];
    const d = new PermissionDialog(makeReq(), (r) => replies.push(r));
    d.dismiss();
    expect(replies).toEqual(['reject']);
    expect(await d.result).toBe('reject');
  });

  test('double reply is ignored', () => {
    const replies: PermissionReply[] = [];
    const d = new PermissionDialog(makeReq(), (r) => replies.push(r));
    d.onKey(key('char', 'y'));
    d.onKey(key('char', 'a'));
    expect(replies).toEqual(['once']);
  });

  test('shell request shows command detail', () => {
    const d = new PermissionDialog(
      makeReq({ action: 'shell', pattern: 'shell(git push *)', detail: { command: 'git push origin main' } }),
      () => {},
    );
    d.onKey(key('char', 'd'));
    const s = screen(d);
    expect(s).toContain('Run shell command');
    expect(s).toContain('command: git push origin main');
  });
});
