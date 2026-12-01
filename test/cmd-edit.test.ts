import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DiffViewerDialog,
  collectDiff,
  editCommands,
  isGitRepo,
  registerEditCommands,
  summarizeDiff,
  type EditCommand,
  type EditCtx,
  type ViewerLine,
} from '../src/tui/commands/edit.ts';

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

let dir: string;

function git(args: string[]): void {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
}

function initRepo(): void {
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
}

function commitAll(msg: string): void {
  git(['add', '-A']);
  git(['commit', '-q', '-m', msg]);
}

interface Harness {
  ctx: EditCtx;
  out: string[];
  dialogs: unknown[];
  closed: number;
  submitted: string[];
}

function harness(overrides: Partial<EditCtx> = {}): Harness {
  const out: string[] = [];
  const dialogs: unknown[] = [];
  const submitted: string[] = [];
  const state = { closed: 0 };
  const ctx: EditCtx = {
    app: {
      openDialog: (d) => dialogs.push(d),
      closeDialog: () => {
        state.closed++;
      },
    },
    client: {},
    print: (t) => out.push(t),
    cwd: dir,
    submit: (t) => {
      submitted.push(t);
    },
    ...overrides,
  };
  return {
    ctx,
    out,
    dialogs,
    get closed() {
      return state.closed;
    },
    submitted,
  };
}

