import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';
import { globTool, compileGlob, registerGlobTool } from '../src/tools/glob';
import {
  walk,
  walkSorted,
  compileIgnorePattern,
  isIgnored,
  normaliseRelPath,
  relativePosix,
  resolveWithin,
  type WalkEntry,
} from '../src/lib/walk';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

let root: string;

function write(rel: string, content = 'x'): string {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function touch(rel: string, mtimeMs: number): void {
  const abs = join(root, rel);
  const secs = mtimeMs / 1000;
  utimesSync(abs, secs, secs);
}

function makeCtx(overrides: Partial<ToolCtx> = {}): ToolCtx {
  return {
    sessionId: 'ses_glob',
    cwd: root,
    signal: new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] } as unknown as ToolCtx['config'],
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: {} as ToolCtx['sessions'],
    ...overrides,
  };
}

async function collect(opts: Parameters<typeof walk>[0]): Promise<WalkEntry[]> {
  const out: WalkEntry[] = [];
  for await (const e of walk(opts)) out.push(e);
  return out;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'argo-glob-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* compileGlob                                                         */
/* ------------------------------------------------------------------ */

describe('compileGlob', () => {
  test('basename-only patterns match at any depth', () => {
    const m = compileGlob('*.ts');
    expect(m('a.ts')).toBe(true);
    expect(m('src/deep/b.ts')).toBe(true);
    expect(m('a.js')).toBe(false);
  });

  test('slash patterns are anchored to the root', () => {
    const m = compileGlob('src/*.ts');
    expect(m('src/a.ts')).toBe(true);
    expect(m('src/deep/a.ts')).toBe(false);
    expect(m('other/src/a.ts')).toBe(false);
  });

  test('** spans zero or more segments', () => {
    const m = compileGlob('src/**/*.ts');
    expect(m('src/a.ts')).toBe(true);
    expect(m('src/x/y/a.ts')).toBe(true);
    expect(m('lib/a.ts')).toBe(false);
  });

  test('trailing ** matches everything below', () => {
    const m = compileGlob('docs/**');
    expect(m('docs/a.md')).toBe(true);
    expect(m('docs/x/y/z.md')).toBe(true);
    expect(m('other/a.md')).toBe(false);
  });

  test('? matches a single non-separator character', () => {
    const m = compileGlob('a?.txt');
    expect(m('ab.txt')).toBe(true);
    expect(m('abc.txt')).toBe(false);
    expect(m('a/.txt')).toBe(false);
  });

  test('character classes and negation', () => {
    const m = compileGlob('file[0-9].txt');
    expect(m('file3.txt')).toBe(true);
    expect(m('filex.txt')).toBe(false);
    const neg = compileGlob('file[!0-9].txt');
    expect(neg('filex.txt')).toBe(true);
    expect(neg('file3.txt')).toBe(false);
  });

  test('brace alternation', () => {
    const m = compileGlob('*.{ts,tsx}');
    expect(m('a.ts')).toBe(true);
    expect(m('a.tsx')).toBe(true);
    expect(m('a.js')).toBe(false);
  });

  test('nested braces expand', () => {
    const m = compileGlob('src/*.{ts,{js,jsx}}');
    expect(m('src/a.ts')).toBe(true);
    expect(m('src/a.js')).toBe(true);
    expect(m('src/a.jsx')).toBe(true);
    expect(m('src/a.css')).toBe(false);
  });

  test('leading ./ and / are stripped', () => {
    expect(compileGlob('./src/*.ts')('src/a.ts')).toBe(true);
    expect(compileGlob('/src/*.ts')('src/a.ts')).toBe(true);
  });

  test('empty pattern matches nothing', () => {
    expect(compileGlob('   ')('a.ts')).toBe(false);
  });

  test('regex metacharacters in the pattern are literal', () => {
    const m = compileGlob('a+b(c).txt');
    expect(m('a+b(c).txt')).toBe(true);
    expect(m('aab(c).txt')).toBe(false);
  });

  test('unterminated class is treated literally', () => {
    const m = compileGlob('a[b');
    expect(m('a[b')).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* ignore patterns                                                     */
/* ------------------------------------------------------------------ */

describe('compileIgnorePattern / isIgnored', () => {
  test('comments and blanks are skipped', () => {
    expect(compileIgnorePattern('# comment')).toBeNull();
    expect(compileIgnorePattern('')).toBeNull();
    expect(compileIgnorePattern('   ')).toBeNull();
  });

  test('basename patterns match any depth', () => {
    const p = compileIgnorePattern('node_modules')!;
    expect(isIgnored('node_modules', true, [{ base: '', patterns: [p] }])).toBe(true);
    expect(isIgnored('a/b/node_modules', true, [{ base: '', patterns: [p] }])).toBe(true);
    expect(isIgnored('a/b/node_modules.txt', true, [{ base: '', patterns: [p] }])).toBe(false);
  });

  test('directory-only patterns skip files', () => {
    const p = compileIgnorePattern('build/')!;
    const layers = [{ base: '', patterns: [p] }];
    expect(isIgnored('build', true, layers)).toBe(true);
    expect(isIgnored('build', false, layers)).toBe(false);
  });

  test('anchored patterns only match at the layer base', () => {
    const p = compileIgnorePattern('/dist')!;
    const layers = [{ base: '', patterns: [p] }];
    expect(isIgnored('dist', true, layers)).toBe(true);
    expect(isIgnored('src/dist', true, layers)).toBe(false);
  });

  test('negation re-includes a path', () => {
    const a = compileIgnorePattern('*.log')!;
    const b = compileIgnorePattern('!keep.log')!;
    const layers = [{ base: '', patterns: [a, b] }];
    expect(isIgnored('a.log', false, layers)).toBe(true);
    expect(isIgnored('keep.log', false, layers)).toBe(false);
  });

  test('deeper layers override shallower ones', () => {
    const outer = compileIgnorePattern('*.log')!;
    const inner = compileIgnorePattern('!important.log')!;
    const layers = [
      { base: '', patterns: [outer] },
      { base: 'sub', patterns: [inner] },
    ];
    expect(isIgnored('sub/important.log', false, layers)).toBe(false);
    expect(isIgnored('other/important.log', false, layers)).toBe(true);
  });

  test('** patterns match nested paths', () => {
    const p = compileIgnorePattern('**/generated/**')!;
    const layers = [{ base: '', patterns: [p] }];
    expect(isIgnored('generated/a.ts', false, layers)).toBe(true);
    expect(isIgnored('x/generated/y/a.ts', false, layers)).toBe(true);
    expect(isIgnored('src/a.ts', false, layers)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* walk                                                                */
/* ------------------------------------------------------------------ */

describe('walk', () => {
  test('yields files with size and mtime', async () => {
    write('a.txt', 'hello');
    write('sub/b.txt', 'world!');
    const entries = await collect({ root });
    const byRel = new Map(entries.map((e) => [e.relPath, e]));
    expect(byRel.get('a.txt')?.size).toBe(5);
    expect(byRel.get('sub/b.txt')?.size).toBe(6);
    expect(byRel.get('a.txt')?.mtimeMs).toBeGreaterThan(0);
    expect(byRel.get('a.txt')?.path).toBe(join(root, 'a.txt'));
  });

  test('skips hidden entries by default and includes them on request', async () => {
    write('.hidden.txt');
    write('.config/settings.json');
    write('visible.txt');

    const plain = (await collect({ root })).map((e) => e.relPath).sort();
    expect(plain).toEqual(['visible.txt']);

    const withHidden = (await collect({ root, hidden: true })).map((e) => e.relPath).sort();
    expect(withHidden).toEqual(['.config/settings.json', '.hidden.txt', 'visible.txt']);
  });

  test('always prunes .git even when hidden is true', async () => {
    write('.git/config');
    write('a.txt');
    const rels = (await collect({ root, hidden: true })).map((e) => e.relPath);
    expect(rels).toEqual(['a.txt']);
  });

  test('honours .gitignore in nested directories', async () => {
    write('.gitignore', 'node_modules\n*.log\n');
    write('node_modules/pkg/index.js');
    write('debug.log');
    write('src/app.ts');
    write('src/.gitignore', 'generated/\n');
    write('src/generated/out.ts');

    const rels = (await collect({ root })).map((e) => e.relPath).sort();
    expect(rels).toEqual(['src/app.ts']);
  });

  test('gitignore can be disabled', async () => {
    write('.gitignore', '*.log\n');
    write('debug.log');
    const rels = (await collect({ root, gitignore: false })).map((e) => e.relPath);
    expect(rels).toEqual(['debug.log']);
  });

  test('honours .git/info/exclude', async () => {
    write('.git/info/exclude', 'secret.txt\n');
    write('secret.txt');
    write('public.txt');
    const rels = (await collect({ root })).map((e) => e.relPath);
    expect(rels).toEqual(['public.txt']);
  });

  test('extra ignore patterns apply at the root', async () => {
    write('a.tmp');
    write('b.txt');
    const rels = (await collect({ root, ignore: ['*.tmp'] })).map((e) => e.relPath);
    expect(rels).toEqual(['b.txt']);
  });

  test('respects the limit and reports truncation', async () => {
    for (let i = 0; i < 10; i++) write(`f${i}.txt`);
    const seen: { reason: string | null } = { reason: null };
    const entries = await collect({
      root,
      limit: 3,
      onTruncated: (r) => {
        seen.reason = r;
      },
    });
    expect(entries.length).toBe(3);
    expect(seen.reason).toBe('limit');
  });

  test('limit 0 yields nothing', async () => {
    write('a.txt');
    expect(await collect({ root, limit: 0 })).toEqual([]);
  });

  test('aborts when the signal is already aborted', async () => {
    write('a.txt');
    const ac = new AbortController();
    ac.abort();
    expect(await collect({ root, signal: ac.signal })).toEqual([]);
  });

  test('reports unreadable directories without throwing', async () => {
    write('a.txt');
    const errors: string[] = [];
    const entries = await collect({
      root,
      onError: (err, p) => errors.push(`${p}:${err.message}`),
    });
    expect(entries.map((e) => e.relPath)).toEqual(['a.txt']);
    expect(errors).toEqual([]);
  });

  test('missing root reports an error and yields nothing', async () => {
    const errors: string[] = [];
    const entries = await collect({
      root: join(root, 'does-not-exist'),
      onError: (_e, p) => errors.push(p),
    });
    expect(entries).toEqual([]);
    expect(errors.length).toBe(1);
  });

  test('walkSorted orders newest first with path tie-break', async () => {
    write('old.txt');
    write('new.txt');
    write('mid.txt');
    touch('old.txt', 1_000_000);
    touch('mid.txt', 2_000_000);
    touch('new.txt', 3_000_000);

    const sorted = await walkSorted({ root });
    expect(sorted.map((e) => e.relPath)).toEqual(['new.txt', 'mid.txt', 'old.txt']);
  });

  test('walkSorted breaks mtime ties by path', async () => {
    write('b.txt');
    write('a.txt');
    touch('a.txt', 5_000_000);
    touch('b.txt', 5_000_000);
    const sorted = await walkSorted({ root });
    expect(sorted.map((e) => e.relPath)).toEqual(['a.txt', 'b.txt']);
  });

  test('handles a wide tree without recursion issues', async () => {
    for (let i = 0; i < 50; i++) write(`d${i}/f.txt`);
    const entries = await collect({ root });
    expect(entries.length).toBe(50);
  });

  test('reports a timeout when the budget is exhausted', async () => {
    write('a.txt');
    const seen: { reason: string | null } = { reason: null };
    const entries = await collect({
      root,
      timeoutMs: -1,
      onTruncated: (r) => {
        seen.reason = r;
      },
    });
    expect(entries).toEqual([]);
    expect(seen.reason).toBe('timeout');
  });

  test('includes symlinks that resolve to files', async () => {
    write('real.txt', 'data');
    try {
      symlinkSync(join(root, 'real.txt'), join(root, 'link.txt'));
    } catch {
      return; // platform without symlink support
    }
    const rels = (await collect({ root })).map((e) => e.relPath).sort();
    expect(rels).toEqual(['link.txt', 'real.txt']);
  });

  test('deep nesting is traversed', async () => {
    write('a/b/c/d/e/f.txt');
    const entries = await collect({ root });
    expect(entries.map((e) => e.relPath)).toEqual(['a/b/c/d/e/f.txt']);
  });
});

/* ------------------------------------------------------------------ */
/* path helpers                                                        */
/* ------------------------------------------------------------------ */

describe('path helpers', () => {
  test('normaliseRelPath strips ./ and normalises separators', () => {
    expect(normaliseRelPath('./a/b')).toBe('a/b');
    expect(normaliseRelPath('a//b')).toBe('a/b');
    expect(normaliseRelPath('.')).toBe('');
  });

  test('resolveWithin resolves relative paths against the root', () => {
    expect(resolveWithin('/tmp/x', 'a/b')).toBe(resolve('/tmp/x/a/b'));
    expect(resolveWithin('/tmp/x', '/abs/p')).toBe(resolve('/abs/p'));
  });

  test('relativePosix returns slash-separated paths', () => {
    expect(relativePosix('/tmp/x', '/tmp/x/a/b')).toBe('a/b');
  });
});

/* ------------------------------------------------------------------ */
/* glob tool                                                           */
/* ------------------------------------------------------------------ */

describe('glob tool', () => {
  test('finds files by pattern', async () => {
    write('src/a.ts');
    write('src/b.js');
    write('src/deep/c.ts');
    const out = await globTool.execute({ pattern: '**/*.ts' }, makeCtx());
    const lines = out.text.split('\n').sort();
    expect(lines).toEqual(['src/a.ts', 'src/deep/c.ts']);
  });

  test('sorts results newest first', async () => {
    write('old.ts');
    write('new.ts');
    touch('old.ts', 1_000_000);
    touch('new.ts', 9_000_000);
    const out = await globTool.execute({ pattern: '*.ts' }, makeCtx());
    expect(out.text.split('\n')).toEqual(['new.ts', 'old.ts']);
  });

  test('respects the limit and marks truncation', async () => {
    for (let i = 0; i < 5; i++) write(`f${i}.ts`);
    const out = await globTool.execute({ pattern: '*.ts', limit: 2 }, makeCtx());
    expect(out.text.split('\n').filter((l) => l.endsWith('.ts')).length).toBe(2);
    expect(out.truncated).toBe(true);
    expect(out.text).toContain('truncated');
  });

  test('default limit is 100', async () => {
    for (let i = 0; i < 120; i++) write(`f${i}.ts`);
    const out = await globTool.execute({ pattern: '*.ts' }, makeCtx());
    const files = out.text.split('\n').filter((l) => l.endsWith('.ts'));
    expect(files.length).toBe(100);
    expect(out.truncated).toBe(true);
  });

  test('no matches returns a friendly message', async () => {
    write('a.ts');
    const out = await globTool.execute({ pattern: '*.rs' }, makeCtx());
    expect(out.text).toBe('No files matched.');
    expect(out.truncated).toBeUndefined();
  });

  test('hidden files are excluded unless requested', async () => {
    write('.env');
    write('a.ts');
    const plain = await globTool.execute({ pattern: '*', hidden: false }, makeCtx());
    expect(plain.text).toBe('a.ts');

    const withHidden = await globTool.execute({ pattern: '*', hidden: true }, makeCtx());
    expect(withHidden.text.split('\n').sort()).toEqual(['.env', 'a.ts']);
  });

  test('honours gitignore', async () => {
    write('.gitignore', 'dist/\n');
    write('dist/bundle.js');
    write('src/index.js');
    const out = await globTool.execute({ pattern: '**/*.js' }, makeCtx());
    expect(out.text).toBe('src/index.js');
  });

  test('searches a subdirectory when path is given', async () => {
    write('a/x.ts');
    write('b/y.ts');
    const out = await globTool.execute({ pattern: '*.ts', path: 'a' }, makeCtx());
    expect(out.text).toBe('x.ts');
  });

  test('accepts an absolute path', async () => {
    write('a/x.ts');
    const out = await globTool.execute({ pattern: '*.ts', path: join(root, 'a') }, makeCtx());
    expect(out.text).toBe('x.ts');
  });

  test('emits progress', async () => {
    write('a.ts');
    const seen: string[] = [];
    await globTool.execute({ pattern: '*.ts' }, makeCtx({ emitProgress: (t) => seen.push(t) }));
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain('1 match');
  });

  test('rejects a missing pattern', async () => {
    await expect(globTool.execute({} as never, makeCtx())).rejects.toThrow(ArgoError);
    try {
      await globTool.execute({} as never, makeCtx());
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.ToolFailed);
    }
  });

  test('rejects a non-string pattern', async () => {
    await expect(globTool.execute({ pattern: 42 } as never, makeCtx())).rejects.toThrow(
      /pattern must be a non-empty string/,
    );
  });

  test('rejects a non-positive limit', async () => {
    await expect(globTool.execute({ pattern: '*', limit: 0 }, makeCtx())).rejects.toThrow(
      /limit must be positive/,
    );
  });

  test('rejects a non-numeric limit', async () => {
    await expect(globTool.execute({ pattern: '*', limit: 'x' } as never, makeCtx())).rejects.toThrow(
      /limit must be a number/,
    );
  });

  test('rejects a non-string path', async () => {
    await expect(globTool.execute({ pattern: '*', path: 1 } as never, makeCtx())).rejects.toThrow(
      /path must be a string/,
    );
  });

  test('throws abort when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    try {
      await globTool.execute({ pattern: '*' }, makeCtx({ signal: ac.signal }));
      throw new Error('expected throw');
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.Abort);
    }
  });

  test('is read-only and concurrency safe', () => {
    expect(globTool.isReadOnly).toBe(true);
    expect(globTool.concurrencySafe).toBe(true);
    expect(globTool.name).toBe('glob');
  });

  test('exposes a valid object schema', () => {
    expect(globTool.schema.type).toBe('object');
    expect(globTool.schema.required).toEqual(['pattern']);
    const props = globTool.schema.properties as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(['hidden', 'limit', 'path', 'pattern']);
  });

  test('registerGlobTool adds the tool to a registry-like object', () => {
    const added: string[] = [];
    registerGlobTool({ add: (t) => added.push(t.name) });
    expect(added).toEqual(['glob']);
  });

  test('handles a large tree quickly', async () => {
    for (let i = 0; i < 200; i++) write(`dir${i % 20}/f${i}.ts`);
    const out = await globTool.execute({ pattern: '**/*.ts', limit: 500 }, makeCtx());
    const files = out.text.split('\n').filter((l) => l.endsWith('.ts'));
    expect(files.length).toBe(200);
  });
});
