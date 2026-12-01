// Tests for dlg-rewind. Offline & deterministic: a local CellBuffer stub stands
// in for the (independently owned) term-buffer module, and messages are plain
// literals — no client, no provider, no I/O.

import { describe, expect, test } from 'bun:test';
import { RewindDialog, collectCheckpoints, rewindModes, rewindModeLabel } from '../src/tui/dialogs/rewind.ts';
import type { RewindMode } from '../src/tui/dialogs/rewind.ts';
import type { KeyEvent } from '../src/tui/term/keys.ts';
import type { Message } from '../src/core/types.ts';
import type { Theme } from '../src/tui/theme.ts';

/* ------------------------------------------------------------------ */
/* Stubs                                                              */
/* ------------------------------------------------------------------ */

interface Cell {
  ch: string;
  style: unknown;
}

class StubBuffer {
  cols: number;
  rows: number;
  cells: Cell[][];
  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: undefined })),
    );
  }
  set(x: number, y: number, ch: string, style?: unknown): void {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return;
    this.cells[y]![x] = { ch, style };
  }
  text(x: number, y: number, s: string, style?: unknown): void {
    let cx = x;
    for (const ch of s) {
      this.set(cx, y, ch, style);
      cx += 1;
    }
  }
  fill(x: number, y: number, w: number, h: number, ch: string, style?: unknown): void {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, ch, style);
  }
  clear(): void {
    for (const row of this.cells) for (const c of row) c.ch = ' ';
  }
  line(y: number): string {
    return this.cells[y]!.map((c) => c.ch).join('');
  }
  dump(): string {
    return this.cells.map((_, y) => this.line(y)).join('\n');
  }
}

const theme: Theme = {
  name: 'test',
  mode: 'dark',
  colors: {
    bg: 'ansi0',
    fg: 'ansi7',
    muted: 'ansi8',
    accent: 'ansi6',
    sel: 'ansi4',
    border: 'ansi8',
  },
};

function ctx(buf: StubBuffer, w: number, h: number) {
  return { buf: buf as never, theme, focused: true, now: 0 };
}

function key(k: string, mods: KeyEvent['mods'] = []): KeyEvent {
  return { key: k, mods };
}

let seq = 0;
function msg(role: Message['role'], text: string): Message {
  seq += 1;
  return {
    id: `m${seq}`,
    sessionId: 's1',
    role,
    parts: [{ type: 'text', text }],
    createdAt: seq,
  };
}

function conversation(): Message[] {
  return [
    msg('user', 'first prompt'),
    msg('assistant', 'first answer'),
    msg('user', 'second prompt\nwith a second line'),
    msg('assistant', 'second answer'),
    msg('user', 'third prompt'),
    msg('assistant', 'third answer'),
  ];
}

function open(messages: Message[], opts?: { w?: number; h?: number }) {
  const calls: Array<{ id: string; mode: RewindMode }> = [];
  const dlg = new RewindDialog(messages, (id, mode) => calls.push({ id, mode }), {
    width: opts?.w ?? 60,
  });
  const w = opts?.w ?? 60;
  const h = opts?.h ?? 20;
  dlg.rect = { x: 0, y: 0, w, h };
  const buf = new StubBuffer(w, h);
  return { dlg, calls, buf, w, h };
}

/* ------------------------------------------------------------------ */
/* Checkpoint collection                                              */
/* ------------------------------------------------------------------ */

