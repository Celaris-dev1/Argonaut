import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The write tool only has one runtime dependency (`../core/errors`); stub it so
// this test is self-contained even when sibling modules are still in flight.
mock.module('../src/core/errors', () => {
  class ArgoError extends Error {
    constructor(
      public code: string,
      message: string,
      public cause?: unknown,
    ) {
      super(message);
      this.name = 'ArgoError';
    }
  }
  return {
    ArgoError,
    Codes: {
      ConfigInvalid: 'config.invalid',
      ProviderHttp: 'provider.http',
      ProviderStreamCut: 'provider.stream_cut',
      ProviderAuth: 'provider.auth',
      PermissionDenied: 'permission.denied',
      BudgetExceeded: 'budget.exceeded',
      TurnLimit: 'turn_limit.exceeded',
      ToolFailed: 'tool.failed',
      StaleFile: 'tool.stale_file',
      Abort: 'abort',
    },
  };
});

const { writeTool } = await import('../src/tools/write');

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface FakeSessions {
  readHash(sessionId: string, path: string): Promise<string | null>;
  markRead(sessionId: string, path: string, hash: string): Promise<void>;
  store: Map<string, string>;
}

function makeSessions(): FakeSessions {
  const store = new Map<string, string>();
  return {
    store,
    async readHash(_sessionId: string, path: string) {
      return store.get(path) ?? null;
    },
    async markRead(_sessionId: string, path: string, hash: string) {
      store.set(path, hash);
    },
  };
}

function makeCtx(cwd: string, sessions: FakeSessions, signal?: AbortSignal) {
  return {
    sessionId: 'ses_test',
    cwd,
    signal: signal ?? new AbortController().signal,
    sessions,
  } as any;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-write-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('write tool metadata', () => {
  test('exposes the contract schema', () => {
    expect(writeTool.name).toBe('write');
    expect(writeTool.isReadOnly).toBe(false);
    expect(writeTool.schema.type).toBe('object');
    expect(writeTool.schema.required).toEqual(['path', 'content']);
    expect(Object.keys(writeTool.schema.properties)).toEqual(['path', 'content']);
  });
});

describe('write tool creation', () => {
  test('creates a file and its parent directories', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    const out = await writeTool.execute(
      { path: 'deep/nested/dir/file.txt', content: 'hello\nworld\n' },
      ctx,
    );

    const abs = join(dir, 'deep/nested/dir/file.txt');
    expect(await readFile(abs, 'utf8')).toBe('hello\nworld\n');
    expect(out.text).toContain('Created deep/nested/dir/file.txt');
    expect(out.text).toContain('2 lines');
  });

  test('creates an empty file', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    const out = await writeTool.execute({ path: 'empty.txt', content: '' }, ctx);

    expect(await readFile(join(dir, 'empty.txt'), 'utf8')).toBe('');
    expect(out.text).toContain('Created empty.txt');
    expect(out.text).toContain('0 lines');
  });

  test('records the written hash in the session read set', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: 'a.txt', content: 'abc' }, ctx);

    expect(sessions.store.get(join(dir, 'a.txt'))).toBe(sha256('abc'));
  });

  test('treats paths literally (no shell expansion)', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: '~/$HOME.txt', content: 'x' }, ctx);

    const literal = join(dir, '~', '$HOME.txt');
    expect(await readFile(literal, 'utf8')).toBe('x');
  });

  test('rejects an empty path', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await expect(writeTool.execute({ path: '   ', content: 'x' }, ctx)).rejects.toMatchObject({
      code: 'tool.failed',
    });
  });

  test('rejects non-string content', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await expect(
      writeTool.execute({ path: 'x.txt', content: 42 as unknown as string }, ctx),
    ).rejects.toMatchObject({ code: 'tool.failed' });
  });

  test('rejects when the target is a directory', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);
    await writeTool.execute({ path: 'adir/keep.txt', content: 'x' }, ctx);

    await expect(writeTool.execute({ path: 'adir', content: 'x' }, ctx)).rejects.toMatchObject({
      code: 'tool.failed',
    });
  });

  test('honors an already-aborted signal', async () => {
    const sessions = makeSessions();
    const controller = new AbortController();
    controller.abort();
    const ctx = makeCtx(dir, sessions, controller.signal);

    await expect(writeTool.execute({ path: 'x.txt', content: 'x' }, ctx)).rejects.toMatchObject({
      code: 'abort',
    });
    await expect(stat(join(dir, 'x.txt'))).rejects.toBeDefined();
  });
});