function cmd(name: string): EditCommand {
  const found = editCommands().find((c) => c.name === name);
  if (!found) throw new Error(`missing command ${name}`);
  return found;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-cmd-edit-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

describe('registration', () => {
  test('exposes exactly the five owned commands', () => {
    expect(editCommands().map((c) => c.name)).toEqual(['undo', 'redo', 'rewind', 'diff', 'review']);
  });

  test('every command has a description', () => {
    for (const c of editCommands()) expect(c.description.length).toBeGreaterThan(0);
  });

  test('registers onto a registry', () => {
    const seen: string[] = [];
    registerEditCommands({ register: (c) => seen.push(c.name) });
    expect(seen).toEqual(['undo', 'redo', 'rewind', 'diff', 'review']);
  });
});

/* ------------------------------------------------------------------ */
/* /undo and /redo                                                     */
/* ------------------------------------------------------------------ */

describe('/undo', () => {
  test('prints the reverted files', async () => {
    const h = harness({ client: { undo: async () => ['src/a.ts'] } });
    await cmd('undo').run('', h.ctx);
    expect(h.out.join('\n')).toContain('Undid the last change.');
    expect(h.out.join('\n')).toContain('src/a.ts');
  });

  test('reports an empty stack', async () => {
    const h = harness({ client: { undo: async () => null } });
    await cmd('undo').run('', h.ctx);
    expect(h.out).toEqual(['Nothing to undo.']);
  });

  test('degrades when the client has no undo', async () => {
    const h = harness();
    await cmd('undo').run('', h.ctx);
    expect(h.out.join('\n')).toContain('not available');
  });
});

describe('/redo', () => {
  test('prints the re-applied files', async () => {
    const h = harness({ client: { redo: async () => ['src/b.ts'] } });
    await cmd('redo').run('', h.ctx);
    expect(h.out.join('\n')).toContain('Re-applied the change.');
    expect(h.out.join('\n')).toContain('src/b.ts');
  });

  test('reports an empty redo stack', async () => {
    const h = harness({ client: { redo: async () => null } });
    await cmd('redo').run('', h.ctx);
    expect(h.out).toEqual(['Nothing to redo.']);
  });

  test('handles an empty file list', async () => {
    const h = harness({ client: { redo: async () => [] } });
    await cmd('redo').run('', h.ctx);
    expect(h.out.join('\n')).toContain('no files changed');
  });
});

/* ------------------------------------------------------------------ */
/* /rewind                                                             */
/* ------------------------------------------------------------------ */

describe('/rewind', () => {
  test('requires a target', async () => {
    const h = harness({ client: { rewind: async () => {} } });
    await cmd('rewind').run('', h.ctx);
    expect(h.out.join('\n')).toContain('Usage: /rewind');
  });

  test('defaults the mode to both', async () => {
    const calls: Array<[string, string]> = [];
    const h = harness({
      client: {
        rewind: async (id, mode) => {
          calls.push([id, mode]);
        },
      },
    });
    await cmd('rewind').run('msg_1', h.ctx);
    expect(calls).toEqual([['msg_1', 'both']]);
    expect(h.out.join('\n')).toContain('Rewound to msg_1 (both).');
  });

  test('passes an explicit mode through', async () => {
    const calls: Array<[string, string]> = [];
    const h = harness({
      client: {
        rewind: async (id, mode) => {
          calls.push([id, mode]);
        },
      },
    });
    await cmd('rewind').run('msg_2 code', h.ctx);
    expect(calls).toEqual([['msg_2', 'code']]);
  });

  test('accepts the summarize modes', async () => {
    const calls: string[] = [];
    const h = harness({
      client: {
        rewind: async (_id, mode) => {
          calls.push(mode);
        },
      },
    });
    await cmd('rewind').run('msg_3 summarize-from', h.ctx);
    expect(calls).toEqual(['summarize-from']);
  });

  test('rejects an unknown mode without calling the client', async () => {
    let called = false;
    const h = harness({
      client: {
        rewind: async () => {
          called = true;
        },
      },
    });
    await cmd('rewind').run('msg_4 sideways', h.ctx);
    expect(called).toBe(false);
    expect(h.out.join('\n')).toContain('Unknown rewind mode');
  });
});

/* ------------------------------------------------------------------ */
/* diff collection                                                     */
/* ------------------------------------------------------------------ */

describe('collectDiff', () => {
  test('returns nothing outside a git repo', async () => {
    expect(isGitRepo(dir)).toBe(false);
    expect(await collectDiff(dir)).toEqual([]);
  });

  test('collects modified, staged, untracked and deleted files', async () => {
    initRepo();
    writeFileSync(join(dir, 'keep.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'gone.txt'), 'bye\n');
    commitAll('init');

    writeFileSync(join(dir, 'keep.txt'), 'one\nTWO\nthree\n');
    writeFileSync(join(dir, 'staged.txt'), 'staged\n');
    git(['add', 'staged.txt']);
    writeFileSync(join(dir, 'fresh.txt'), 'a\nb\n');
    rmSync(join(dir, 'gone.txt'));

    const files = await collectDiff(dir);
    const byPath = new Map(files.map((f) => [f.path, f]));

    expect(byPath.get('keep.txt')?.status).toBe('modified');
    expect(byPath.get('keep.txt')?.patch).toContain('+TWO');
    expect(byPath.get('keep.txt')?.added).toBe(2);
    expect(byPath.get('keep.txt')?.removed).toBe(1);

    expect(byPath.get('staged.txt')?.status).toBe('added');
    expect(byPath.get('staged.txt')?.patch).toContain('+staged');

    expect(byPath.get('fresh.txt')?.status).toBe('untracked');
    expect(byPath.get('fresh.txt')?.patch).toContain('+a');
    expect(byPath.get('fresh.txt')?.patch).toContain('+b');

    expect(byPath.get('gone.txt')?.status).toBe('deleted');
  });

  test('sorts by path', async () => {
    initRepo();
    writeFileSync(join(dir, 'z.txt'), 'z\n');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const files = await collectDiff(dir);
    expect(files.map((f) => f.path)).toEqual(['a.txt', 'z.txt']);
  });

  test('honours a path filter', async () => {
    initRepo();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'a\n');
    writeFileSync(join(dir, 'b.md'), 'b\n');
    const files = await collectDiff(dir, { filter: 'src/' });
    expect(files.map((f) => f.path)).toEqual(['src/a.ts']);
  });

  test('marks oversized untracked files instead of reading them', async () => {
    initRepo();
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(500));
    const files = await collectDiff(dir, { maxFileBytes: 10 });
    expect(files[0]?.patch).toContain('large file');
  });

  test('summarizeDiff renders one glyph line per file', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const files = await collectDiff(dir);
    expect(summarizeDiff(files)).toEqual(['? a.txt (+1 -0)']);
  });
});

/* ------------------------------------------------------------------ */
/* /diff                                                               */
/* ------------------------------------------------------------------ */

describe('/diff', () => {
  test('reports a clean tree', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    commitAll('init');
    const h = harness();
    await cmd('diff').run('', h.ctx);
    expect(h.out).toEqual(['No uncommitted changes.']);
    expect(h.dialogs).toHaveLength(0);
  });

  test('reports a non-repo', async () => {
    const h = harness();
    await cmd('diff').run('', h.ctx);
    expect(h.out.join('\n')).toContain('Not a git repository');
  });

  test('opens the viewer over the changes', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    commitAll('init');
    writeFileSync(join(dir, 'a.txt'), 'a\nb\n');
    const h = harness();
    await cmd('diff').run('', h.ctx);
    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]).toBeInstanceOf(DiffViewerDialog);
  });

  test('prints the summary when no dialog host exists', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const h = harness({ app: {} });
    await cmd('diff').run('', h.ctx);
    expect(h.out.join('\n')).toContain('? a.txt');
  });

  test('reports an empty filter result', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const h = harness();
    await cmd('diff').run('nope/', h.ctx);
    expect(h.out.join('\n')).toContain('No changes under "nope/"');
  });
});

