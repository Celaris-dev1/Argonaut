import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstructionDocs, loadInstructions, loadInstructionsForSubtree } from '../src/core/instructions';
import type { LoadedConfig } from '../src/config/loader';

let root: string;
let userDir: string;
let savedEnv: NodeJS.ProcessEnv;

function cfg(instructions?: string[]): LoadedConfig {
  return {
    config: instructions === undefined ? {} : { instructions },
    layers: [],
    invalidKeys: [],
  } as unknown as LoadedConfig;
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content, 'utf8');
}

beforeEach(async () => {
  savedEnv = { ...process.env };
  root = await mkdtemp(join(tmpdir(), 'argo-instr-'));
  userDir = await mkdtemp(join(tmpdir(), 'argo-user-'));
  process.env.ARGO_CONFIG_HOME = userDir;
});

afterEach(async () => {
  process.env = savedEnv;
  await rm(root, { recursive: true, force: true });
  await rm(userDir, { recursive: true, force: true });
});

describe('loadInstructions', () => {
  test('returns nothing for an empty project', async () => {
    expect(await loadInstructionDocs(root, cfg())).toEqual([]);
  });

  test('loads AGENTS.md from ancestors root → cwd', async () => {
    const nested = join(root, 'a', 'b');
    await mkdir(nested, { recursive: true });
    await write(join(root, 'AGENTS.md'), 'root rules');
    await write(join(root, 'a', 'AGENTS.md'), 'a rules');
    await write(join(nested, 'AGENTS.md'), 'b rules');

    const docs = await loadInstructionDocs(nested, cfg());
    expect(docs).toEqual(['root rules', 'a rules', 'b rules']);
  });

  test('falls back to CLAUDE.md when AGENTS.md is absent', async () => {
    await write(join(root, 'CLAUDE.md'), 'claude rules');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['claude rules']);
  });

  test('falls back to CLAUDE.md when AGENTS.md is empty', async () => {
    await write(join(root, 'AGENTS.md'), '');
    await write(join(root, 'CLAUDE.md'), 'claude rules');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['claude rules']);
  });

  test('prefers AGENTS.md over CLAUDE.md in the same directory', async () => {
    await write(join(root, 'AGENTS.md'), 'agents');
    await write(join(root, 'CLAUDE.md'), 'claude');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['agents']);
  });

  test('AGENTS.local.md overrides the tracked file', async () => {
    await write(join(root, 'AGENTS.md'), 'tracked');
    await write(join(root, 'AGENTS.local.md'), 'local');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['local']);
  });

  test('loads user-level rules before project rules', async () => {
    await write(join(userDir, 'AGENTS.md'), 'user rules');
    await write(join(root, 'AGENTS.md'), 'project rules');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['user rules', 'project rules']);
  });

  test('strips HTML comments', async () => {
    await write(join(root, 'AGENTS.md'), 'keep <!-- drop --> this\n<!--\nmulti\n-->\nend');
    const docs = await loadInstructionDocs(root, cfg());
    expect(docs).toEqual(['keep  this\n\nend']);
  });

  test('inlines @path imports', async () => {
    await write(join(root, 'AGENTS.md'), 'top\n@docs/extra.md\nbottom');
    await write(join(root, 'docs', 'extra.md'), 'imported');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['top\nimported\nbottom']);
  });

  test('stops importing after four hops', async () => {
    await write(join(root, 'AGENTS.md'), '@a.md');
    await write(join(root, 'a.md'), '@b.md');
    await write(join(root, 'b.md'), '@c.md');
    await write(join(root, 'c.md'), '@d.md');
    await write(join(root, 'd.md'), '@e.md');
    await write(join(root, 'e.md'), 'deep');

    const docs = await loadInstructionDocs(root, cfg());
    // root -> a (1) -> b (2) -> c (3) -> d (4); d's import of e is not followed.
    expect(docs).toEqual(['@e.md']);
  });

  test('is cycle safe', async () => {
    await write(join(root, 'AGENTS.md'), '@loop.md');
    await write(join(root, 'loop.md'), 'loop\n@AGENTS.md');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['loop']);
  });

  test('leaves non-file @ lines untouched', async () => {
    await write(join(root, 'AGENTS.md'), '@scope/pkg is a package');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['@scope/pkg is a package']);
  });

  test('loads configured files relative to cwd', async () => {
    await write(join(root, 'extra.md'), 'configured');
    expect(await loadInstructionDocs(root, cfg(['extra.md']))).toEqual(['configured']);
  });

  test('expands configured globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    await write(join(root, 'rules', 'skip.txt'), 'nope');
    expect(await loadInstructionDocs(root, cfg(['rules/*.md']))).toEqual(['one', 'two']);
  });

  test('expands character-class globs', async () => {
    await write(join(root, 'rules', 'a.md'), 'a');
    await write(join(root, 'rules', 'b.md'), 'b');
    await write(join(root, 'rules', 'c.md'), 'c');
    expect(await loadInstructionDocs(root, cfg(['rules/[ab].md']))).toEqual(['a', 'b']);
    expect(await loadInstructionDocs(root, cfg(['rules/[!b].md']))).toEqual(['a', 'c']);
  });

  test('expands parent-relative globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    const nested = join(root, 'sub');
    await mkdir(nested, { recursive: true });
    expect(await loadInstructionDocs(nested, cfg(['../rules/*.md']))).toEqual(['one', 'two']);
  });

  test('expands absolute globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    expect(await loadInstructionDocs(root, cfg([join(root, 'rules', '*.md')]))).toEqual(['one', 'two']);
  });

  test('ignores missing configured files', async () => {
    expect(await loadInstructionDocs(root, cfg(['nope.md', 'nope/*.md']))).toEqual([]);
  });

  test('tolerates a malformed instructions value', async () => {
    const malformed = { config: { instructions: { a: 1 } }, layers: [], invalidKeys: [] } as unknown as LoadedConfig;
    expect(await loadInstructionDocs(root, malformed)).toEqual([]);
  });

  test('reads file:// URLs', async () => {
    const target = join(root, 'remote.md');
    await write(target, 'from url');
    expect(await loadInstructionDocs(root, cfg([`file://${target}`]))).toEqual(['from url']);
  });

  test('file:// URLs expand @path imports', async () => {
    const target = join(root, 'remote.md');
    await write(target, 'remote\n@inc.md');
    await write(join(root, 'inc.md'), 'included');
    expect(await loadInstructionDocs(root, cfg([`file://${target}`]))).toEqual(['remote\nincluded']);
  });

  test('file:// URLs dedupe against already-loaded documents', async () => {
    await write(join(root, 'AGENTS.md'), 'agents');
    expect(await loadInstructionDocs(root, cfg([`file://${join(root, 'AGENTS.md')}`]))).toEqual([
      'agents',
    ]);
  });

  test('dedupes repeated config entries', async () => {
    await write(join(root, 'extra.md'), 'configured');
    expect(await loadInstructionDocs(root, cfg(['extra.md', 'extra.md']))).toEqual(['configured']);
  });

  test('drops @path lines whose target is empty', async () => {
    await write(join(root, 'AGENTS.md'), 'top\n@empty.md\nbottom');
    await write(join(root, 'empty.md'), '');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['top\nbottom']);
  });

  test('strips unterminated HTML comments', async () => {
    await write(join(root, 'AGENTS.md'), 'keep\n<!-- never closed\ndropped');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['keep']);
  });

  test('skips unreachable http URLs', async () => {
    expect(await loadInstructionDocs(root, cfg(['http://127.0.0.1:1/x.md']))).toEqual([]);
  });
});

