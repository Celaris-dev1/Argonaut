import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileMode } from './file-mode.ts';

import { multieditTool } from '../src/tools/multiedit.ts';
import { ArgoError, Codes } from '../src/core/errors.ts';
import { ToolRegistry } from '../src/tools/interface.ts';

/* -------------------------------------------------------------------------- */
/* harness                                                                    */
/* -------------------------------------------------------------------------- */

interface FakeCtx {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  sessions: {
    readHash(sessionId: string, p: string): Promise<string | null>;
    markRead(sessionId: string, p: string, hash: string): Promise<void>;
  };
}

function sha(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

function makeCtx(cwd: string, opts: { aborted?: boolean } = {}): FakeCtx {
  const reads = new Map<string, string>();
  const controller = new AbortController();
  if (opts.aborted) controller.abort();
  return {
    sessionId: 'ses_test',
    cwd,
    signal: controller.signal,
    sessions: {
      async readHash(sessionId, p) {
        return reads.get(`${sessionId}:${p}`) ?? null;
      },
      async markRead(sessionId, p, hash) {
        reads.set(`${sessionId}:${p}`, hash);
      },
    },
  };
}

/** Simulate the `read` tool having recorded the file's current hash. */
async function markRead(ctx: FakeCtx, absPath: string): Promise<void> {
  const data = await readFile(absPath);
  await ctx.sessions.markRead(ctx.sessionId, absPath, sha(data));
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'argo-multiedit-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(name: string, content: string): Promise<string> {
  const abs = path.join(dir, name);
  await writeFile(abs, content, 'utf8');
  return abs;
}

async function expectArgoError(fn: () => Promise<unknown>, code: string): Promise<ArgoError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    const argo = err as ArgoError;
    expect(argo.code).toBe(code);
    return argo;
  }
  throw new Error(`expected ArgoError(${code}) but nothing was thrown`);
}

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('multiedit tool shape', () => {
  test('exposes the contract name, schema and flags', () => {
    expect(multieditTool.name).toBe('multiedit');
    expect(multieditTool.isReadOnly).toBe(false);
    expect(multieditTool.concurrencySafe).toBe(false);
    expect(typeof multieditTool.description).toBe('string');
    expect(multieditTool.description.length).toBeGreaterThan(0);

    const schema = multieditTool.schema as any;
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['path', 'edits']);
    expect(schema.properties.path.type).toBe('string');
    expect(schema.properties.edits.type).toBe('array');
    expect(schema.properties.edits.items.required).toEqual(['old', 'new']);
    expect(schema.properties.edits.items.properties.replace_all.type).toBe('boolean');
  });
});

describe('multiedit registry integration', () => {
  test('registers with the shared ToolRegistry and emits a valid schema', () => {
    const registry = new ToolRegistry();
    registry.add(multieditTool);
    expect(registry.get('multiedit')).toBe(multieditTool);

    const schemas = registry.schemas();
    expect(schemas).toHaveLength(1);
    expect(schemas[0]!.name).toBe('multiedit');
    expect((schemas[0]!.parameters as any).type).toBe('object');
    expect((schemas[0]!.parameters as any).required).toEqual(['path', 'edits']);
  });

  test('is filtered out by a disallowed list', () => {
    const registry = new ToolRegistry();
    registry.add(multieditTool);
    expect(registry.schemas(undefined, ['multiedit'])).toHaveLength(0);
  });
});

