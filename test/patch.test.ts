/**
 * Tests for the `patch` tool.
 *
 * Fully offline and deterministic: every test builds a throwaway directory,
 * drives the tool with a hand-rolled `ToolCtx` stub (only `cwd`, `signal` and
 * `emitProgress` are read) and asserts on the resulting files.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';
import { applyHunks, parsePatch, patchTool } from '../src/tools/patch';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-patch-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface CtxOptions {
  signal?: AbortSignal;
  progress?: string[];
}

function ctx(opts: CtxOptions = {}): ToolCtx {
  return {
    sessionId: 'ses_test',
    cwd: dir,
    signal: opts.signal ?? new AbortController().signal,
    emitProgress: opts.progress ? (t: string) => opts.progress!.push(t) : undefined,
  } as unknown as ToolCtx;
}

function write(rel: string, content: string): void {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function read(rel: string): string {
  return readFileSync(join(dir, rel), 'utf8');
}

function exists(rel: string): boolean {
  return existsSync(join(dir, rel));
}

async function rejection(p: Promise<unknown>): Promise<ArgoError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    return err as ArgoError;
  }
  throw new Error('expected the patch tool to reject');
}

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

describe('parsePatch', () => {
  test('parses an add op', () => {
    const { ops } = parsePatch(`${BEGIN}\n*** Add File: a.txt\n+hello\n+world\n${END}`);
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe('add');
    expect(ops[0].path).toBe('a.txt');
    expect(ops[0].content).toBe('hello\nworld\n');
  });

  test('parses a delete op', () => {
    const { ops } = parsePatch(`${BEGIN}\n*** Delete File: gone.txt\n${END}`);
    expect(ops).toEqual([{ kind: 'delete', path: 'gone.txt' }]);
  });

  test('parses an update op with context, removals and additions', () => {
    const patch = [
      BEGIN,
      '*** Update File: src/a.ts',
      '@@ function add @@',
      ' const a = 1;',
      '-return a * b;',
      '+return a + b;',
      ' ',
      END,
    ].join('\n');
    const { ops } = parsePatch(patch);
    expect(ops).toHaveLength(1);
    const op = ops[0];
    expect(op.kind).toBe('update');
    expect(op.hunks).toHaveLength(1);
    expect(op.hunks![0].label).toBe('function add');
    expect(op.hunks![0].before).toEqual(['const a = 1;', 'return a * b;']);
    expect(op.hunks![0].after).toEqual(['const a = 1;', 'return a + b;']);
  });

  test('parses multiple hunks in one update', () => {
    const patch = [
      BEGIN,
      '*** Update File: a.txt',
      '@@',
      '-one',
      '+ONE',
      '@@',
      '-two',
      '+TWO',
      END,
    ].join('\n');
    const { ops } = parsePatch(patch);
    expect(ops[0].hunks).toHaveLength(2);
    expect(ops[0].hunks![0].before).toEqual(['one']);
    expect(ops[0].hunks![1].before).toEqual(['two']);
  });

  test('parses several ops in one document', () => {
    const patch = [
      BEGIN,
      '*** Add File: new.txt',
      '+n',
      '*** Update File: old.txt',
      '@@',
      '-o',
      '+O',
      '*** Delete File: dead.txt',
      END,
    ].join('\n');
    const { ops } = parsePatch(patch);
    expect(ops.map((o) => o.kind)).toEqual(['add', 'update', 'delete']);
    expect(ops.map((o) => o.path)).toEqual(['new.txt', 'old.txt', 'dead.txt']);
  });

  test('tolerates leading and trailing blank lines around the envelope', () => {
    const { ops } = parsePatch(`\n\n${BEGIN}\n*** Delete File: x\n${END}\n\n`);
    expect(ops).toHaveLength(1);
  });

  test('normalises CRLF line endings', () => {
    const { ops } = parsePatch(`${BEGIN}\r\n*** Add File: a.txt\r\n+x\r\n${END}\r\n`);
    expect(ops[0].content).toBe('x\n');
  });

  test('keeps blank lines inside an Add block', () => {
    const { ops } = parsePatch(`${BEGIN}\n*** Add File: a.txt\n+one\n+\n+three\n${END}`);
    expect(ops[0].content).toBe('one\n\nthree\n');
  });

  test('rejects a missing Begin marker', () => {
    expect(() => parsePatch('*** Add File: a\n+x\n*** End Patch')).toThrow(ArgoError);
  });

  test('rejects a missing End marker', () => {
    expect(() => parsePatch(`${BEGIN}\n*** Add File: a\n+x`)).toThrow(ArgoError);
  });

  test('rejects an empty patch', () => {
    expect(() => parsePatch('   ')).toThrow(ArgoError);
  });

  test('rejects a document with no operations', () => {
    expect(() => parsePatch(`${BEGIN}\n${END}`)).toThrow(/no file operations/);
  });

  test('rejects an Add line without a leading plus', () => {
    expect(() => parsePatch(`${BEGIN}\n*** Add File: a\nnope\n${END}`)).toThrow(/must start with "\+"/);
  });

  test('rejects hunk body lines before any @@ header', () => {
    expect(() => parsePatch(`${BEGIN}\n*** Update File: a\n-x\n+y\n${END}`)).toThrow(/before any "@@"/);
  });

  test('rejects an unknown marker line', () => {
    expect(() => parsePatch(`${BEGIN}\n*** Rename File: a\n${END}`)).toThrow(/unexpected line/);
  });

  test('error messages carry the patch line number', () => {
    try {
      parsePatch(`${BEGIN}\n*** Add File: a\nnope\n${END}`);
      throw new Error('unreachable');
    } catch (err) {
      expect((err as ArgoError).message).toContain('line 3');
    }
  });
});

describe('applyHunks', () => {
  test('replaces a unique line', () => {
    const out = applyHunks('a', 'one\ntwo\nthree\n', [{ before: ['two'], after: ['TWO'] }]);
    expect(out).toBe('one\nTWO\nthree\n');
  });

  test('applies multiple hunks in order', () => {
    const out = applyHunks('a', 'a\nb\nc\nd\n', [
      { before: ['a'], after: ['A'] },
      { before: ['d'], after: ['D'] },
    ]);
    expect(out).toBe('A\nb\nc\nD\n');
  });

  test('appends when a hunk has no context', () => {
    const out = applyHunks('a', 'one\n', [{ before: [], after: ['two'] }]);
    expect(out).toBe('one\ntwo\n');
  });

  test('preserves a missing trailing newline', () => {
    const out = applyHunks('a', 'one\ntwo', [{ before: ['two'], after: ['TWO'] }]);
    expect(out).toBe('one\nTWO');
  });

  test('matches the first occurrence when context repeats', () => {
    const out = applyHunks('a', 'x\nx\n', [{ before: ['x'], after: ['y'] }]);
    expect(out).toBe('y\nx\n');
  });

  test('throws a per-file, per-hunk error when context is absent', () => {
    try {
      applyHunks('src/a.ts', 'one\n', [{ before: ['missing'], after: ['x'] }]);
      throw new Error('unreachable');
    } catch (err) {
      const e = err as ArgoError;
      expect(e.code).toBe(Codes.ToolFailed);
      expect(e.message).toContain('src/a.ts');
      expect(e.message).toContain('hunk 1');
    }
  });

  test('reports the failing hunk index', () => {
    try {
      applyHunks('a', 'one\n', [
        { before: ['one'], after: ['ONE'] },
        { before: ['nope'], after: ['x'] },
      ]);
      throw new Error('unreachable');
    } catch (err) {
      expect((err as ArgoError).message).toContain('hunk 2');
    }
  });
});

describe('patch tool execution', () => {
  test('adds a new file, creating parent directories', async () => {
    const out = await patchTool.execute(
      { patch: `${BEGIN}\n*** Add File: deep/dir/new.txt\n+hello\n${END}` },
      ctx(),
    );
    expect(read('deep/dir/new.txt')).toBe('hello\n');
    expect(out.text).toContain('A deep/dir/new.txt');
  });

  test('adds an empty file', async () => {
    await patchTool.execute({ patch: `${BEGIN}\n*** Add File: empty.txt\n${END}` }, ctx());
    expect(exists('empty.txt')).toBe(true);
    expect(read('empty.txt')).toBe('');
  });

  test('updates an existing file', async () => {
    write('a.txt', 'one\ntwo\nthree\n');
    await patchTool.execute(
      { patch: `${BEGIN}\n*** Update File: a.txt\n@@\n two\n-three\n+THREE\n${END}` },
      ctx(),
    );
    expect(read('a.txt')).toBe('one\ntwo\nTHREE\n');
  });

  test('deletes a file', async () => {
    write('gone.txt', 'bye\n');
    const out = await patchTool.execute({ patch: `${BEGIN}\n*** Delete File: gone.txt\n${END}` }, ctx());
    expect(exists('gone.txt')).toBe(false);
    expect(out.text).toContain('D gone.txt');
  });

  test('applies add, update and delete in one atomic call', async () => {
    write('keep.txt', 'old\n');
    write('drop.txt', 'x\n');
    const patch = [
      BEGIN,
      '*** Add File: fresh.txt',
      '+new',
      '*** Update File: keep.txt',
      '@@',
      '-old',
      '+new',
      '*** Delete File: drop.txt',
      END,
    ].join('\n');

    const out = await patchTool.execute({ patch }, ctx());
    expect(read('fresh.txt')).toBe('new\n');
    expect(read('keep.txt')).toBe('new\n');
    expect(exists('drop.txt')).toBe(false);
    expect(out.text.split('\n')).toHaveLength(3);
  });

  test('resolves paths relative to ctx.cwd', async () => {
    const nested = join(dir, 'sub');
    mkdirSync(nested, { recursive: true });
    await patchTool.execute(
      { patch: `${BEGIN}\n*** Add File: here.txt\n+x\n${END}` },
      { ...ctx(), cwd: nested } as unknown as ToolCtx,
    );
    expect(exists('sub/here.txt')).toBe(true);
  });

  test('supports absolute paths', async () => {
    const abs = join(dir, 'abs.txt');
    await patchTool.execute({ patch: `${BEGIN}\n*** Add File: ${abs}\n+x\n${END}` }, ctx());
    expect(read('abs.txt')).toBe('x\n');
  });

  test('an empty Update block is a no-op touch', async () => {
    write('a.txt', 'same\n');
    await patchTool.execute({ patch: `${BEGIN}\n*** Update File: a.txt\n${END}` }, ctx());
    expect(read('a.txt')).toBe('same\n');
  });

  test('emits progress text', async () => {
    const progress: string[] = [];
    await patchTool.execute(
      { patch: `${BEGIN}\n*** Add File: p.txt\n+x\n${END}` },
      ctx({ progress }),
    );
    expect(progress).toHaveLength(1);
    expect(progress[0]).toContain('A p.txt');
  });
});

describe('patch tool failures', () => {
  test('Add File on an existing file fails and leaves it untouched', async () => {
    write('a.txt', 'original\n');
    const err = await rejection(
      patchTool.execute({ patch: `${BEGIN}\n*** Add File: a.txt\n+new\n${END}` }, ctx()),
    );
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('a.txt');
    expect(err.message).toContain('already exists');
    expect(read('a.txt')).toBe('original\n');
  });

  test('Delete File on a missing file fails', async () => {
    const err = await rejection(
      patchTool.execute({ patch: `${BEGIN}\n*** Delete File: nope.txt\n${END}` }, ctx()),
    );
    expect(err.message).toContain('does not exist');
  });

  test('Update File on a missing file fails', async () => {
    const err = await rejection(
      patchTool.execute({ patch: `${BEGIN}\n*** Update File: nope.txt\n@@\n-a\n+b\n${END}` }, ctx()),
    );
    expect(err.message).toContain('does not exist');
  });

  test('a non-matching hunk fails without touching any file', async () => {
    write('a.txt', 'one\n');
    write('b.txt', 'two\n');
    const patch = [
      BEGIN,
      '*** Update File: a.txt',
      '@@',
      '-one',
      '+ONE',
      '*** Update File: b.txt',
      '@@',
      '-missing',
      '+X',
      END,
    ].join('\n');

    const err = await rejection(patchTool.execute({ patch }, ctx()));
    expect(err.message).toContain('b.txt');
    expect(err.message).toContain('did not match');
    // The first file must not have been written: planning happens up front.
    expect(read('a.txt')).toBe('one\n');
    expect(read('b.txt')).toBe('two\n');
  });

  test('a file listed twice in one patch is rejected', async () => {
    write('a.txt', 'x\n');
    const patch = [
      BEGIN,
      '*** Update File: a.txt',
      '@@',
      '-x',
      '+y',
      '*** Update File: a.txt',
      '@@',
      '-y',
      '+z',
      END,
    ].join('\n');
    const err = await rejection(patchTool.execute({ patch }, ctx()));
    expect(err.message).toContain('more than once');
  });

  test('rejects non-string input', async () => {
    const err = await rejection(patchTool.execute({ patch: 42 } as unknown as { patch: string }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('must be a string');
  });

  test('an already-aborted signal reports abort', async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await rejection(
      patchTool.execute({ patch: `${BEGIN}\n*** Add File: a\n+x\n${END}` }, ctx({ signal: ac.signal })),
    );
    expect(err.code).toBe(Codes.Abort);
    expect(exists('a')).toBe(false);
  });

  test('leaves no temp files behind on success', async () => {
    write('a.txt', 'one\n');
    await patchTool.execute(
      { patch: `${BEGIN}\n*** Update File: a.txt\n@@\n-one\n+two\n${END}` },
      ctx(),
    );
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    const leftovers = readdirSync(dir).filter((f) => f.includes('.argo-patch-'));
    expect(leftovers).toEqual([]);
  });
});

describe('patch tool metadata', () => {
  test('declares the contract name and a write schema', () => {
    expect(patchTool.name).toBe('patch');
    expect(patchTool.isReadOnly).toBe(false);
    expect(patchTool.schema.type).toBe('object');
    expect(patchTool.schema.required).toEqual(['patch']);
    expect(patchTool.description.length).toBeGreaterThan(0);
  });
});
