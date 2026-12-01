import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  configCommands,
  registerConfigCommands,
  readSettings,
  readTuiSettings,
  settingsPath,
  stripJsonc,
  tuiConfigPath,
  type SlashCommand,
  type SlashCtx,
} from '../src/tui/commands/config';

let home: string;
let cwd: string;
let savedEnv: NodeJS.ProcessEnv;

interface Harness {
  ctx: SlashCtx;
  out: string[];
  run(name: string, args?: string): Promise<void>;
}

function makeHarness(): Harness {
  const out: string[] = [];
  const ctx: SlashCtx = {
    app: {},
    client: {},
    cwd,
    print: (text: string) => out.push(text),
  };
  const byName = new Map<string, SlashCommand>(configCommands.map((c) => [c.name, c]));
  return {
    ctx,
    out,
    async run(name, args = '') {
      const cmd = byName.get(name);
      if (!cmd) throw new Error(`unknown command ${name}`);
      await cmd.run(args, ctx);
    },
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'argo-cfg-home-'));
  cwd = await mkdtemp(join(tmpdir(), 'argo-cfg-cwd-'));
  savedEnv = { ...process.env };
  process.env.ARGO_CONFIG_HOME = home;
  process.env.ARGO_DATA_HOME = join(home, 'data');
  process.env.ARGO_CACHE_HOME = join(home, 'cache');
  process.env.ARGO_LOG_HOME = join(home, 'log');
});