describe('collectCheckpoints', () => {
  test('keeps only user messages that carry text', () => {
    const cps = collectCheckpoints(conversation());
    expect(cps.map((c) => c.prompt)).toEqual([
      'first prompt',
      'second prompt\nwith a second line',
      'third prompt',
    ]);
  });

  test('skips user messages with no text parts', () => {
    const empty: Message = {
      id: 'x',
      sessionId: 's1',
      role: 'user',
      parts: [{ type: 'image', mime: 'image/png' }],
      createdAt: 99,
    };
    expect(collectCheckpoints([empty])).toHaveLength(0);
  });

  test('labels are single-line and truncated', () => {
    const long = 'x'.repeat(200);
    const cps = collectCheckpoints([msg('user', `${long}\nsecond`)]);
    expect(cps[0]!.label.length).toBeLessThanOrEqual(60);
    expect(cps[0]!.label.endsWith('…')).toBe(true);
    expect(cps[0]!.label.includes('\n')).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Flow                                                               */
/* ------------------------------------------------------------------ */

describe('RewindDialog flow', () => {
  test('starts on the checkpoint step with the newest checkpoint selected', () => {
    const { dlg } = open(conversation());
    expect(dlg.currentStep).toBe('checkpoint');
    expect(dlg.selectedCheckpoint?.prompt).toBe('third prompt');
    expect(dlg.restoredPrompt()).toBe('third prompt');
  });

  test('arrow keys move the checkpoint selection and clamp at the ends', () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('up'));
    expect(dlg.selectedCheckpoint?.prompt).toBe('second prompt\nwith a second line');
    dlg.onKey(key('up'));
    dlg.onKey(key('up'));
    expect(dlg.selectedCheckpoint?.prompt).toBe('first prompt');
    dlg.onKey(key('down'));
    expect(dlg.selectedCheckpoint?.prompt).toBe('second prompt\nwith a second line');
    dlg.onKey(key('end'));
    expect(dlg.selectedCheckpoint?.prompt).toBe('third prompt');
    dlg.onKey(key('home'));
    expect(dlg.selectedCheckpoint?.prompt).toBe('first prompt');
  });

  test('Enter advances to the mode step without emitting a choice', () => {
    const { dlg, calls } = open(conversation());
    dlg.onKey(key('enter'));
    expect(dlg.currentStep).toBe('mode');
    expect(calls).toHaveLength(0);
  });

  test('default mode is code+conversation', () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('enter'));
    expect(dlg.selectedMode).toBe('both');
  });

  test('mode list covers all five contract modes in order', () => {
    expect(rewindModes()).toEqual([
      'both',
      'conversation',
      'code',
      'summarize-from',
      'summarize-to',
    ]);
    expect(rewindModeLabel('summarize-to')).toBe('Summarize up to here');
  });

  test('navigating modes wraps around', () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('enter'));
    dlg.onKey(key('up'));
    expect(dlg.selectedMode).toBe('summarize-to');
    dlg.onKey(key('down'));
    expect(dlg.selectedMode).toBe('both');
  });

  test('confirming emits messageId + mode and resolves the result promise', async () => {
    const { dlg, calls } = open(conversation());
    dlg.onKey(key('up')); // second prompt
    dlg.onKey(key('enter'));
    dlg.onKey(key('down')); // conversation only
    dlg.onKey(key('enter'));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.mode).toBe('conversation');
    expect(calls[0]!.id).toBe(dlg.choice()!.messageId);
    expect(dlg.visible).toBe(false);

    const result = await dlg.result;
    expect(result).toEqual({ messageId: calls[0]!.id, mode: 'conversation' });
  });

  test('numeric shortcut picks a mode and confirms immediately', () => {
    const { dlg, calls } = open(conversation());
    dlg.onKey(key('enter'));
    dlg.onKey(key('3'));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mode).toBe('code');
  });

  test('left / backspace returns to the checkpoint step', () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('enter'));
    dlg.onKey(key('left'));
    expect(dlg.currentStep).toBe('checkpoint');
    dlg.onKey(key('enter'));
    dlg.onKey(key('backspace'));
    expect(dlg.currentStep).toBe('checkpoint');
  });

  test('Esc dismisses without a choice and resolves null', async () => {
    const { dlg, calls } = open(conversation());
    dlg.onKey(key('esc'));
    expect(calls).toHaveLength(0);
    expect(dlg.visible).toBe(false);
    expect(await dlg.result).toBeNull();
  });

  test('Ctrl+C also dismisses', async () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('c', ['ctrl']));
    expect(await dlg.result).toBeNull();
  });

  test('dismiss() is idempotent', async () => {
    const { dlg } = open(conversation());
    dlg.dismiss();
    dlg.dismiss();
    expect(await dlg.result).toBeNull();
  });

  test('keys after confirmation are ignored', () => {
    const { dlg, calls } = open(conversation());
    dlg.onKey(key('enter'));
    dlg.onKey(key('enter'));
    dlg.onKey(key('enter'));
    expect(calls).toHaveLength(1);
  });

  test('empty conversation: Enter dismisses, choice() is null', async () => {
    const { dlg, calls } = open([]);
    expect(dlg.checkpointCount).toBe(0);
    expect(dlg.restoredPrompt()).toBe('');
    dlg.onKey(key('enter'));
    expect(calls).toHaveLength(0);
    expect(await dlg.result).toBeNull();
  });

  test('restoredPrompt follows the selection', () => {
    const { dlg } = open(conversation());
    dlg.onKey(key('home'));
    expect(dlg.restoredPrompt()).toBe('first prompt');
    dlg.onKey(key('down'));
    expect(dlg.restoredPrompt()).toBe('second prompt\nwith a second line');
  });
});

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */

describe('RewindDialog render', () => {
  test('checkpoint step renders a titled box with the selected row marked', () => {
    const { dlg, buf, w, h } = open(conversation());
    dlg.render(ctx(buf, w, h));
    const screen = buf.dump();
    expect(screen).toContain('Rewind');
    expect(screen).toContain('checkpoint');
    expect(screen).toContain('third prompt');
    expect(screen).toContain('▸ 3. third prompt');
    expect(screen).toContain('Esc cancel');
    // box corners drawn
    expect(buf.line(0).startsWith('┌')).toBe(true);
    expect(buf.line(h - 1).startsWith('└')).toBe(true);
  });

  test('mode step lists every mode with hints', () => {
    const { dlg, buf, w, h } = open(conversation());
    dlg.onKey(key('enter'));
    dlg.render(ctx(buf, w, h));
    const screen = buf.dump();
    expect(screen).toContain('restore mode');
    expect(screen).toContain('Code + conversation');
    expect(screen).toContain('Summarize from here');
    expect(screen).toContain('Summarize up to here');
    expect(screen).toContain('▸ 1. Code + conversation');
  });

  test('empty conversation renders a hint instead of a list', () => {
    const { dlg, buf, w, h } = open([]);
    dlg.render(ctx(buf, w, h));
    expect(buf.dump()).toContain('No checkpoints yet');
  });

  test('long lists scroll to keep the selection visible', () => {
    const many: Message[] = [];
    for (let i = 0; i < 40; i++) many.push(msg('user', `prompt ${i}`));
    const { dlg, buf, w, h } = open(many, { h: 12 });
    dlg.onKey(key('home'));
    dlg.render(ctx(buf, w, h));
    expect(buf.dump()).toContain('prompt 0');
    dlg.onKey(key('end'));
    dlg.render(ctx(buf, w, h));
    const screen = buf.dump();
    expect(screen).toContain('prompt 39');
    expect(screen).not.toContain('prompt 0 ');
  });

  test('renders without a rect height (auto height) without throwing', () => {
    const { dlg, buf, w } = open(conversation());
    dlg.rect = { x: 0, y: 0, w, h: 0 };
    expect(() => dlg.render(ctx(buf, w, 20))).not.toThrow();
  });
});