describe('multiedit applies edits', () => {
  test('applies a single edit and reports the line', async () => {
    const abs = await write('a.ts', 'const a = 1;\nconst b = 2;\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    const out = await multieditTool.execute(
      { path: 'a.ts', edits: [{ old: 'const b = 2;', new: 'const b = 3;' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('const a = 1;\nconst b = 3;\n');
    expect(out.text).toContain('Applied 1 edit to a.ts');
    expect(out.text).toContain('1 replacement');
    expect(out.text).toContain('line 2');
  });

  test('applies edits in order, each seeing the previous result', async () => {
    const abs = await write('b.ts', 'let x = 1;\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      {
        path: 'b.ts',
        edits: [
          { old: 'let x = 1;', new: 'let x = 2;' },
          { old: 'let x = 2;', new: 'let x = 3;' },
        ],
      },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('let x = 3;\n');
  });

  test('supports replace_all and counts every replacement', async () => {
    const abs = await write('c.ts', 'foo();\nfoo();\nfoo();\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    const out = await multieditTool.execute(
      { path: 'c.ts', edits: [{ old: 'foo()', new: 'bar()', replace_all: true }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('bar();\nbar();\nbar();\n');
    expect(out.text).toContain('3 replacements');
  });

  test('supports deletion with an empty replacement', async () => {
    const abs = await write('d.ts', 'keep\nremove me\nkeep\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      { path: 'd.ts', edits: [{ old: 'remove me\n', new: '' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('keep\nkeep\n');
  });

  test('handles multi-line old/new blocks', async () => {
    const abs = await write('multi.ts', 'function f() {\n  return 1;\n}\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      {
        path: 'multi.ts',
        edits: [{ old: 'function f() {\n  return 1;\n}', new: 'function f() {\n  return 42;\n}' }],
      },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('function f() {\n  return 42;\n}\n');
  });

  test('preserves a file with no trailing newline', async () => {
    const abs = await write('nonl.ts', 'no newline');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      { path: 'nonl.ts', edits: [{ old: 'no newline', new: 'still none' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('still none');
  });

  test('handles unicode content', async () => {
    const abs = await write('uni.ts', 'const s = "héllo 🌍";\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      { path: 'uni.ts', edits: [{ old: 'héllo 🌍', new: 'goodbye 🌙' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('const s = "goodbye 🌙";\n');
  });

  test('accepts an absolute path', async () => {
    const abs = await write('e.ts', 'old\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute({ path: abs, edits: [{ old: 'old', new: 'new' }] }, ctx as any);

    expect(await readFile(abs, 'utf8')).toBe('new\n');
  });

  test('records the new hash so a follow-up multiedit needs no re-read', async () => {
    const abs = await write('f.ts', 'one\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute({ path: 'f.ts', edits: [{ old: 'one', new: 'two' }] }, ctx as any);
    await multieditTool.execute({ path: 'f.ts', edits: [{ old: 'two', new: 'three' }] }, ctx as any);

    expect(await readFile(abs, 'utf8')).toBe('three\n');
  });

  test('tolerates a sha256:-prefixed hash from the read tool', async () => {
    const abs = await write('g.ts', 'alpha\n');
    const ctx = makeCtx(dir);
    await ctx.sessions.markRead(ctx.sessionId, abs, `sha256:${sha(await readFile(abs))}`);

    await multieditTool.execute({ path: 'g.ts', edits: [{ old: 'alpha', new: 'beta' }] }, ctx as any);

    expect(await readFile(abs, 'utf8')).toBe('beta\n');
  });

  test('tolerates CRLF files when the model sends LF', async () => {
    const abs = await write('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      { path: 'crlf.txt', edits: [{ old: 'one\ntwo', new: 'ONE\nTWO' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('ONE\r\nTWO\r\nthree\r\n');
  });

  test('tolerates LF files when the model sends CRLF', async () => {
    const abs = await write('lf.txt', 'one\ntwo\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute(
      { path: 'lf.txt', edits: [{ old: 'one\r\ntwo', new: 'ONE\r\nTWO' }] },
      ctx as any,
    );

    expect(await readFile(abs, 'utf8')).toBe('ONE\nTWO\n');
  });

  test('expands a leading ~ like the read tool', async () => {
    const { homedir } = await import('node:os');
    const name = `.argo-multiedit-tilde-${process.pid}-${Date.now()}.ts`;
    const abs = path.join(homedir(), name);
    await writeFile(abs, 'tilde\n', 'utf8');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    try {
      await multieditTool.execute(
        { path: `~/${name}`, edits: [{ old: 'tilde', new: 'expanded' }] },
        ctx as any,
      );
      expect(await readFile(abs, 'utf8')).toBe('expanded\n');
    } finally {
      await rm(abs, { force: true });
    }
  });

  test('finds the read hash recorded under a relative key', async () => {
    const abs = await write('h.ts', 'rel\n');
    const ctx = makeCtx(dir);
    await ctx.sessions.markRead(ctx.sessionId, 'h.ts', sha(await readFile(abs)));

    await multieditTool.execute({ path: 'h.ts', edits: [{ old: 'rel', new: 'abs' }] }, ctx as any);

    expect(await readFile(abs, 'utf8')).toBe('abs\n');
  });
});

describe('multiedit atomicity', () => {
  test('leaves the file untouched when a later edit fails', async () => {
    const original = 'first\nsecond\nthird\n';
    const abs = await write('atomic.ts', original);
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await expectArgoError(
      () =>
        multieditTool.execute(
          {
            path: 'atomic.ts',
            edits: [
              { old: 'first', new: 'FIRST' },
              { old: 'second', new: 'SECOND' },
              { old: 'missing-text', new: 'nope' },
            ],
          },
          ctx as any,
        ),
      Codes.ToolFailed,
    );

    expect(await readFile(abs, 'utf8')).toBe(original);
  });

  test('leaves the file untouched when a non-unique match fails', async () => {
    const original = 'dup\ndup\n';
    const abs = await write('dup.ts', original);
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    const err = await expectArgoError(
      () =>
        multieditTool.execute(
          {
            path: 'dup.ts',
            edits: [
              { old: 'dup', new: 'x' },
              { old: 'dup', new: 'y' },
            ],
          },
          ctx as any,
        ),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('not unique');
    expect(await readFile(abs, 'utf8')).toBe(original);
  });

  test('does not leave temporary files behind on success', async () => {
    const abs = await write('clean.ts', 'a\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute({ path: 'clean.ts', edits: [{ old: 'a', new: 'b' }] }, ctx as any);

    const entries = await readdir(dir);
    expect(entries).toEqual(['clean.ts']);
  });

  test('does not leave temporary files behind on failure', async () => {
    const abs = await write('clean2.ts', 'a\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await expectArgoError(
      () =>
        multieditTool.execute(
          {
            path: 'clean2.ts',
            edits: [
              { old: 'a', new: 'b' },
              { old: 'zzz', new: 'c' },
            ],
          },
          ctx as any,
        ),
      Codes.ToolFailed,
    );

    const entries = await readdir(dir);
    expect(entries).toEqual(['clean2.ts']);
  });

  test('preserves the original file mode', async () => {
    const abs = await write('mode.sh', 'echo hi\n');
    const { chmod, stat } = await import('node:fs/promises');
    await chmod(abs, 0o755);
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);

    await multieditTool.execute({ path: 'mode.sh', edits: [{ old: 'hi', new: 'bye' }] }, ctx as any);

    const st = await stat(abs);
    expect(st.mode & 0o777).toBe(fileMode(0o755));
  });
});

describe('multiedit read-first and stale rules', () => {
  test('refuses to edit a file that was never read', async () => {
    const abs = await write('unread.ts', 'x\n');
    const ctx = makeCtx(dir);

    const err = await expectArgoError(
      () => multieditTool.execute({ path: 'unread.ts', edits: [{ old: 'x', new: 'y' }] }, ctx as any),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('has not been read');
    expect(await readFile(abs, 'utf8')).toBe('x\n');
  });

  test('throws StaleFile when the file changed after it was read', async () => {
    const abs = await write('stale.ts', 'before\n');
    const ctx = makeCtx(dir);
    await markRead(ctx, abs);
    await writeFile(abs, 'changed externally\n', 'utf8');

    await expectArgoError(
      () => multieditTool.execute({ path: 'stale.ts', edits: [{ old: 'before', new: 'after' }] }, ctx as any),
      Codes.StaleFile,
    );
    expect(await readFile(abs, 'utf8')).toBe('changed externally\n');
  });

  test('reports a missing file', async () => {
    const ctx = makeCtx(dir);
    await ctx.sessions.markRead(ctx.sessionId, path.join(dir, 'ghost.ts'), sha('whatever'));

    const err = await expectArgoError(
      () => multieditTool.execute({ path: 'ghost.ts', edits: [{ old: 'a', new: 'b' }] }, ctx as any),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('not found');
  });
});

describe('multiedit input validation', () => {
  test('rejects non-object input', async () => {
    const ctx = makeCtx(dir);
    await expectArgoError(() => multieditTool.execute(null as any, ctx as any), Codes.ToolFailed);
  });

  test('rejects a missing path', async () => {
    const ctx = makeCtx(dir);
    await expectArgoError(
      () => multieditTool.execute({ edits: [{ old: 'a', new: 'b' }] } as any, ctx as any),
      Codes.ToolFailed,
    );
  });

  test('rejects an empty edits array', async () => {
    const ctx = makeCtx(dir);
    const err = await expectArgoError(
      () => multieditTool.execute({ path: 'x.ts', edits: [] }, ctx as any),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('at least one edit');
  });

  test('rejects an empty old string', async () => {
    const ctx = makeCtx(dir);
    const err = await expectArgoError(
      () => multieditTool.execute({ path: 'x.ts', edits: [{ old: '', new: 'b' }] }, ctx as any),
      Codes.ToolFailed,
    );
    expect(err.message).toContain('old must not be empty');
  });

  test('rejects a non-string new value', async () => {
    const ctx = makeCtx(dir);
    await expectArgoError(
      () => multieditTool.execute({ path: 'x.ts', edits: [{ old: 'a', new: 1 }] } as any, ctx as any),
      Codes.ToolFailed,
    );
  });

  test('rejects a non-boolean replace_all', async () => {
    const ctx = makeCtx(dir);
    await expectArgoError(
      () =>
        multieditTool.execute(
          { path: 'x.ts', edits: [{ old: 'a', new: 'b', replace_all: 'yes' }] } as any,
          ctx as any,
        ),
      Codes.ToolFailed,
    );
  });
});

describe('multiedit cancellation', () => {
  test('honours an already-aborted signal', async () => {
    const abs = await write('abort.ts', 'x\n');
    const ctx = makeCtx(dir, { aborted: true });
    await markRead(ctx, abs);

    await expectArgoError(
      () => multieditTool.execute({ path: 'abort.ts', edits: [{ old: 'x', new: 'y' }] }, ctx as any),
      Codes.Abort,
    );
    expect(await readFile(abs, 'utf8')).toBe('x\n');
  });
});
