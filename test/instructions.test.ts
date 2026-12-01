import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstructions, loadInstructionsForSubtree } from '../src/core/instructions';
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
    expect(await loadInstructions(root, cfg())).toEqual([]);
  });

  test('loads AGENTS.md from ancestors root → cwd', async () => {
    const nested = join(root, 'a', 'b');
    await mkdir(nested, { recursive: true });
    await write(join(root, 'AGENTS.md'), 'root rules');
    await write(join(root, 'a', 'AGENTS.md'), 'a rules');
    await write(join(nested, 'AGENTS.md'), 'b rules');

    const docs = await loadInstructions(nested, cfg());
    expect(docs).toEqual(['root rules', 'a rules', 'b rules']);
  });

  test('falls back to CLAUDE.md when AGENTS.md is absent', async () => {
    await write(join(root, 'CLAUDE.md'), 'claude rules');
    expect(await loadInstructions(root, cfg())).toEqual(['claude rules']);
  });

  test('falls back to CLAUDE.md when AGENTS.md is empty', async () => {
    await write(join(root, 'AGENTS.md'), '');
    await write(join(root, 'CLAUDE.md'), 'claude rules');
    expect(await loadInstructions(root, cfg())).toEqual(['claude rules']);
  });

  test('prefers AGENTS.md over CLAUDE.md in the same directory', async () => {
    await write(join(root, 'AGENTS.md'), 'agents');
    await write(join(root, 'CLAUDE.md'), 'claude');
    expect(await loadInstructions(root, cfg())).toEqual(['agents']);
  });

  test('AGENTS.local.md overrides the tracked file', async () => {
    await write(join(root, 'AGENTS.md'), 'tracked');
    await write(join(root, 'AGENTS.local.md'), 'local');
    expect(await loadInstructions(root, cfg())).toEqual(['local']);
  });

  test('loads user-level rules before project rules', async () => {
    await write(join(userDir, 'AGENTS.md'), 'user rules');
    await write(join(root, 'AGENTS.md'), 'project rules');
    expect(await loadInstructions(root, cfg())).toEqual(['user rules', 'project rules']);
  });

  test('strips HTML comments', async () => {
    await write(join(root, 'AGENTS.md'), 'keep <!-- drop --> this\n<!--\nmulti\n-->\nend');
    const docs = await loadInstructions(root, cfg());
    expect(docs).toEqual(['keep  this\n\nend']);
  });

  test('inlines @path imports', async () => {
    await write(join(root, 'AGENTS.md'), 'top\n@docs/extra.md\nbottom');
    await write(join(root, 'docs', 'extra.md'), 'imported');
    expect(await loadInstructions(root, cfg())).toEqual(['top\nimported\nbottom']);
  });

  test('stops importing after four hops', async () => {
    await write(join(root, 'AGENTS.md'), '@a.md');
    await write(join(root, 'a.md'), '@b.md');
    await write(join(root, 'b.md'), '@c.md');
    await write(join(root, 'c.md'), '@d.md');
    await write(join(root, 'd.md'), '@e.md');
    await write(join(root, 'e.md'), 'deep');

    const docs = await loadInstructions(root, cfg());
    // root -> a (1) -> b (2) -> c (3) -> d (4); d's import of e is not followed.
    expect(docs).toEqual(['@e.md']);
  });

  test('is cycle safe', async () => {
    await write(join(root, 'AGENTS.md'), '@loop.md');
    await write(join(root, 'loop.md'), 'loop\n@AGENTS.md');
    expect(await loadInstructions(root, cfg())).toEqual(['loop']);
  });

  test('leaves non-file @ lines untouched', async () => {
    await write(join(root, 'AGENTS.md'), '@scope/pkg is a package');
    expect(await loadInstructions(root, cfg())).toEqual(['@scope/pkg is a package']);
  });

  test('loads configured files relative to cwd', async () => {
    await write(join(root, 'extra.md'), 'configured');
    expect(await loadInstructions(root, cfg(['extra.md']))).toEqual(['configured']);
  });

  test('expands configured globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    await write(join(root, 'rules', 'skip.txt'), 'nope');
    expect(await loadInstructions(root, cfg(['rules/*.md']))).toEqual(['one', 'two']);
  });

  test('expands character-class globs', async () => {
    await write(join(root, 'rules', 'a.md'), 'a');
    await write(join(root, 'rules', 'b.md'), 'b');
    await write(join(root, 'rules', 'c.md'), 'c');
    expect(await loadInstructions(root, cfg(['rules/[ab].md']))).toEqual(['a', 'b']);
    expect(await loadInstructions(root, cfg(['rules/[!b].md']))).toEqual(['a', 'c']);
  });

  test('expands parent-relative globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    const nested = join(root, 'sub');
    await mkdir(nested, { recursive: true });
    expect(await loadInstructions(nested, cfg(['../rules/*.md']))).toEqual(['one', 'two']);
  });

  test('expands absolute globs', async () => {
    await write(join(root, 'rules', 'one.md'), 'one');
    await write(join(root, 'rules', 'two.md'), 'two');
    expect(await loadInstructions(root, cfg([join(root, 'rules', '*.md')]))).toEqual(['one', 'two']);
  });

  test('ignores missing configured files', async () => {
    expect(await loadInstructions(root, cfg(['nope.md', 'nope/*.md']))).toEqual([]);
  });

  test('tolerates a malformed instructions value', async () => {
    const malformed = { config: { instructions: { a: 1 } }, layers: [], invalidKeys: [] } as unknown as LoadedConfig;
    expect(await loadInstructions(root, malformed)).toEqual([]);
  });

  test('reads file:// URLs', async () => {
    const target = join(root, 'remote.md');
    await write(target, 'from url');
    expect(await loadInstructions(root, cfg([`file://${target}`]))).toEqual(['from url']);
  });

  test('skips unreachable http URLs', async () => {
    expect(await loadInstructions(root, cfg(['http://127.0.0.1:1/x.md']))).toEqual([]);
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
