import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileMode } from './file-mode.ts';
import { ArgoError, Codes } from '../src/core/errors';
import { editTool } from '../src/tools/edit';
import type { ToolCtx } from '../src/tools/interface';

/** Minimal in-memory stand-in for the SessionStore read-set. */
function makeSessions() {
  const reads = new Map<string, string>();
  const key = (sessionId: string, path: string) => `${sessionId}\u0000${path}`;
  return {
    reads,
    async markRead(sessionId: string, path: string, hash: string) {
      reads.set(key(sessionId, path), hash);
    },
    async readHash(sessionId: string, path: string) {
      return reads.get(key(sessionId, path)) ?? null;
    },
  };
}

type Sessions = ReturnType<typeof makeSessions>;

function makeCtx(cwd: string, sessions: Sessions, signal?: AbortSignal): ToolCtx {
  return {
    sessionId: 'ses_test',
    cwd,
    signal: signal ?? new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] },
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: sessions as unknown as ToolCtx['sessions'],
  };
}

/** Simulate the read tool: record the current content hash for `path`. */
async function markReadFromDisk(sessions: Sessions, cwd: string, rel: string) {
  const abs = join(cwd, rel);
  const bytes = new Uint8Array(await readFile(abs));
  const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  await sessions.markRead('ses_test', abs, hash);
  return abs;
}

async function expectArgoError(p: Promise<unknown>, code: string): Promise<ArgoError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe(code);
    return err as ArgoError;
  }
  throw new Error(`expected ArgoError with code ${code}, but nothing was thrown`);
}

let dir: string;
let sessions: Sessions;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-edit-'));
  sessions = makeSessions();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('edit tool — metadata', () => {
  test('exposes a well-formed schema', () => {
    expect(editTool.name).toBe('edit');
    expect(editTool.isReadOnly).toBe(false);
    expect(editTool.schema.type).toBe('object');
    expect(editTool.schema.required).toEqual(['path', 'old', 'new']);
    const props = editTool.schema.properties as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(['new', 'old', 'path', 'replace_all']);
  });
});

