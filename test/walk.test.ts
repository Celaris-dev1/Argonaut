import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walk, compileIgnorePattern, isIgnored } from '../src/lib/walk';

let root: string;

function setup(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'walk-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}

async function rels(opts: Parameters<typeof walk>[0]): Promise<string[]> {
  const out: string[] = [];
  for await (const e of walk(opts)) out.push(e.relPath);
  return out.sort();
}

beforeEach(() => {
  root = setup({
    'a.ts': 'a',
    'b.log': 'b',
    'sub/c.ts': 'c',
    'sub/keep.ts': 'k',
    'sub/deep/d.ts': 'd',
    'node_modules/pkg/index.js': 'x',
    'dist/out.js': 'o',
    '.hidden': 'h',
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('walk ignore semantics', () => {
  test('root .gitignore with basename pattern prunes dirs and files', async () => {
    writeFileSync(join(root, '.gitignore'), 'node_modules\n*.log\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).toContain('a.ts');
    expect(got).not.toContain('b.log');
    expect(got).not.toContain('node_modules/pkg/index.js');
  });

  test('nested .gitignore overrides parent for its subtree', async () => {
    writeFileSync(join(root, '.gitignore'), '*.ts\n');
    writeFileSync(join(root, 'sub', '.gitignore'), '!keep.ts\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).toContain('sub/keep.ts');
    expect(got).not.toContain('a.ts');
    expect(got).not.toContain('sub/c.ts');
  });

  test('negation re-includes file inside ignored directory only with unignored dir', async () => {
    writeFileSync(join(root, '.gitignore'), 'sub/*\n!sub/keep.ts\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).toContain('sub/keep.ts');
    expect(got).not.toContain('sub/c.ts');
    expect(got).not.toContain('sub/deep/d.ts');
  });

  test('dir-only pattern (trailing slash) does not match files', async () => {
    writeFileSync(join(root, '.gitignore'), 'sub/\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).not.toContain('sub/c.ts');
    expect(got).toContain('a.ts');
  });

  test('anchored pattern matches only at the ignore-file directory', async () => {
    writeFileSync(join(root, '.gitignore'), '/a.ts\n');
    writeFileSync(join(root, 'sub', '.gitignore'), '/c.ts\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).not.toContain('a.ts');
    expect(got).not.toContain('sub/c.ts');
    expect(got).toContain('b.log');
  });

  test('** patterns match across separators', async () => {
    writeFileSync(join(root, '.gitignore'), '**/deep/**\n');
    const got = await rels({ root, limit: 1000 });
    expect(got).not.toContain('sub/deep/d.ts');
    expect(got).toContain('sub/c.ts');
  });

  test('hidden option includes dotfiles but never .git', async () => {
    const got = await rels({ root, hidden: true, limit: 1000 });
    expect(got).toContain('.hidden');
    expect(got.some((p) => p.startsWith('.git/'))).toBe(false);
  });

  test('noIgnore skips .gitignore files but honours explicit ignore', async () => {
    writeFileSync(join(root, '.gitignore'), 'a.ts\nnode_modules\n');
    const plain = await rels({ root, noIgnore: true, limit: 1000 });
    expect(plain).toContain('a.ts');
    expect(plain).toContain('node_modules/pkg/index.js');

    const layered = await rels({ root, noIgnore: true, ignore: ['*.log'], limit: 1000 });
    expect(layered).not.toContain('b.log');
    expect(layered).toContain('a.ts');
  });

  test('gitignore:false behaves like noIgnore for file sources', async () => {
    writeFileSync(join(root, '.gitignore'), 'a.ts\n');
    const got = await rels({ root, gitignore: false, limit: 1000 });
    expect(got).toContain('a.ts');
  });

  test('limit truncates and reports', async () => {
    let reason = null as string | null;
    const got = await rels({ root, limit: 2, onTruncated: (r) => (reason = r) });
    expect(got.length).toBe(2);
    expect(reason).toBe('limit');
  });
});

describe('compileIgnorePattern / isIgnored units', () => {
  test('comments and blanks are skipped', () => {
    expect(compileIgnorePattern('# hi')).toBeNull();
    expect(compileIgnorePattern('')).toBeNull();
    expect(compileIgnorePattern('   ')).toBeNull();
  });

  test('negation flag is preserved', () => {
    const p = compileIgnorePattern('!keep.ts');
    expect(p?.negated).toBe(true);
    expect(p?.basenameOnly).toBe(true);
  });

  test('dirOnly patterns only apply to directories', () => {
    const layers = [{ base: '', patterns: [compileIgnorePattern('build/')!] }];
    expect(isIgnored('build', true, layers)).toBe(true);
    expect(isIgnored('build', false, layers)).toBe(false);
    expect(isIgnored('src/build', true, layers)).toBe(true);
  });

  test('deeper layers override shallower ones (last match wins)', () => {
    const layers = [
      { base: '', patterns: [compileIgnorePattern('*.log')!] },
      { base: 'sub', patterns: [compileIgnorePattern('!important.log')!] },
    ];
    expect(isIgnored('x.log', false, layers)).toBe(true);
    expect(isIgnored('sub/important.log', false, layers)).toBe(false);
    expect(isIgnored('sub/other.log', false, layers)).toBe(true);
  });
});
