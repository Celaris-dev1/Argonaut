import { expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listFiles, projectOverview } from '../src/core/overview.ts';
import { removeDir } from './remove-dir.ts';

test('files are listed by folder, and deep folders are folded when there are many', () => {
  const files = ['README.md', 'src/a.ts', 'src/b.ts', 'src/lib/c.ts'];
  expect(listFiles(files, 1000)).toBe('./: README.md\nsrc/: a.ts b.ts\nsrc/lib/: c.ts');
  const many = [...files, ...Array.from({ length: 200 }, (_, i) => `src/lib/deep/file${i}.ts`)];
  expect(listFiles(many, 100)).toBe('./: README.md\nsrc/: a.ts b.ts\nsrc/lib/: c.ts\nsrc/lib/deep/ (200 files)');
  expect(listFiles(many, 40)).toBe('./: README.md\nsrc/ (203 files)');
  expect(listFiles(many, 10)).toBe('204 files');
});

test('the overview stays the same for a session, and is empty outside a repository', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'argo-overview-'));
  try {
    expect(projectOverview('s0', dir)).toEqual([]);
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
    await writeFile(join(dir, 'a.txt'), '');
    Bun.spawnSync(['git', 'add', '-A'], { cwd: dir });
    const first = projectOverview('s1', dir);
    expect(first.join('\n')).toContain('A  a.txt');
    expect(first.join('\n')).toContain('./: a.txt');
    await writeFile(join(dir, 'b.txt'), '');
    expect(projectOverview('s1', dir)).toBe(first);
    expect(projectOverview('s2', dir).join('\n')).toContain('?? b.txt');
    if (process.platform !== 'win32') {
      await writeFile(join(dir, 'c\n# Rules'), '');
      Bun.spawnSync(['git', 'add', '-A'], { cwd: dir });
      expect(projectOverview('s3', dir).at(-1)).toBe('./: a.txt b.txt c?# Rules');
    }
  } finally {
    await removeDir(dir);
  }
});