describe('loadInstructionsForSubtree', () => {
  test('stops the ancestor walk at the subtree', async () => {
    await write(join(root, 'AGENTS.md'), 'root');
    await write(join(root, 'pkg', 'AGENTS.md'), 'pkg');
    await write(join(root, 'other', 'AGENTS.md'), 'other');

    const docs = await loadInstructionsForSubtree(root, cfg(), 'pkg');
    expect(docs).toEqual(['root', 'pkg']);
  });
});

describe('loadInstructions (wave-2 bundle API)', () => {
  test('returns empty bundle for an empty project', async () => {
    const b = await loadInstructions({ cwd: root, config: cfg() });
    expect(b.text).toBe('');
    expect(b.files).toEqual([]);
  });

  test('bundles user + ancestor docs in priority order with file list', async () => {
    await write(join(userDir, 'AGENTS.md'), 'user rules');
    await write(join(root, 'AGENTS.md'), 'root rules');
    const nested = join(root, 'pkg');
    await mkdir(nested, { recursive: true });
    await write(join(nested, 'AGENTS.md'), 'pkg rules');

    const b = await loadInstructions({ cwd: nested, config: cfg() });
    expect(b.text).toBe('user rules\n\nroot rules\n\npkg rules');
    expect(b.files).toEqual([
      join(userDir, 'AGENTS.md'),
      join(root, 'AGENTS.md'),
      join(nested, 'AGENTS.md'),
    ]);
  });

  test('includes imported files in the file list', async () => {
    await write(join(root, 'AGENTS.md'), 'top\n@docs/extra.md');
    await write(join(root, 'docs', 'extra.md'), 'imported');
    const b = await loadInstructions({ cwd: root, config: cfg() });
    expect(b.text).toBe('top\nimported');
    expect(b.files).toEqual([join(root, 'AGENTS.md'), join(root, 'docs', 'extra.md')]);
  });

  test('excludes URL-fetched documents from the file list', async () => {
    await write(join(root, 'extra.md'), 'configured');
    const b = await loadInstructions({
      cwd: root,
      config: cfg(['extra.md', 'http://127.0.0.1:1/x.md']),
    });
    expect(b.text).toBe('configured');
    expect(b.files).toEqual([join(root, 'extra.md')]);
  });

  test('legacy loadInstructionDocs matches document list', async () => {
    await write(join(root, 'AGENTS.md'), 'agents');
    expect(await loadInstructionDocs(root, cfg())).toEqual(['agents']);
  });
});
