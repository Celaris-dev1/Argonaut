import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import { readTool } from '../src/tools/read';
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

function sha256Hex(data: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(data).digest('hex');
}

let dir: string;
let sessions: Sessions;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-read-'));
  sessions = makeSessions();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('read tool — metadata', () => {
  test('declares a read-only, concurrency-safe tool with a path schema', () => {
    expect(readTool.name).toBe('read');
    expect(readTool.isReadOnly).toBe(true);
    expect(readTool.concurrencySafe).toBe(true);
    expect(readTool.description.length).toBeGreaterThan(20);
    const schema = readTool.schema as {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties).sort()).toEqual(['limit', 'offset', 'pages', 'path']);
    expect(schema.required).toEqual(['path']);
  });
});

describe('read tool — text files', () => {
  test('returns numbered lines and records the read hash', async () => {
    const content = 'alpha\nbeta\ngamma\n';
    await writeFile(join(dir, 'a.txt'), content);

    const out = await readTool.execute({ path: 'a.txt' }, makeCtx(dir, sessions));

    expect(out.text).toContain('a.txt');
    expect(out.text).toContain('1| alpha');
    expect(out.text).toContain('2| beta');
    expect(out.text).toContain('3| gamma');
    expect(out.truncated).toBe(false);

    const abs = join(dir, 'a.txt');
    const hash = await sessions.readHash('ses_test', abs);
    expect(hash).toBe(sha256Hex(new Uint8Array(Buffer.from(content, 'utf8'))));
  });

  test('handles CRLF line endings without trailing carriage returns', async () => {
    await writeFile(join(dir, 'crlf.txt'), 'one\r\ntwo\r\n');
    const out = await readTool.execute({ path: 'crlf.txt' }, makeCtx(dir, sessions));
    expect(out.text).toContain('1| one');
    expect(out.text).toContain('2| two');
    expect(out.text).not.toContain('\r');
  });

  test('reports an empty file', async () => {
    await writeFile(join(dir, 'empty.txt'), '');
    const out = await readTool.execute({ path: 'empty.txt' }, makeCtx(dir, sessions));
    expect(out.text).toContain('empty file');
  });

  test('paginates at 2000 lines', async () => {
    const lines = Array.from({ length: 4500 }, (_, i) => `line ${i + 1}`);
    await writeFile(join(dir, 'big.txt'), lines.join('\n') + '\n');

    const first = await readTool.execute({ path: 'big.txt' }, makeCtx(dir, sessions));
    expect(first.truncated).toBe(true);
    expect(first.text).toContain('1| line 1');
    expect(first.text).toContain('2000| line 2000');
    expect(first.text).not.toContain('2001| line 2001');
    expect(first.text).toContain('page 1 of 3');

    const second = await readTool.execute({ path: 'big.txt', pages: 2 }, makeCtx(dir, sessions));
    expect(second.text).toContain('2001| line 2001');
    expect(second.text).toContain('4000| line 4000');
    expect(second.text).toContain('page 2 of 3');

    const third = await readTool.execute({ path: 'big.txt', pages: '3' }, makeCtx(dir, sessions));
    expect(third.text).toContain('4001| line 4001');
    expect(third.text).toContain('4500| line 4500');
    expect(third.truncated).toBe(false);
  });

  test('supports a page range string', async () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `l${i + 1}`);
    await writeFile(join(dir, 'range.txt'), lines.join('\n'));
    const out = await readTool.execute({ path: 'range.txt', pages: '2-3' }, makeCtx(dir, sessions));
    expect(out.text).toContain('2001| l2001');
    expect(out.text).toContain('6000| l6000');
    expect(out.text).not.toContain('2000| l2000');
  });

  test('honours offset and limit', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `row ${i + 1}`);
    await writeFile(join(dir, 'rows.txt'), lines.join('\n'));

    const out = await readTool.execute({ path: 'rows.txt', offset: 10, limit: 5 }, makeCtx(dir, sessions));
    expect(out.text).toContain('10| row 10');
    expect(out.text).toContain('14| row 14');
    expect(out.text).not.toContain('15| row 15');
    expect(out.text).not.toContain('9| row 9');
    expect(out.truncated).toBe(true);
  });

  test('caps limit at 2000 lines', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `x${i + 1}`);
    await writeFile(join(dir, 'cap.txt'), lines.join('\n'));
    const out = await readTool.execute({ path: 'cap.txt', limit: 99999 }, makeCtx(dir, sessions));
    expect(out.text).toContain('2000| x2000');
    expect(out.text).not.toContain('2001| x2001');
  });

  test('caps a page at 50 KiB', async () => {
    // 2000 lines of 40 bytes each = ~80 KiB, so the byte cap must kick in first.
    const lines = Array.from({ length: 2000 }, (_, i) => `${String(i + 1).padStart(4, '0')} ${'z'.repeat(35)}`);
    await writeFile(join(dir, 'wide.txt'), lines.join('\n'));
    const out = await readTool.execute({ path: 'wide.txt' }, makeCtx(dir, sessions));
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThan(60 * 1024);
    expect(out.text).not.toContain('2000| 2000');
  });

  test('reports an offset past the end of the file', async () => {
    await writeFile(join(dir, 'short.txt'), 'a\nb\n');
    const out = await readTool.execute({ path: 'short.txt', offset: 50 }, makeCtx(dir, sessions));
    expect(out.text).toContain('past the end');
  });

  test('detects binary files instead of dumping them', async () => {
    await writeFile(join(dir, 'bin.dat'), new Uint8Array([0, 1, 2, 3, 0, 255]));
    const out = await readTool.execute({ path: 'bin.dat' }, makeCtx(dir, sessions));
    expect(out.text).toContain('binary file');
  });
});