describe('edit tool — happy path', () => {
  test('replaces a unique snippet and writes the file', async () => {
    await writeFile(join(dir, 'a.ts'), 'const x = 1;\nconst y = 2;\n');
    await markReadFromDisk(sessions, dir, 'a.ts');

    const out = await editTool.execute(
      { path: 'a.ts', old: 'const y = 2;', new: 'const y = 42;' },
      makeCtx(dir, sessions),
    );

    expect(await readFile(join(dir, 'a.ts'), 'utf8')).toBe('const x = 1;\nconst y = 42;\n');
    expect(out.text).toContain('edited');
    expect(out.text).toContain('1 replacement');
    expect(out.text).toContain('line 2');
  });

  test('accepts an absolute path', async () => {
    const abs = join(dir, 'abs.txt');
    await writeFile(abs, 'hello world\n');
    await markReadFromDisk(sessions, dir, 'abs.txt');

    await editTool.execute({ path: abs, old: 'world', new: 'there' }, makeCtx(dir, sessions));
    expect(await readFile(abs, 'utf8')).toBe('hello there\n');
  });

  test('replaces multi-line blocks', async () => {
    const original = 'function f() {\n  return 1;\n}\n';
    await writeFile(join(dir, 'f.ts'), original);
    await markReadFromDisk(sessions, dir, 'f.ts');

    await editTool.execute(
      { path: 'f.ts', old: 'function f() {\n  return 1;\n}', new: 'function f() {\n  return 2;\n}' },
      makeCtx(dir, sessions),
    );
    expect(await readFile(join(dir, 'f.ts'), 'utf8')).toBe('function f() {\n  return 2;\n}\n');
  });

  test('refreshes the read hash so a second edit in the same turn works', async () => {
    await writeFile(join(dir, 'b.ts'), 'a\nb\nc\n');
    await markReadFromDisk(sessions, dir, 'b.ts');
    const ctx = makeCtx(dir, sessions);

    await editTool.execute({ path: 'b.ts', old: 'a', new: 'A' }, ctx);
    await editTool.execute({ path: 'b.ts', old: 'c', new: 'C' }, ctx);

    expect(await readFile(join(dir, 'b.ts'), 'utf8')).toBe('A\nb\nC\n');
  });

  test('preserves file mode', async () => {
    const abs = join(dir, 'run.sh');
    await writeFile(abs, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    await markReadFromDisk(sessions, dir, 'run.sh');

    await editTool.execute({ path: 'run.sh', old: 'hi', new: 'bye' }, makeCtx(dir, sessions));
    const info = await stat(abs);
    expect(info.mode & 0o777).toBe(fileMode(0o755));
  });

  test('tolerates CRLF files when the model sends LF', async () => {
    await writeFile(join(dir, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n');
    await markReadFromDisk(sessions, dir, 'crlf.txt');

    await editTool.execute({ path: 'crlf.txt', old: 'one\ntwo', new: 'ONE\nTWO' }, makeCtx(dir, sessions));
    expect(await readFile(join(dir, 'crlf.txt'), 'utf8')).toBe('ONE\r\nTWO\r\nthree\r\n');
  });

  test('preserves a leading UTF-8 BOM', async () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello world\n')]);
    await writeFile(join(dir, 'bom.txt'), bom);
    await markReadFromDisk(sessions, dir, 'bom.txt');

    await editTool.execute({ path: 'bom.txt', old: 'world', new: 'there' }, makeCtx(dir, sessions));

    const after = await readFile(join(dir, 'bom.txt'));
    expect(after[0]).toBe(0xef);
    expect(after[1]).toBe(0xbb);
    expect(after[2]).toBe(0xbf);
    expect(after.subarray(3).toString('utf8')).toBe('hello there\n');
  });

  test('keeps the read hash consistent with the BOM bytes it wrote', async () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one two\n')]);
    await writeFile(join(dir, 'bom2.txt'), bom);
    await markReadFromDisk(sessions, dir, 'bom2.txt');
    const ctx = makeCtx(dir, sessions);

    await editTool.execute({ path: 'bom2.txt', old: 'one', new: 'ONE' }, ctx);
    // A follow-up edit must not be reported as stale.
    await editTool.execute({ path: 'bom2.txt', old: 'two', new: 'TWO' }, ctx);

    const after = await readFile(join(dir, 'bom2.txt'));
    expect(after[0]).toBe(0xef);
    expect(after.subarray(3).toString('utf8')).toBe('ONE TWO\n');
  });
});

describe('edit tool — matching rules', () => {
  test('fails when the snippet is absent, leaving the file untouched', async () => {
    const original = 'alpha\nbeta\n';
    await writeFile(join(dir, 'c.txt'), original);
    await markReadFromDisk(sessions, dir, 'c.txt');

    const err = await expectArgoError(
      editTool.execute({ path: 'c.txt', old: 'gamma', new: 'delta' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('not found');
    expect(await readFile(join(dir, 'c.txt'), 'utf8')).toBe(original);
  });

  test('fails on an ambiguous match unless replace_all is set', async () => {
    const original = 'x = 1;\nx = 1;\n';
    await writeFile(join(dir, 'd.txt'), original);
    await markReadFromDisk(sessions, dir, 'd.txt');

    const err = await expectArgoError(
      editTool.execute({ path: 'd.txt', old: 'x = 1;', new: 'x = 2;' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('matches 2 times');
    expect(await readFile(join(dir, 'd.txt'), 'utf8')).toBe(original);
  });

  test('replace_all rewrites every occurrence', async () => {
    await writeFile(join(dir, 'e.txt'), 'foo foo foo\n');
    await markReadFromDisk(sessions, dir, 'e.txt');

    const out = await editTool.execute(
      { path: 'e.txt', old: 'foo', new: 'bar', replace_all: true },
      makeCtx(dir, sessions),
    );
    expect(await readFile(join(dir, 'e.txt'), 'utf8')).toBe('bar bar bar\n');
    expect(out.text).toContain('3 replacements');
  });

  test('replace_all with a single occurrence still works', async () => {
    await writeFile(join(dir, 'e2.txt'), 'only one\n');
    await markReadFromDisk(sessions, dir, 'e2.txt');

    await editTool.execute({ path: 'e2.txt', old: 'one', new: 'two', replace_all: true }, makeCtx(dir, sessions));
    expect(await readFile(join(dir, 'e2.txt'), 'utf8')).toBe('only two\n');
  });

  test('rejects empty old text', async () => {
    await writeFile(join(dir, 'f.txt'), 'abc\n');
    await markReadFromDisk(sessions, dir, 'f.txt');

    await expectArgoError(
      editTool.execute({ path: 'f.txt', old: '', new: 'x' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
  });

  test('rejects identical old and new', async () => {
    await writeFile(join(dir, 'g.txt'), 'abc\n');
    await markReadFromDisk(sessions, dir, 'g.txt');

    await expectArgoError(
      editTool.execute({ path: 'g.txt', old: 'abc', new: 'abc' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
  });

  test('rejects non-string fields', async () => {
    await writeFile(join(dir, 'h.txt'), 'abc\n');
    await markReadFromDisk(sessions, dir, 'h.txt');

    await expectArgoError(
      editTool.execute({ path: 'h.txt', old: 1 as unknown as string, new: 'x' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
  });
});

describe('edit tool — read set & staleness', () => {
  test('refuses to edit a file that was never read', async () => {
    await writeFile(join(dir, 'unread.txt'), 'content\n');

    const err = await expectArgoError(
      editTool.execute({ path: 'unread.txt', old: 'content', new: 'other' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('has not been read');
    expect(await readFile(join(dir, 'unread.txt'), 'utf8')).toBe('content\n');
  });

  test('throws StaleFile when the file changed after the read', async () => {
    await writeFile(join(dir, 'stale.txt'), 'version one\n');
    await markReadFromDisk(sessions, dir, 'stale.txt');
    await writeFile(join(dir, 'stale.txt'), 'version two\n');

    const err = await expectArgoError(
      editTool.execute({ path: 'stale.txt', old: 'version two', new: 'version three' }, makeCtx(dir, sessions)),
      Codes.StaleFile,
    );
    expect(err.message).toContain('changed on disk');
    expect(await readFile(join(dir, 'stale.txt'), 'utf8')).toBe('version two\n');
  });

  test('succeeds again after re-reading a stale file', async () => {
    await writeFile(join(dir, 'reread.txt'), 'one\n');
    await markReadFromDisk(sessions, dir, 'reread.txt');
    await writeFile(join(dir, 'reread.txt'), 'two\n');

    await expectArgoError(
      editTool.execute({ path: 'reread.txt', old: 'two', new: 'three' }, makeCtx(dir, sessions)),
      Codes.StaleFile,
    );

    await markReadFromDisk(sessions, dir, 'reread.txt');
    await editTool.execute({ path: 'reread.txt', old: 'two', new: 'three' }, makeCtx(dir, sessions));
    expect(await readFile(join(dir, 'reread.txt'), 'utf8')).toBe('three\n');
  });

  test('missing file fails with tool.failed', async () => {
    await expectArgoError(
      editTool.execute({ path: 'nope.txt', old: 'a', new: 'b' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
  });

  test('directory target fails with tool.failed', async () => {
    await expectArgoError(
      editTool.execute({ path: '.', old: 'a', new: 'b' }, makeCtx(dir, sessions)),
      Codes.ToolFailed,
    );
  });
});

describe('edit tool — diff output', () => {
  test('renders a word-level diff of the changed line', async () => {
    await writeFile(join(dir, 'diff.ts'), 'const total = price * quantity;\n');
    await markReadFromDisk(sessions, dir, 'diff.ts');

    const out = await editTool.execute(
      { path: 'diff.ts', old: 'const total = price * quantity;', new: 'const total = price + quantity;' },
      makeCtx(dir, sessions),
    );

    const lines = out.text.split('\n');
    const removed = lines.find((l) => l.startsWith('- '));
    const added = lines.find((l) => l.startsWith('+ '));
    expect(removed).toBeDefined();
    expect(added).toBeDefined();
    // Only the changed token is marked, not the whole line.
    expect(removed).toContain('[-*-]');
    expect(removed).toContain('const total = price');
    expect(added).toContain('{+++}');
    expect(added).toContain('const total = price');
  });

  test('shows added lines for a pure insertion', async () => {
    await writeFile(join(dir, 'ins.ts'), 'a\nb\n');
    await markReadFromDisk(sessions, dir, 'ins.ts');

    const out = await editTool.execute({ path: 'ins.ts', old: 'a\nb', new: 'a\nmiddle\nb' }, makeCtx(dir, sessions));
    expect(out.text).toContain('+ middle');
    expect(out.text.split('\n').some((l) => l.startsWith('- '))).toBe(false);
  });

  test('shows removed lines for a pure deletion', async () => {
    await writeFile(join(dir, 'del.ts'), 'a\nmiddle\nb\n');
    await markReadFromDisk(sessions, dir, 'del.ts');

    const out = await editTool.execute({ path: 'del.ts', old: 'a\nmiddle\nb', new: 'a\nb' }, makeCtx(dir, sessions));
    expect(out.text).toContain('- middle');
    expect(out.text.split('\n').some((l) => l.startsWith('+ '))).toBe(false);
  });

  test('caps very large diffs', async () => {
    const before = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
    const after = Array.from({ length: 400 }, (_, i) => `changed ${i}`).join('\n');
    await writeFile(join(dir, 'big.txt'), before + '\n');
    await markReadFromDisk(sessions, dir, 'big.txt');

    const out = await editTool.execute({ path: 'big.txt', old: before, new: after }, makeCtx(dir, sessions));
    expect(out.text).toContain('more diff lines omitted');
    expect(out.text.split('\n').length).toBeLessThan(200);
  });
});

describe('edit tool — cancellation', () => {
  test('honours an already-aborted signal', async () => {
    await writeFile(join(dir, 'abort.txt'), 'abc\n');
    await markReadFromDisk(sessions, dir, 'abort.txt');

    const controller = new AbortController();
    controller.abort();

    await expectArgoError(
      editTool.execute({ path: 'abort.txt', old: 'abc', new: 'xyz' }, makeCtx(dir, sessions, controller.signal)),
      Codes.Abort,
    );
    expect(await readFile(join(dir, 'abort.txt'), 'utf8')).toBe('abc\n');
  });
});