/* ------------------------------------------------------------------ */
/* DiffViewerDialog                                                    */
/* ------------------------------------------------------------------ */

function fakeBuf() {
  const rows = new Map<string, string>();
  return {
    rows,
    text(x: number, y: number, s: string) {
      rows.set(`${x},${y}`, s);
    },
  };
}

const theme = { colors: { fg: 'ansi7', diffAdd: 'ansi2', diffDel: 'ansi1', accent: 'ansi6', muted: 'ansi8' } };

describe('DiffViewerDialog', () => {
  const files = [
    {
      path: 'a.txt',
      status: 'modified' as const,
      patch: 'diff --git a/a.txt b/a.txt\n@@ -1 +1,2 @@\n-a\n+b\n+c',
      added: 2,
      removed: 1,
    },
  ];

  test('renders a title, file header and diff lines', () => {
    const d = new DiffViewerDialog(files);
    d.rect = { x: 0, y: 0, w: 40, h: 10 };
    const buf = fakeBuf();
    d.render({ buf, theme, focused: true, now: 0 });
    const screen = [...buf.rows.values()].join('\n');
    expect(screen).toContain('Diff — 1 file(s), +2 -1');
    expect(screen).toContain('a.txt');
    expect(screen).toContain('+b');
    expect(screen).toContain('-a');
  });

  test('scrolls and clamps at the bottom', () => {
    const d = new DiffViewerDialog(files);
    d.rect = { x: 0, y: 0, w: 40, h: 4 };
    expect(d.onKey({ key: 'j' })).toBe(true);
    expect(d.scrollTop()).toBe(1);
    d.onKey({ key: 'G' });
    expect(d.scrollTop()).toBe(d.lineCount() - 3);
    d.onKey({ key: 'g' });
    expect(d.scrollTop()).toBe(0);
  });

  test('q dismisses and resolves the result', async () => {
    let closed = 0;
    const d = new DiffViewerDialog(files, () => closed++);
    expect(d.onKey({ key: 'q' })).toBe(true);
    await d.result;
    expect(closed).toBe(1);
    expect(d.visible).toBe(false);
    // idempotent
    d.dismiss();
    expect(closed).toBe(1);
  });

  test('ignores unrelated keys', () => {
    const d = new DiffViewerDialog(files);
    expect(d.onKey({ key: 'x' })).toBe(false);
  });

  test('clips long lines to the width', () => {
    const long = [{ ...files[0]!, patch: `+${'y'.repeat(200)}` }];
    const d = new DiffViewerDialog(long);
    d.rect = { x: 0, y: 0, w: 10, h: 6 };
    const buf = fakeBuf();
    d.render({ buf, theme, focused: false, now: 0 });
    for (const row of buf.rows.values()) expect(Array.from(row).length).toBe(10);
  });
});

/* ------------------------------------------------------------------ */
/* /review                                                             */
/* ------------------------------------------------------------------ */

describe('/review', () => {
  test('submits a review prompt containing the diff', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    commitAll('init');
    writeFileSync(join(dir, 'a.txt'), 'a\nbug\n');
    const h = harness();
    await cmd('review').run('', h.ctx);
    expect(h.submitted).toHaveLength(1);
    expect(h.submitted[0]).toContain('Review the following uncommitted changes');
    expect(h.submitted[0]).toContain('+bug');
    expect(h.out.join('\n')).toContain('Reviewing 1 changed file(s)');
  });

  test('reports a clean tree', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    commitAll('init');
    const h = harness();
    await cmd('review').run('', h.ctx);
    expect(h.out.join('\n')).toContain('No uncommitted changes to review.');
    expect(h.submitted).toHaveLength(0);
  });

  test('reports a non-repo', async () => {
    const h = harness();
    await cmd('review').run('', h.ctx);
    expect(h.out.join('\n')).toContain('Not a git repository');
  });

  test('truncates a huge diff', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    commitAll('init');
    writeFileSync(join(dir, 'a.txt'), `${'line\n'.repeat(6000)}`);
    const h = harness();
    await cmd('review').run('', h.ctx);
    expect(h.submitted[0]).toContain('@@ diff truncated @@');
    expect(h.submitted[0]!.length).toBeLessThan(25_000);
  });

  test('prints instead of submitting without a submitter', async () => {
    initRepo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const h = harness({ submit: undefined });
    await cmd('review').run('', h.ctx);
    expect(h.out.join('\n')).toContain('no submitter attached');
  });
});
