/**
 * cmd-edit — slash commands that operate on the session's edit history and
 * working-tree changes.
 *
 *   /undo    revert the last applied change (code + conversation anchor)
 *   /redo    re-apply the change that /undo reverted
 *   /rewind  jump the conversation/code back to a message
 *   /diff    open the diff viewer over the session's uncommitted changes
 *   /review  hand the uncommitted diff to the model for a code review
 *
 * The module is deliberately dependency-free at runtime (only `node:child_process`
 * for git) and speaks to the rest of the TUI through *structural* interfaces, so
 * it can be unit-tested in isolation before `client.ts` / `app.ts` exist. Every
 * capability it needs is optional: a missing one degrades to a printed message
 * instead of a crash.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/* ------------------------------------------------------------------ */
/* Structural contracts (compatible with SlashCommand / SlashCtx)      */
/* ------------------------------------------------------------------ */

export type RewindMode = 'both' | 'conversation' | 'code' | 'summarize-from' | 'summarize-to';

const REWIND_MODES: readonly RewindMode[] = [
  'both',
  'conversation',
  'code',
  'summarize-from',
  'summarize-to',
];

export interface EditClientLike {
  undo?(): Promise<string[] | null>;
  redo?(): Promise<string[] | null>;
  rewind?(messageId: string, mode: RewindMode): Promise<void>;
}

export interface EditAppLike {
  openDialog?(dialog: unknown): void;
  closeDialog?(): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
  refreshConversation?: (() => Promise<void>) | null;
}

export interface EditCtx {
  app: EditAppLike;
  client: EditClientLike;
  print(text: string): void;
  /** Working directory the diff is taken in. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Optional prompt submitter (the run loop); used by /review. */
  submit?(text: string): Promise<void> | void;
}

export interface EditCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: EditCtx): Promise<void> | void;
}

export interface EditRegistryLike {
  register(c: EditCommand): void;
}

/* ------------------------------------------------------------------ */
/* Diff collection                                                     */
/* ------------------------------------------------------------------ */

export type DiffStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface DiffFile {
  path: string;
  status: DiffStatus;
  patch: string;
  added: number;
  removed: number;
}

export interface CollectDiffOptions {
  /** Only include paths starting with this prefix. */
  filter?: string;
  /** Hard cap on bytes read per untracked file. */
  maxFileBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_LINES = 400;

interface GitResult {
  ok: boolean;
  out: string;
}

function git(cwd: string, args: string[]): GitResult {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: res.status === 0, out: res.stdout ?? '' };
}

/** True when `cwd` is inside a git work tree. */
export function isGitRepo(cwd: string): boolean {
  return git(cwd, ['rev-parse', '--is-inside-work-tree']).out.trim() === 'true';
}

function hasHead(cwd: string): boolean {
  return git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
}

function countLines(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** Split a `git diff` stream into per-file chunks keyed by their b/ path. */
function splitPatch(patch: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (current !== null) out.set(current, buf.join('\n'));
    buf = [];
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      current = m ? m[2]! : null;
      buf.push(line);
      continue;
    }
    if (current !== null) buf.push(line);
  }
  flush();
  return out;
}

function statusFromPorcelain(code: string): DiffStatus {
  if (code === '??') return 'untracked';
  if (code.includes('R')) return 'renamed';
  if (code.includes('A')) return 'added';
  if (code.includes('D')) return 'deleted';
  return 'modified';
}

function syntheticPatch(relPath: string, cwd: string, maxBytes: number): string {
  const abs = join(cwd, relPath);
  let body: string;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return '';
    if (st.size > maxBytes) return `diff --git a/${relPath} b/${relPath}\nBinary or large file (${st.size} bytes)\n`;
    body = readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
  if (body.includes('\u0000')) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file\n`;
  }
  const lines = body.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, MAX_UNTRACKED_LINES);
  const head = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${shown.length} @@`,
  ];
  const tail = lines.length > shown.length ? [`@@ truncated (${lines.length - shown.length} more lines) @@`] : [];
  return [...head, ...shown.map((l) => `+${l}`), ...tail].join('\n');
}