afterEach(async () => {
  process.env = savedEnv;
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

describe('registration', () => {
  test('exposes every §6 command', () => {
    const names = configCommands.map((c) => c.name).sort();
    expect(names).toEqual(
      ['add-dir', 'config', 'init', 'keybinds', 'memory', 'output-style', 'permissions', 'statusline', 'theme'].sort(),
    );
  });

  test('registerConfigCommands registers each command once', () => {
    const seen: string[] = [];
    registerConfigCommands({ register: (c) => seen.push(c.name) });
    expect(seen).toEqual(configCommands.map((c) => c.name));
  });

  test('every command has a description', () => {
    for (const c of configCommands) expect(c.description.length).toBeGreaterThan(0);
  });
});

describe('stripJsonc', () => {
  test('removes line and block comments and trailing commas', () => {
    const src = `{
      // a comment
      "a": 1, /* inline */
      "b": "http://example.com//not-a-comment",
      "c": [1, 2,],
    }`;
    expect(JSON.parse(stripJsonc(src))).toEqual({
      a: 1,
      b: 'http://example.com//not-a-comment',
      c: [1, 2],
    });
  });

  test('preserves escaped quotes inside strings', () => {
    const src = `{"a": "he said \\"hi\\" // ok"}`;
    expect(JSON.parse(stripJsonc(src))).toEqual({ a: 'he said "hi" // ok' });
  });
});

describe('/config', () => {
  test('sets a scalar value and persists it', async () => {
    const h = makeHarness();
    await h.run('config', 'model=anthropic/claude');
    expect(h.out).toEqual(['model=anthropic/claude']);
    expect(await readSettings()).toEqual({ model: 'anthropic/claude' });
  });

  test('parses booleans, numbers and JSON', async () => {
    const h = makeHarness();
    await h.run('config', 'telemetry=false');
    await h.run('config', 'compaction.keepTokens=4096');
    await h.run('config', 'experimental={"x":1}');
    expect(await readSettings()).toEqual({
      telemetry: false,
      compaction: { keepTokens: 4096 },
      experimental: { x: 1 },
    });
  });

  test('reads a single key', async () => {
    const h = makeHarness();
    await h.run('config', 'model=foo/bar');
    h.out.length = 0;
    await h.run('config', 'model');
    expect(h.out).toEqual(['model=foo/bar']);
  });

  test('reads an unset key as (unset)', async () => {
    const h = makeHarness();
    await h.run('config', 'nope');
    expect(h.out).toEqual(['nope=(unset)']);
  });

  test('lists all settings when called with no args', async () => {
    const h = makeHarness();
    await h.run('config', 'model=a/b');
    await h.run('config', 'compaction.keepTokens=10');
    h.out.length = 0;
    await h.run('config');
    expect(h.out.sort()).toEqual(['compaction.keepTokens=10', 'model=a/b']);
  });

  test('empty value unsets the key', async () => {
    const h = makeHarness();
    await h.run('config', 'model=a/b');
    await h.run('config', 'model=');
    expect(h.out.at(-1)).toBe('unset model');
    expect(await readSettings()).toEqual({});
  });

  test('writes to the resolved settings path', async () => {
    const h = makeHarness();
    await h.run('config', 'model=a/b');
    expect(settingsPath()).toBe(join(home, 'settings.json'));
    const raw = await readFile(settingsPath(), 'utf8');
    expect(JSON.parse(raw)).toEqual({ model: 'a/b' });
  });
});

describe('/permissions', () => {
  test('shows default mode and no rules', async () => {
    const h = makeHarness();
    await h.run('permissions');
    expect(h.out).toEqual(['mode: ask', 'rules: (none)']);
  });

  test('sets a valid mode', async () => {
    const h = makeHarness();
    await h.run('permissions', 'mode=accept-edits');
    expect(h.out).toEqual(['mode: accept-edits']);
    expect(await readSettings()).toEqual({ permissions: { mode: 'accept-edits' } });
  });

  test('rejects an unknown mode', async () => {
    const h = makeHarness();
    await h.run('permissions', 'mode=bogus');
    expect(h.out[0]).toContain('unknown mode');
    expect(await readSettings()).toEqual({});
  });

  test('adds and removes rules', async () => {
    const h = makeHarness();
    await h.run('permissions', 'add edit src/** allow');
    await h.run('permissions', 'add shell rm deny');
    expect(await readSettings()).toEqual({
      permissions: {
        rules: [
          { action: 'edit', pattern: 'src/**', effect: 'allow' },
          { action: 'shell', pattern: 'rm', effect: 'deny' },
        ],
      },
    });
    h.out.length = 0;
    await h.run('permissions', 'remove 0');
    expect(h.out).toEqual(['removed rule: allow edit src/**']);
    expect(await readSettings()).toEqual({
      permissions: { rules: [{ action: 'shell', pattern: 'rm', effect: 'deny' }] },
    });
  });

  test('rejects an invalid effect', async () => {
    const h = makeHarness();
    await h.run('permissions', 'add edit src/** maybe');
    expect(h.out[0]).toContain('unknown effect');
  });

  test('rejects an out-of-range remove index', async () => {
    const h = makeHarness();
    await h.run('permissions', 'remove 3');
    expect(h.out[0]).toContain('no rule at index');
  });
});

describe('/theme', () => {
  test('shows default then sets a theme in tui.jsonc', async () => {
    const h = makeHarness();
    await h.run('theme');
    expect(h.out).toEqual(['theme: (default)']);
    await h.run('theme', 'nord');
    expect(h.out.at(-1)).toBe('theme: nord');
    expect(await readTuiSettings()).toEqual({ theme: 'nord' });
    expect(tuiConfigPath()).toBe(join(home, 'tui.jsonc'));
  });
});

describe('/keybinds', () => {
  test('sets a single key and a comma-separated list', async () => {
    const h = makeHarness();
    await h.run('keybinds', 'palette=ctrl+p');
    await h.run('keybinds', 'rewind=ctrl+x u,alt+r');
    expect(await readTuiSettings()).toEqual({
      keybinds: { palette: 'ctrl+p', rewind: ['ctrl+x u', 'alt+r'] },
    });
  });

  test('lists overrides', async () => {
    const h = makeHarness();
    await h.run('keybinds', 'palette=ctrl+p');
    h.out.length = 0;
    await h.run('keybinds');
    expect(h.out).toEqual(['palette=ctrl+p']);
  });

  test('empty value unbinds', async () => {
    const h = makeHarness();
    await h.run('keybinds', 'palette=ctrl+p');
    await h.run('keybinds', 'palette=');
    expect(h.out.at(-1)).toBe('unbound palette');
    expect(await readTuiSettings()).toEqual({ keybinds: {} });
  });
});

describe('/init', () => {
  test('writes AGENTS.md into cwd', async () => {
    const h = makeHarness();
    await h.run('init');
    const body = await readFile(join(cwd, 'AGENTS.md'), 'utf8');
    expect(body).toContain('# AGENTS.md');
    expect(h.out[0]).toContain('wrote');
  });

  test('does not overwrite without --force', async () => {
    await writeFile(join(cwd, 'AGENTS.md'), 'custom', 'utf8');
    const h = makeHarness();
    await h.run('init');
    expect(h.out[0]).toContain('already exists');
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toBe('custom');
  });

  test('overwrites with --force', async () => {
    await writeFile(join(cwd, 'AGENTS.md'), 'custom', 'utf8');
    const h = makeHarness();
    await h.run('init', '--force');
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toContain('# AGENTS.md');
  });
});

describe('/memory', () => {
  test('adds, lists and clears notes', async () => {
    const h = makeHarness();
    await h.run('memory');
    expect(h.out).toEqual(['memory: (empty)']);
    await h.run('memory', 'add prefer tabs');
    await h.run('memory', 'add run tests offline');
    expect(await readSettings()).toEqual({ memory: ['prefer tabs', 'run tests offline'] });
    h.out.length = 0;
    await h.run('memory');
    expect(h.out).toEqual(['memory[0]: prefer tabs', 'memory[1]: run tests offline']);
    await h.run('memory', 'clear');
    expect(await readSettings()).toEqual({ memory: [] });
  });

  test('rejects add without text', async () => {
    const h = makeHarness();
    await h.run('memory', 'add');
    expect(h.out[0]).toContain('usage');
  });
});

describe('/add-dir', () => {
  test('adds an absolute directory and dedupes', async () => {
    const h = makeHarness();
    await h.run('add-dir', 'packages/core');
    const abs = join(cwd, 'packages/core');
    expect(h.out).toEqual([`added: ${abs}`]);
    await h.run('add-dir', abs);
    expect(h.out.at(-1)).toBe(`already added: ${abs}`);
    expect(await readSettings()).toEqual({ add_dirs: [abs] });
  });

  test('lists registered directories', async () => {
    const h = makeHarness();
    await h.run('add-dir', 'a');
    h.out.length = 0;
    await h.run('add-dir');
    expect(h.out).toEqual([join(cwd, 'a')]);
  });
});

describe('/statusline', () => {
  test('shows default, sets and clears', async () => {
    const h = makeHarness();
    await h.run('statusline');
    expect(h.out).toEqual(['statusline: (default)']);
    await h.run('statusline', '{model} {branch}');
    expect(await readSettings()).toEqual({ statusline: '{model} {branch}' });
    await h.run('statusline', 'off');
    expect(await readSettings()).toEqual({});
  });
});

describe('/output-style', () => {
  test('sets a valid style', async () => {
    const h = makeHarness();
    await h.run('output-style');
    expect(h.out).toEqual(['output-style: default']);
    await h.run('output-style', 'concise');
    expect(await readSettings()).toEqual({ output_style: 'concise' });
  });

  test('rejects an unknown style', async () => {
    const h = makeHarness();
    await h.run('output-style', 'verbose');
    expect(h.out[0]).toContain('unknown style');
    expect(await readSettings()).toEqual({});
  });
});
