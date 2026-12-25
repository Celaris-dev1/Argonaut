import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureDirs, resolvePaths as pathsFor, type ArgoPaths } from '../src/lib/paths';

/** The Unix rules, on every system. A Windows-shaped environment still gets the Windows ones. */
const resolvePaths = (e: NodeJS.ProcessEnv): ArgoPaths => pathsFor(e, 'linux');

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  // Start from a clean slate so the host environment cannot leak in.
  return { ...overrides } as NodeJS.ProcessEnv;
}

describe('resolvePaths', () => {
  test('honours XDG base directories on posix', () => {
    const p = resolvePaths(
      env({
        HOME: '/home/tester',
        XDG_DATA_HOME: '/xdg/data',
        XDG_CONFIG_HOME: '/xdg/config',
        XDG_CACHE_HOME: '/xdg/cache',
        XDG_STATE_HOME: '/xdg/state',
      }),
    );
    expect(p.data).toBe('/xdg/data/argonaut');
    expect(p.config).toBe('/xdg/config/argonaut');
    expect(p.cache).toBe('/xdg/cache/argonaut');
    expect(p.log).toBe('/xdg/state/argonaut/log');
    expect(p.db).toBe('/xdg/data/argonaut/argonaut.db');
  });

  test('falls back to home-relative defaults when XDG vars are absent', () => {
    const p = resolvePaths(env({ HOME: '/home/tester' }));
    expect(p.data).toBe('/home/tester/.local/share/argonaut');
    expect(p.config).toBe('/home/tester/.config/argonaut');
    expect(p.cache).toBe('/home/tester/.cache/argonaut');
    expect(p.log).toBe('/home/tester/.local/state/argonaut/log');
    expect(p.db).toBe('/home/tester/.local/share/argonaut/argonaut.db');
  });

  test('ARGO_*_HOME overrides beat XDG vars', () => {
    const p = resolvePaths(
      env({
        HOME: '/home/tester',
        XDG_DATA_HOME: '/xdg/data',
        XDG_CONFIG_HOME: '/xdg/config',
        XDG_CACHE_HOME: '/xdg/cache',
        XDG_STATE_HOME: '/xdg/state',
        ARGO_DATA_HOME: '/custom/data',
        ARGO_CONFIG_HOME: '/custom/config',
        ARGO_CACHE_HOME: '/custom/cache',
        ARGO_LOG_HOME: '/custom/log',
      }),
    );
    expect(p.data).toBe('/custom/data');
    expect(p.config).toBe('/custom/config');
    expect(p.cache).toBe('/custom/cache');
    expect(p.log).toBe('/custom/log');
    expect(p.db).toBe('/custom/data/argonaut.db');
  });

  test('ARGO_HOME provides a base for every location', () => {
    const p = resolvePaths(
      env({
        HOME: '/home/tester',
        XDG_DATA_HOME: '/xdg/data',
        ARGO_HOME: '/srv/argo',
      }),
    );
    expect(p.data).toBe('/srv/argo/data');
    expect(p.config).toBe('/srv/argo/config');
    expect(p.cache).toBe('/srv/argo/cache');
    expect(p.log).toBe('/srv/argo/log');
    expect(p.db).toBe('/srv/argo/data/argonaut.db');
  });

  test('explicit ARGO_*_HOME wins over ARGO_HOME', () => {
    const p = resolvePaths(
      env({
        HOME: '/home/tester',
        ARGO_HOME: '/srv/argo',
        ARGO_DATA_HOME: '/explicit/data',
      }),
    );
    expect(p.data).toBe('/explicit/data');
    expect(p.config).toBe('/srv/argo/config');
  });

  test('ARGO_DB_PATH overrides the database location independently', () => {
    const p = resolvePaths(
      env({ HOME: '/home/tester', ARGO_DB_PATH: '/var/lib/argo/custom.db' }),
    );
    expect(p.db).toBe('/var/lib/argo/custom.db');
    expect(p.data).toBe('/home/tester/.local/share/argonaut');
  });

  test('relative overrides resolve against the working directory', () => {
    const p = pathsFor(env({ HOME: '/home/tester', ARGO_DATA_HOME: 'relative/data' }));
    expect(p.data).toBe(resolve(process.cwd(), 'relative/data'));
    expect(p.db).toBe(resolve(process.cwd(), 'relative/data', 'argonaut.db'));
  });

  test('empty and whitespace-only env values are ignored', () => {
    const p = resolvePaths(
      env({
        HOME: '/home/tester',
        XDG_DATA_HOME: '',
        ARGO_CONFIG_HOME: '   ',
        ARGO_HOME: '',
      }),
    );
    expect(p.data).toBe('/home/tester/.local/share/argonaut');
    expect(p.config).toBe('/home/tester/.config/argonaut');
  });

  test('expands a leading ~ in overrides against the home directory', () => {
    const p = resolvePaths(
      env({ HOME: '/home/tester', ARGO_DATA_HOME: '~/argo-data', ARGO_DB_PATH: '~/argo.db' }),
    );
    expect(p.data).toBe('/home/tester/argo-data');
    expect(p.db).toBe('/home/tester/argo.db');
  });

  test('ignores relative XDG base directories per the XDG spec', () => {
    const p = resolvePaths(env({ HOME: '/home/tester', XDG_DATA_HOME: 'relative/xdg' }));
    expect(p.data).toBe('/home/tester/.local/share/argonaut');
  });

  test('uses Windows defaults when the environment is Windows-shaped', () => {
    const p = resolvePaths(
      env({
        OS: 'Windows_NT',
        HOME: 'C:\\Users\\tester',
        LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
        APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
      }),
    );
    expect(p.data).toBe('C:\\Users\\tester\\AppData\\Local\\argonaut');
    expect(p.config).toBe('C:\\Users\\tester\\AppData\\Roaming\\argonaut');
    expect(p.cache).toBe('C:\\Users\\tester\\AppData\\Local\\argonaut\\cache');
    expect(p.log).toBe('C:\\Users\\tester\\AppData\\Local\\argonaut\\log');
    expect(p.db).toBe('C:\\Users\\tester\\AppData\\Local\\argonaut\\argonaut.db');
  });

  test('derives the home directory from HOMEDRIVE + HOMEPATH on Windows', () => {
    const p = resolvePaths(
      env({ OS: 'Windows_NT', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\tester' }),
    );
    expect(p.data).toBe('C:\\Users\\tester\\AppData\\Local\\argonaut');
  });

  test('returns absolute paths for every field', () => {
    const p = resolvePaths(env({ HOME: '/home/tester' }));
    for (const value of Object.values(p)) {
      expect(value.startsWith('/')).toBe(true);
    }
  });
});

describe('ensureDirs', () => {
  test('creates data, config, cache, log and the db parent directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'argo-paths-'));
    try {
      const p: ArgoPaths = {
        data: join(root, 'data'),
        config: join(root, 'config'),
        cache: join(root, 'cache'),
        log: join(root, 'log'),
        db: join(root, 'nested', 'db', 'argonaut.db'),
      };
      await ensureDirs(p);

      for (const dir of [p.data, p.config, p.cache, p.log, join(root, 'nested', 'db')]) {
        const s = await stat(dir);
        expect(s.isDirectory()).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('is idempotent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'argo-paths-'));
    try {
      const p = pathsFor(env({ HOME: root }));
      await ensureDirs(p);
      await ensureDirs(p);
      const s = await stat(p.data);
      expect(s.isDirectory()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('works with paths produced by resolvePaths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'argo-paths-'));
    try {
      const p = pathsFor(env({ HOME: root, ARGO_HOME: join(root, 'argo') }));
      await ensureDirs(p);
      expect((await stat(p.db.replace(/argonaut\.db$/, ''))).isDirectory()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
