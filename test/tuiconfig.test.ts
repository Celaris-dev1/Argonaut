// tuiconfig: loads <config>/tui.jsonc with defaults and type filtering.
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTuiConfig } from '../src/tui/tuiconfig.ts';
import { ArgoError, Codes } from '../src/core/errors.ts';

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-tuiconfig-'));
  env = { ARGO_CONFIG_HOME: dir };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeTui(text: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tui.jsonc'), text);
}

describe('loadTuiConfig', () => {
  test('a missing file gives empty defaults', async () => {
    expect(await loadTuiConfig(env)).toEqual({});
  });

  test('reads documented settings, comments and trailing commas included', async () => {
    await writeTui(`{
      // theme and input
      "theme": "dark",
      "mouse": false,
      "scroll": { "speed": 3 },
      "diffs": "split",
      "notifications": true,
      "sidebar": false,
      "keybinds": { "palette": "ctrl+p", "undo": ["ctrl+z", "ctrl+x u"] },
    }`);
    expect(await loadTuiConfig(env)).toEqual({
      theme: 'dark',
      mouse: false,
      scroll: { speed: 3 },
      diffs: 'split',
      notifications: true,
      sidebar: false,
      keybinds: { palette: 'ctrl+p', undo: ['ctrl+z', 'ctrl+x u'] },
    });
  });

  test('ignores unknown keys and wrongly typed values', async () => {
    await writeTui(`{
      "theme": 7,
      "mouse": "yes",
      "diffs": "diagonal",
      "scroll": { "speed": "fast" },
      "keybinds": { "palette": 3, "quit": ["ctrl+q"], "bad": ["ok", 1] },
      "unknown": true
    }`);
    expect(await loadTuiConfig(env)).toEqual({ keybinds: { quit: ['ctrl+q'] } });
  });

  test('a top-level value that is not an object gives defaults', async () => {
    await writeTui('["not", "an", "object"]');
    expect(await loadTuiConfig(env)).toEqual({});
  });

  test('invalid JSONC throws config.invalid', async () => {
    await writeTui('{ "theme": ');
    const err = await loadTuiConfig(env).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe(Codes.ConfigInvalid);
  });
});
