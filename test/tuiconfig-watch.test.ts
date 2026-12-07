import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchTuiConfig } from '../src/tui/tuiconfig.ts';
import type { TuiConfig } from '../src/tui/tuiconfig.ts';

let dir: string;
let env: NodeJS.ProcessEnv;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-tuicfg-'));
  await mkdir(dir, { recursive: true });
  env = { ARGO_CONFIG_HOME: dir, HOME: dir };
  file = join(dir, 'tui.jsonc');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
}

describe('watchTuiConfig', () => {
  test('a saved change is delivered to the callback', async () => {
    await writeFile(file, '{"theme":"dark"}');
    const seen: TuiConfig[] = [];
    const stop = watchTuiConfig((cfg) => seen.push(cfg), env);
    await sleep(50);

    await writeFile(file, '{"theme":"light","mouse":false}');
    await until(() => seen.some((c) => c.theme === 'light'));
    stop();

    expect(seen.at(-1)?.theme).toBe('light');
    expect(seen.at(-1)?.mouse).toBe(false);
  });

  test('a file that fails to parse keeps the previous config (no callback)', async () => {
    await writeFile(file, '{"theme":"dark"}');
    const seen: TuiConfig[] = [];
    const stop = watchTuiConfig((cfg) => seen.push(cfg), env);
    await sleep(50);

    await writeFile(file, '{ not json');
    await sleep(500);
    stop();

    expect(seen).toHaveLength(0);
  });

  test('a file created after startup is picked up', async () => {
    const seen: TuiConfig[] = [];
    const stop = watchTuiConfig((cfg) => seen.push(cfg), env);
    await sleep(50);

    await writeFile(file, '{"sidebar":true}');
    await until(() => seen.length > 0);
    stop();

    expect(seen.at(-1)?.sidebar).toBe(true);
  });

  test('after stop, no further changes are delivered', async () => {
    await writeFile(file, '{"theme":"dark"}');
    const seen: TuiConfig[] = [];
    const stop = watchTuiConfig((cfg) => seen.push(cfg), env);
    await sleep(50);
    stop();

    await writeFile(file, '{"theme":"light"}');
    await sleep(400);
    expect(seen).toHaveLength(0);
  });

  test('a missing config directory yields a no-op stop', () => {
    const stop = watchTuiConfig(() => {}, { ARGO_CONFIG_HOME: join(dir, 'missing', 'deeper') });
    expect(() => stop()).not.toThrow();
  });
});