describe('read tool — paths', () => {
  test('resolves relative paths against cwd', async () => {
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(join(dir, 'nested', 'deep.txt'), 'deep\n');
    const out = await readTool.execute({ path: 'nested/deep.txt' }, makeCtx(dir, sessions));
    expect(out.text).toContain('deep');
    expect(out.text).toContain('nested/deep.txt');
  });

  test('does not perform shell expansion of model paths', async () => {
    // A literal file whose name contains `$` and `*` must be found verbatim.
    const name = process.platform === 'win32' ? '$HOME' : '$HOME*'; // Windows has no `*` in names
    const literal = join(dir, name);
    await writeFile(literal, 'literal\n');
    const out = await readTool.execute({ path: name }, makeCtx(dir, sessions));
    expect(out.text).toContain('literal');
  });

  test('treats ~ as literal when it is not the leading segment', async () => {
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'sub', '~tilde.txt'), 'tilde\n');
    const out = await readTool.execute({ path: 'sub/~tilde.txt' }, makeCtx(dir, sessions));
    expect(out.text).toContain('tilde');
  });

  test('expands a leading ~ to the home directory', async () => {
    const out = await readTool.execute({ path: '~' }, makeCtx(dir, sessions));
    expect(out.text).toContain('directory');
    expect(out.text).toContain(homedir());
  });

  test('throws ToolFailed for a missing file', async () => {
    await expectArgoError(readTool.execute({ path: 'nope.txt' }, makeCtx(dir, sessions)), Codes.ToolFailed);
  });

  test('throws ToolFailed when path is missing', async () => {
    await expectArgoError(readTool.execute({} as never, makeCtx(dir, sessions)), Codes.ToolFailed);
  });

  test('throws Abort when the signal is already aborted', async () => {
    await writeFile(join(dir, 'x.txt'), 'x\n');
    const ac = new AbortController();
    ac.abort();
    await expectArgoError(readTool.execute({ path: 'x.txt' }, makeCtx(dir, sessions, ac.signal)), Codes.Abort);
  });
});

describe('read tool — directories', () => {
  test('lists entries with directories first and sorted names', async () => {
    await mkdir(join(dir, 'proj', 'sub'), { recursive: true });
    await writeFile(join(dir, 'proj', 'b.txt'), 'bb');
    await writeFile(join(dir, 'proj', 'a.txt'), 'a');

    const out = await readTool.execute({ path: 'proj' }, makeCtx(dir, sessions));
    expect(out.text).toContain('directory');
    const lines = out.text.split('\n');
    const subIdx = lines.findIndex((l) => l.includes('sub/'));
    const aIdx = lines.findIndex((l) => l.endsWith('a.txt'));
    const bIdx = lines.findIndex((l) => l.endsWith('b.txt'));
    expect(subIdx).toBeGreaterThan(0);
    expect(subIdx).toBeLessThan(aIdx);
    expect(aIdx).toBeLessThan(bIdx);
    expect(out.text).toContain('2 B');
  });
});

describe('read tool — attachments', () => {
  test('returns a PNG as an image attachment', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await writeFile(join(dir, 'pic.png'), png);

    const out = await readTool.execute({ path: 'pic.png' }, makeCtx(dir, sessions));
    expect(out.attachments).toBeDefined();
    expect(out.attachments!.length).toBe(1);
    const att = out.attachments![0]!;
    expect(att.type).toBe('image');
    expect(att.mime).toBe('image/png');
    expect(att.data).toEqual(png);
    expect(out.text).toContain('image/png');
  });

  test('returns a PDF as a file attachment', async () => {
    const pdf = new Uint8Array(Buffer.from('%PDF-1.4\n%fake\n'));
    await writeFile(join(dir, 'doc.pdf'), pdf);

    const out = await readTool.execute({ path: 'doc.pdf' }, makeCtx(dir, sessions));
    expect(out.attachments!.length).toBe(1);
    const att = out.attachments![0]!;
    expect(att.type).toBe('file');
    expect(att.mime).toBe('application/pdf');
    expect((att as { path: string }).path).toBe(join(dir, 'doc.pdf'));
  });

  test('does not attach files above 20 MiB', async () => {
    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(join(dir, 'huge.png'), big);

    const out = await readTool.execute({ path: 'huge.png' }, makeCtx(dir, sessions));
    expect(out.attachments).toBeUndefined();
    expect(out.text).toContain('20 MiB');
    expect(out.truncated).toBe(true);
  });
});

describe('read tool — notebooks', () => {
  test('renders markdown and code cells with outputs', async () => {
    const nb = {
      cells: [
        { cell_type: 'markdown', source: ['# Title\n', 'Some prose'] },
        {
          cell_type: 'code',
          source: ['print("hi")\n'],
          outputs: [{ output_type: 'stream', text: ['hi\n'] }],
        },
        {
          cell_type: 'code',
          source: '1/0',
          outputs: [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero' }],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    await writeFile(join(dir, 'nb.ipynb'), JSON.stringify(nb));

    const out = await readTool.execute({ path: 'nb.ipynb' }, makeCtx(dir, sessions));
    expect(out.text).toContain('notebook, 3 cells');
    expect(out.text).toContain('Cell 1 [markdown]');
    expect(out.text).toContain('# Title');
    expect(out.text).toContain('Cell 2 [code]');
    expect(out.text).toContain('print("hi")');
    expect(out.text).toContain('hi');
    expect(out.text).toContain('ZeroDivisionError: division by zero');
  });

  test('throws ToolFailed for malformed notebook JSON', async () => {
    await writeFile(join(dir, 'bad.ipynb'), '{not json');
    await expectArgoError(readTool.execute({ path: 'bad.ipynb' }, makeCtx(dir, sessions)), Codes.ToolFailed);
  });
});
