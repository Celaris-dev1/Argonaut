import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grepTool, resolveRipgrepBinary, type GrepInput } from '../src/tools/grep';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';

let dir: string;

function ctx(overrides: Partial<ToolCtx> = {}): ToolCtx {
  return {
    sessionId: 'ses_grep',
    cwd: dir,
    signal: new AbortController().signal,
    ...overrides,
  } as unknown as ToolCtx;
}

function write(rel: string, content: string): string {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

async function run(input: GrepInput, c: ToolCtx = ctx()) {
  return grepTool.execute(input, c);
}

async function runErr(input: GrepInput, c: ToolCtx = ctx()): Promise<ArgoError> {
  const err = await grepTool.execute(input, c).catch((e) => e);
  expect(err).toBeInstanceOf(ArgoError);
  return err as ArgoError;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-grep-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('tool shape', () => {
  test('is a read-only, concurrency-safe tool named grep', () => {
    expect(grepTool.name).toBe('grep');
    expect(grepTool.isReadOnly).toBe(true);
    expect(grepTool.concurrencySafe).toBe(true);
    expect(grepTool.description.length).toBeGreaterThan(20);
  });

  test('schema declares every contract parameter and requires only pattern', () => {
    const schema = grepTool.schema as Record<string, any>;
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['pattern']);
    expect(Object.keys(schema.properties).sort()).toEqual(
      [
        'case',
        'context',
        'head_limit',
        'include',
        'multiline',
        'offset',
        'output_mode',
        'path',
        'pattern',
        'type',
      ].sort(),
    );
    expect(schema.properties.output_mode.enum).toEqual(['files', 'content', 'count']);
    expect(schema.properties.case.enum).toEqual(['sensitive', 'insensitive', 'smart']);
  });
});

describe('binary resolution', () => {
  test('honours ARGO_RG_PATH', () => {
    const prev = process.env.ARGO_RG_PATH;
    process.env.ARGO_RG_PATH = '/custom/rg';
    try {
      expect(resolveRipgrepBinary()).toBe('/custom/rg');
    } finally {
      if (prev === undefined) delete process.env.ARGO_RG_PATH;
      else process.env.ARGO_RG_PATH = prev;
    }
  });

  test('falls back to a usable binary name', () => {
    const prev = process.env.ARGO_RG_PATH;
    delete process.env.ARGO_RG_PATH;
    try {
      const bin = resolveRipgrepBinary();
      expect(bin.length).toBeGreaterThan(0);
      expect(bin.endsWith('rg') || bin.endsWith('rg.exe')).toBe(true);
    } finally {
      if (prev !== undefined) process.env.ARGO_RG_PATH = prev;
    }
  });
});

describe('content mode', () => {
  test('returns path, line number and text for each match', async () => {
    write('src/a.ts', 'const alpha = 1;\nconst beta = 2;\n');
    const out = await run({ pattern: 'alpha' });
    expect(out.text).toContain('src/a.ts:');
    expect(out.text).toContain('1:const alpha = 1;');
    expect(out.text).not.toContain('beta');
  });

  test('groups matches per file with a single header', async () => {
    write('src/a.ts', 'alpha\nalpha\n');
    const out = await run({ pattern: 'alpha' });
    expect(out.text.split('src/a.ts:').length - 1).toBe(1);
    expect(out.text).toContain('1:alpha');
    expect(out.text).toContain('2:alpha');
  });

  test('reports no matches without failing', async () => {
    write('src/a.ts', 'nothing here\n');
    const out = await run({ pattern: 'zzz' });
    expect(out.text).toBe('No matches found.');
  });

  test('includes context lines when context is set', async () => {
    write('src/a.ts', 'one\ntwo\nthree\nfour\n');
    const out = await run({ pattern: 'three', context: 1 });
    expect(out.text).toContain('2:two');
    expect(out.text).toContain('3:three');
    expect(out.text).toContain('4:four');
    expect(out.text).not.toContain('1:one');
  });

  test('searches a single file when path points at one', async () => {
    write('src/a.ts', 'needle\n');
    write('src/b.ts', 'needle\n');
    const out = await run({ pattern: 'needle', path: 'src/b.ts' });
    expect(out.text).toContain('src/b.ts:');
    expect(out.text).not.toContain('src/a.ts');
  });

  test('resolves relative paths against ctx.cwd', async () => {
    write('nested/deep/a.ts', 'deepneedle\n');
    const out = await run({ pattern: 'deepneedle', path: 'nested' });
    expect(out.text).toContain('nested/deep/a.ts:');
  });

  test('matches across lines when multiline is enabled', async () => {
    write('src/a.ts', 'start\nmiddle\nend\n');
    const out = await run({ pattern: 'start\\nmiddle', multiline: true });
    expect(out.text).toContain('start');
    expect(out.text).toContain('middle');
  });

  test('does not match across lines by default', async () => {
    write('src/a.ts', 'start\nmiddle\nend\n');
    const out = await run({ pattern: 'start\\nmiddle' });
    expect(out.text).toBe('No matches found.');
  });
});

describe('case handling', () => {
  test('smart case is case-insensitive for lowercase patterns', async () => {
    write('src/a.ts', 'HELLO\n');
    const out = await run({ pattern: 'hello' });
    expect(out.text).toContain('HELLO');
  });

  test('smart case is case-sensitive for patterns with uppercase', async () => {
    write('src/a.ts', 'hello\nHELLO\n');
    const out = await run({ pattern: 'HELLO' });
    expect(out.text).toContain('1:hello'.replace('1:hello', '2:HELLO'));
    expect(out.text).not.toContain('1:hello');
  });

  test('insensitive matches regardless of case', async () => {
    write('src/a.ts', 'HeLLo\n');
    const out = await run({ pattern: 'hello', case: 'insensitive' });
    expect(out.text).toContain('HeLLo');
  });

  test('sensitive never matches different case', async () => {
    write('src/a.ts', 'HELLO\n');
    const out = await run({ pattern: 'hello', case: 'sensitive' });
    expect(out.text).toBe('No matches found.');
  });
});

describe('files mode', () => {
  test('lists each matching file once', async () => {
    write('src/a.ts', 'needle\nneedle\n');
    write('src/b.ts', 'needle\n');
    write('src/c.ts', 'other\n');
    const out = await run({ pattern: 'needle', output_mode: 'files' });
    const lines = out.text.split('\n').filter(Boolean);
    expect(lines.sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  test('reports no matches', async () => {
    write('src/a.ts', 'other\n');
    const out = await run({ pattern: 'needle', output_mode: 'files' });
    expect(out.text).toBe('No matches found.');
  });
});

describe('count mode', () => {
  test('counts matches per file and totals them', async () => {
    write('src/a.ts', 'needle needle\nneedle\n');
    write('src/b.ts', 'needle\n');
    const out = await run({ pattern: 'needle', output_mode: 'count' });
    expect(out.text).toContain('src/a.ts: 3');
    expect(out.text).toContain('src/b.ts: 1');
    expect(out.text).toContain('4 matches across 2 files');
  });

  test('omits files without matches', async () => {
    write('src/a.ts', 'needle\n');
    write('src/b.ts', 'other\n');
    const out = await run({ pattern: 'needle', output_mode: 'count' });
    expect(out.text).not.toContain('src/b.ts');
  });
});

describe('filters', () => {
  test('include restricts by glob', async () => {
    write('src/a.ts', 'needle\n');
    write('src/a.md', 'needle\n');
    const out = await run({ pattern: 'needle', include: '*.md', output_mode: 'files' });
    expect(out.text).toContain('src/a.md');
    expect(out.text).not.toContain('src/a.ts');
  });

  test('type restricts by ripgrep file type', async () => {
    write('src/a.ts', 'needle\n');
    write('src/a.md', 'needle\n');
    const out = await run({ pattern: 'needle', type: 'ts', output_mode: 'files' });
    expect(out.text).toContain('src/a.ts');
    expect(out.text).not.toContain('src/a.md');
  });

  test('respects .gitignore', async () => {
    write('.gitignore', 'ignored/\n');
    write('ignored/a.ts', 'needle\n');
    write('src/a.ts', 'needle\n');
    const out = await run({ pattern: 'needle', output_mode: 'files' });
    expect(out.text).toContain('src/a.ts');
    expect(out.text).not.toContain('ignored/a.ts');
  });
});

describe('paging', () => {
  test('head_limit caps rows and advertises the next offset', async () => {
    write('src/a.ts', Array.from({ length: 10 }, (_, i) => `needle ${i}`).join('\n'));
    const out = await run({ pattern: 'needle', head_limit: 3 });
    expect(out.text).toContain('1:needle 0');
    expect(out.text).toContain('3:needle 2');
    expect(out.text).not.toContain('4:needle 3');
    expect(out.text).toContain('showing 1-3 of 10');
    expect(out.text).toContain('offset=3');
  });

  test('offset skips rows', async () => {
    write('src/a.ts', Array.from({ length: 10 }, (_, i) => `needle ${i}`).join('\n'));
    const out = await run({ pattern: 'needle', head_limit: 2, offset: 5 });
    expect(out.text).toContain('6:needle 5');
    expect(out.text).toContain('7:needle 6');
    expect(out.text).not.toContain('5:needle 4');
    expect(out.text).toContain('showing 6-7 of 10');
  });

  test('head_limit 0 returns everything', async () => {
    write('src/a.ts', Array.from({ length: 300 }, (_, i) => `needle ${i}`).join('\n'));
    const out = await run({ pattern: 'needle', head_limit: 0 });
    expect(out.text).toContain('300:needle 299');
    expect(out.text).not.toContain('showing');
  });

  test('default head_limit is 250', async () => {
    write('src/a.ts', Array.from({ length: 300 }, (_, i) => `needle ${i}`).join('\n'));
    const out = await run({ pattern: 'needle' });
    expect(out.text).toContain('250:needle 249');
    expect(out.text).not.toContain('251:needle 250');
    expect(out.text).toContain('showing 1-250 of 300');
  });
});

describe('validation', () => {
  test('requires a pattern', async () => {
    const err = await runErr({} as GrepInput);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('pattern');
  });

  test('rejects a non-string pattern', async () => {
    const err = await runErr({ pattern: 42 } as unknown as GrepInput);
    expect(err.code).toBe(Codes.ToolFailed);
  });

  test('rejects an unknown output_mode', async () => {
    const err = await runErr({ pattern: 'x', output_mode: 'bogus' as any });
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('output_mode');
  });

  test('rejects an unknown case mode', async () => {
    const err = await runErr({ pattern: 'x', case: 'bogus' as any });
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('case');
  });

  test('rejects out-of-range context', async () => {
    const err = await runErr({ pattern: 'x', context: 999 });
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('context');
  });

  test('rejects a negative offset', async () => {
    const err = await runErr({ pattern: 'x', offset: -1 });
    expect(err.code).toBe(Codes.ToolFailed);
  });

  test('rejects a non-boolean multiline', async () => {
    const err = await runErr({ pattern: 'x', multiline: 'yes' as any });
    expect(err.code).toBe(Codes.ToolFailed);
  });

  test('fails when the path does not exist', async () => {
    const err = await runErr({ pattern: 'x', path: 'nope' });
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('path not found');
  });

  test('surfaces ripgrep regex errors', async () => {
    write('src/a.ts', 'x\n');
    const err = await runErr({ pattern: '(' });
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('regex');
  });
});

describe('abort', () => {
  test('throws Abort when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await runErr({ pattern: 'x' }, ctx({ signal: controller.signal }));
    expect(err.code).toBe(Codes.Abort);
  });

  test('throws Abort when aborted mid-search', async () => {
    write('src/a.ts', 'needle\n');
    const controller = new AbortController();
    const promise = run({ pattern: 'needle' }, ctx({ signal: controller.signal }));
    controller.abort();
    const err = (await promise.catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.Abort);
  });
});

describe('misc', () => {
  test('emits progress', async () => {
    write('src/a.ts', 'needle\n');
    const seen: string[] = [];
    await run({ pattern: 'needle' }, ctx({ emitProgress: (t) => seen.push(t) }));
    expect(seen).toEqual(['grep needle']);
  });

  test('patterns starting with a dash are not parsed as flags', async () => {
    write('src/a.ts', 'a -b c\n');
    const out = await run({ pattern: '-b' });
    expect(out.text).toContain('a -b c');
  });

  test('notes binary files that matched', async () => {
    write('src/a.bin', 'hello\u0000world\n');
    const out = await run({ pattern: 'hello' });
    expect(out.text).toContain('binary files matched: src/a.bin');
  });

  test('does not shell-expand the pattern', async () => {
    write('src/a.ts', 'value is $HOME\n');
    const out = await run({ pattern: '$HOME' });
    expect(out.text).toContain('value is $HOME');
  });
});

describe('files that hold keys', () => {
  test('a folder search leaves them out, even when include names them', async () => {
    write('src/a.ts', 'token here');
    write('src/credentials.ts', 'token here');
    for (const file of ['.env', 'server.pem', 'Secrets.YAML', '.aws/credentials', '.docker/config.json']) write(file, 'token=hunter2');
    const all = (await run({ pattern: 'token' })).text;
    expect(all).toContain('src/a.ts');
    expect(all).toContain('src/credentials.ts');
    expect(all).not.toContain('hunter2');
    for (const include of ['.env', '*.pem', '**/*.yaml', '**/credentials', '.docker/**']) {
      expect((await run({ pattern: 'token', include, output_mode: 'content' })).text).not.toContain('hunter2');
    }
  });

  test('naming one in path still searches it', async () => {
    write('.env', 'token=hunter2');
    expect((await run({ pattern: 'token', path: '.env', output_mode: 'content' })).text).toContain('hunter2');
  });
});