/**
 * Collect the uncommitted changes in `cwd` (staged, unstaged and untracked),
 * sorted by path so the viewer is stable across runs.
 */
export async function collectDiff(cwd: string, opts: CollectDiffOptions = {}): Promise<DiffFile[]> {
  const root = resolve(cwd);
  if (!isGitRepo(root)) return [];

  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries: Array<{ path: string; status: DiffStatus }> = [];
  for (const raw of status.out.split('\u0000')) {
    if (raw.length < 4) continue;
    const code = raw.slice(0, 2);
    const path = raw.slice(3);
    if (opts.filter && !path.startsWith(opts.filter)) continue;
    entries.push({ path, status: statusFromPorcelain(code) });
  }
  if (entries.length === 0) return [];

  const tracked = entries.filter((e) => e.status !== 'untracked');
  const patches = new Map<string, string>();
  if (tracked.length > 0) {
    const args = hasHead(root)
      ? ['diff', 'HEAD', '--no-color', '--no-ext-diff', '--']
      : ['diff', '--no-color', '--no-ext-diff', '--'];
    const staged = hasHead(root) ? '' : git(root, ['diff', '--cached', '--no-color', '--no-ext-diff', '--']).out;
    const merged = `${staged}\n${git(root, args).out}`;
    for (const [path, patch] of splitPatch(merged)) patches.set(path, patch);
  }

  const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const files: DiffFile[] = [];
  for (const entry of entries) {
    const patch =
      entry.status === 'untracked'
        ? syntheticPatch(entry.path, root, maxBytes)
        : (patches.get(entry.path) ?? '');
    const { added, removed } = countLines(patch);
    files.push({ path: entry.path, status: entry.status, patch, added, removed });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/** One-line-per-file summary, e.g. `M src/a.ts (+3 -1)`. */
export function summarizeDiff(files: DiffFile[]): string[] {
  const glyph: Record<DiffStatus, string> = {
    modified: 'M',
    added: 'A',
    deleted: 'D',
    renamed: 'R',
    untracked: '?',
  };
  return files.map((f) => `${glyph[f.status]} ${f.path} (+${f.added} -${f.removed})`);
}

/* ------------------------------------------------------------------ */
/* Diff viewer dialog                                                  */
/* ------------------------------------------------------------------ */

export interface ViewerLine {
  text: string;
  kind: 'header' | 'add' | 'del' | 'ctx' | 'meta';
}

export interface ViewerBuffer {
  text(x: number, y: number, s: string, style?: Record<string, unknown>): void;
}

export interface ViewerRenderCtx {
  buf: ViewerBuffer;
  theme: { colors: Record<string, string> };
  focused: boolean;
  now: number;
}

export interface ViewerKey {
  key: string;
  mods?: string[];
}

function clip(s: string, width: number): string {
  const chars = Array.from(s);
  if (chars.length <= width) return s;
  if (width <= 1) return chars.slice(0, width).join('');
  return `${chars.slice(0, width - 1).join('')}…`;
}

/**
 * Scrollable, read-only diff viewer. Structurally a `Dialog`/`Component`: it
 * exposes `rect`, `visible`, `render`, `onKey`, `invalidate`, `dismiss` and a
 * `result` promise, but extends nothing so it stays import-free.
 */
export class DiffViewerDialog {
  rect = { x: 0, y: 0, w: 80, h: 24 };
  visible = true;
  readonly result: Promise<void>;
  private resolveResult!: () => void;
  private lines: ViewerLine[] = [];
  private offset = 0;
  private closed = false;
  private onClose?: () => void;

  constructor(files: DiffFile[], onClose?: () => void) {
    this.onClose = onClose;
    this.result = new Promise<void>((res) => {
      this.resolveResult = res;
    });
    this.build(files);
  }

  private build(files: DiffFile[]): void {
    const lines: ViewerLine[] = [];
    const totalAdd = files.reduce((n, f) => n + f.added, 0);
    const totalDel = files.reduce((n, f) => n + f.removed, 0);
    lines.push({
      text: `Diff — ${files.length} file(s), +${totalAdd} -${totalDel}`,
      kind: 'header',
    });
    for (const file of files) {
      lines.push({ text: `${file.path}  (+${file.added} -${file.removed})`, kind: 'header' });
      for (const raw of file.patch.split('\n')) {
        if (raw.startsWith('diff --git') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) {
          lines.push({ text: raw, kind: 'meta' });
        } else if (raw.startsWith('@@')) {
          lines.push({ text: raw, kind: 'meta' });
        } else if (raw.startsWith('+')) {
          lines.push({ text: raw, kind: 'add' });
        } else if (raw.startsWith('-')) {
          lines.push({ text: raw, kind: 'del' });
        } else {
          lines.push({ text: raw, kind: 'ctx' });
        }
      }
    }
    lines.push({ text: 'q close · j/k scroll · g/G top/bottom', kind: 'meta' });
    this.lines = lines;
  }

  /** Number of body lines (excludes the title row). */
  lineCount(): number {
    return this.lines.length;
  }

  scrollTop(): number {
    return this.offset;
  }

  invalidate(): void {
    /* stateless render */
  }

  dismiss(): void {
    if (this.closed) return;
    this.closed = true;
    this.visible = false;
    this.onClose?.();
    this.resolveResult();
  }

  onKey(e: ViewerKey): boolean {
    const page = Math.max(1, this.rect.h - 2);
    switch (e.key) {
      case 'q':
      case 'esc':
        this.dismiss();
        return true;
      case 'j':
      case 'down':
        this.offset = Math.min(this.maxOffset(), this.offset + 1);
        return true;
      case 'k':
      case 'up':
        this.offset = Math.max(0, this.offset - 1);
        return true;
      case 'pagedown':
      case ' ':
        this.offset = Math.min(this.maxOffset(), this.offset + page);
        return true;
      case 'pageup':
        this.offset = Math.max(0, this.offset - page);
        return true;
      case 'g':
        this.offset = 0;
        return true;
      case 'G':
        this.offset = this.maxOffset();
        return true;
      default:
        return false;
    }
  }

  private maxOffset(): number {
    return Math.max(0, this.lines.length - Math.max(1, this.rect.h - 1));
  }

  render(ctx: ViewerRenderCtx): void {
    const { x, y, w, h } = this.rect;
    const colors = ctx.theme.colors;
    const styleFor = (kind: ViewerLine['kind']): Record<string, unknown> => {
      switch (kind) {
        case 'add':
          return { fg: colors.diffAdd ?? 'ansi2' };
        case 'del':
          return { fg: colors.diffDel ?? 'ansi1' };
        case 'header':
          return { fg: colors.accent ?? 'ansi6', bold: true };
        case 'meta':
          return { fg: colors.muted ?? 'ansi8', dim: true };
        default:
          return { fg: colors.fg ?? 'ansi7' };
      }
    };
    for (let row = 0; row < h; row++) {
      const line = this.lines[this.offset + row];
      const text = line ? clip(line.text, w) : '';
      ctx.buf.text(x, y + row, text.padEnd(w, ' '), line ? styleFor(line.kind) : { fg: colors.fg });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

function requireClient<K extends keyof EditClientLike>(
  ctx: EditCtx,
  method: K,
  label: string,
): EditClientLike[K] | null {
  const fn = ctx.client[method];
  if (typeof fn !== 'function') {
    ctx.print(`${label} is not available in this session.`);
    return null;
  }
  return fn;
}

function printFiles(ctx: EditCtx, files: string[]): void {
  if (files.length === 0) {
    ctx.print('  (no files changed)');
    return;
  }
  for (const f of files) ctx.print(`  ${f}`);
}

const undoCommand: EditCommand = {
  name: 'undo',
  description: 'Revert the last applied change (code and conversation anchor)',
  async run(_args, ctx) {
    const undo = requireClient(ctx, 'undo', '/undo');
    if (!undo) return;
    const files = await undo.call(ctx.client);
    if (files === null) {
      ctx.print('Nothing to undo.');
      return;
    }
    await ctx.app.refreshConversation?.();
    ctx.print('Undid the last change.');
    printFiles(ctx, files);
  },
};

const redoCommand: EditCommand = {
  name: 'redo',
  description: 'Re-apply the change that /undo reverted',
  async run(_args, ctx) {
    const redo = requireClient(ctx, 'redo', '/redo');
    if (!redo) return;
    const files = await redo.call(ctx.client);
    if (files === null) {
      ctx.print('Nothing to redo.');
      return;
    }
    await ctx.app.refreshConversation?.();
    ctx.print('Re-applied the change.');
    printFiles(ctx, files);
  },
};

const rewindCommand: EditCommand = {
  name: 'rewind',
  description: 'Rewind the conversation and/or code to a message',
  args: '<message-id|index> [both|conversation|code]',
  async run(args, ctx) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const target = parts[0];
    if (!target) {
      ctx.print('Usage: /rewind <message-id|index> [both|conversation|code]');
      return;
    }
    const modeArg = (parts[1] ?? 'both') as RewindMode;
    if (!REWIND_MODES.includes(modeArg)) {
      ctx.print(`Unknown rewind mode "${parts[1]}". Use one of: ${REWIND_MODES.join(', ')}.`);
      return;
    }
    const rewind = requireClient(ctx, 'rewind', '/rewind');
    if (!rewind) return;
    await rewind.call(ctx.client, target, modeArg);
    await ctx.app.refreshConversation?.();
    ctx.print(`Rewound to ${target} (${modeArg}).`);
  },
};

const diffCommand: EditCommand = {
  name: 'diff',
  description: 'Open the diff viewer over the session changes',
  args: '[path-prefix]',
  async run(args, ctx) {
    const cwd = ctx.cwd ?? process.cwd();
    if (!isGitRepo(cwd)) {
      ctx.print('Not a git repository — no diff to show.');
      return;
    }
    const filter = args.trim() || undefined;
    const files = await collectDiff(cwd, { filter });
    if (files.length === 0) {
      ctx.print(filter ? `No changes under "${filter}".` : 'No uncommitted changes.');
      return;
    }
    if (typeof ctx.app.openDialog !== 'function') {
      ctx.print(summarizeDiff(files).join('\n'));
      return;
    }
    ctx.app.openDialog(new DiffViewerDialog(files, () => ctx.app.closeDialog?.()));
  },
};

const MAX_REVIEW_DIFF_CHARS = 20_000;

const reviewCommand: EditCommand = {
  name: 'review',
  description: 'Ask the model to review the uncommitted changes',
  args: '[path-prefix]',
  async run(args, ctx) {
    const cwd = ctx.cwd ?? process.cwd();
    if (!isGitRepo(cwd)) {
      ctx.print('Not a git repository — nothing to review.');
      return;
    }
    const filter = args.trim() || undefined;
    const files = await collectDiff(cwd, { filter });
    if (files.length === 0) {
      ctx.print(filter ? `No changes under "${filter}".` : 'No uncommitted changes to review.');
      return;
    }
    const summary = summarizeDiff(files);
    ctx.print(`Reviewing ${files.length} changed file(s):`);
    ctx.print(summary.join('\n'));

    let patch = files.map((f) => f.patch).join('\n');
    if (patch.length > MAX_REVIEW_DIFF_CHARS) {
      patch = `${patch.slice(0, MAX_REVIEW_DIFF_CHARS)}\n@@ diff truncated @@`;
    }
    const prompt = [
      'Review the following uncommitted changes. Report real defects first',
      '(correctness, edge cases, missing tests), then style. Reference file:line.',
      '',
      patch,
    ].join('\n');

    if (typeof ctx.submit !== 'function') {
      ctx.print('Review prompt prepared (no submitter attached).');
      return;
    }
    await ctx.submit(prompt);
  },
};

/** All commands owned by this module, in menu order. */
export function editCommands(): EditCommand[] {
  return [undoCommand, redoCommand, rewindCommand, diffCommand, reviewCommand];
}

/** Register this module's commands on a slash registry. */
export function registerEditCommands(registry: EditRegistryLike): void {
  for (const command of editCommands()) registry.register(command);
}