describe('write tool overwrite protection', () => {
  test('refuses to overwrite a file that was not read this session', async () => {
    await writeFile(join(dir, 'existing.txt'), 'original\n', 'utf8');
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await expect(
      writeTool.execute({ path: 'existing.txt', content: 'replaced\n' }, ctx),
    ).rejects.toMatchObject({ code: 'tool.failed' });

    expect(await readFile(join(dir, 'existing.txt'), 'utf8')).toBe('original\n');
  });

  test('allows overwrite after the file was read (hash matches)', async () => {
    const original = 'line one\nline two\nline three\n';
    await writeFile(join(dir, 'existing.txt'), original, 'utf8');

    const sessions = makeSessions();
    const abs = join(dir, 'existing.txt');
    await sessions.markRead('ses_test', abs, sha256(original));
    const ctx = makeCtx(dir, sessions);

    const out = await writeTool.execute(
      { path: 'existing.txt', content: 'line one\nline TWO\nline three\n' },
      ctx,
    );

    expect(await readFile(abs, 'utf8')).toBe('line one\nline TWO\nline three\n');
    expect(out.text).toContain('Updated existing.txt (+1 -1)');
    expect(out.text).toContain('-line two');
    expect(out.text).toContain('+line TWO');
  });

  test('accepts a read hash recorded under the raw model-supplied path', async () => {
    const original = 'a\n';
    await writeFile(join(dir, 'raw.txt'), original, 'utf8');

    const sessions = makeSessions();
    await sessions.markRead('ses_test', 'raw.txt', sha256(original));
    const ctx = makeCtx(dir, sessions);

    const out = await writeTool.execute({ path: 'raw.txt', content: 'b\n' }, ctx);
    expect(out.text).toContain('Updated raw.txt');
  });

  test('detects a stale file changed on disk after the read', async () => {
    const original = 'v1\n';
    const abs = join(dir, 'stale.txt');
    await writeFile(abs, original, 'utf8');

    const sessions = makeSessions();
    await sessions.markRead('ses_test', abs, sha256(original));

    // Someone else edits the file behind our back.
    await writeFile(abs, 'v2 external\n', 'utf8');

    const ctx = makeCtx(dir, sessions);
    await expect(writeTool.execute({ path: 'stale.txt', content: 'v3\n' }, ctx)).rejects.toMatchObject({
      code: 'tool.stale_file',
    });
    expect(await readFile(abs, 'utf8')).toBe('v2 external\n');
  });

  test('a second write in the same session succeeds without an explicit read', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: 'twice.txt', content: 'first\n' }, ctx);
    const out = await writeTool.execute({ path: 'twice.txt', content: 'second\n' }, ctx);

    expect(await readFile(join(dir, 'twice.txt'), 'utf8')).toBe('second\n');
    expect(out.text).toContain('Updated twice.txt');
  });
});

describe('write tool diff summary', () => {
  test('reports no changes when content is identical', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: 'same.txt', content: 'same\n' }, ctx);
    const out = await writeTool.execute({ path: 'same.txt', content: 'same\n' }, ctx);

    expect(out.text).toBe('Updated same.txt (no changes)');
  });

  test('caps long diff bodies', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: 'big.txt', content: 'old\n' }, ctx);
    const replacement = Array.from({ length: 200 }, (_, i) => `new line ${i}`).join('\n') + '\n';
    const out = await writeTool.execute({ path: 'big.txt', content: replacement }, ctx);

    expect(out.text).toContain('Updated big.txt (+200 -1)');
    expect(out.text).toContain('more diff lines');
    expect(out.text.split('\n').length).toBeLessThan(80);
  });

  test('summarizes a full rewrite', async () => {
    const sessions = makeSessions();
    const ctx = makeCtx(dir, sessions);

    await writeTool.execute({ path: 'rw.txt', content: 'a\nb\nc\n' }, ctx);
    const out = await writeTool.execute({ path: 'rw.txt', content: 'x\ny\n' }, ctx);

    expect(out.text).toContain('Updated rw.txt (+2 -3)');
  });
});
