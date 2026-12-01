import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';

/**
 * Resolved on-disk locations used by Argonaut.
 *
 * - `data`   durable state (sessions db, snapshots, blobs)
 * - `config` user configuration files
 * - `cache`  disposable caches (model lists, downloads)
 * - `log`    log files
 * - `db`     absolute path to the sqlite database file
 */
export interface ArgoPaths {
  data: string;
  config: string;
  cache: string;
  log: string;
  db: string;
}

const APP_DIR = 'argonaut';
const DB_FILE = 'argonaut.db';

/** Treat empty / whitespace-only env values as unset. */
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Resolve a possibly-relative override against the current working directory. */
function toAbsolute(value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(process.cwd(), value);
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return (
    envValue(env, 'HOME') ??
    envValue(env, 'USERPROFILE') ??
    envValue(env, 'HOMEDRIVE') ??
    homedir()
  );
}

function isWindows(env: NodeJS.ProcessEnv): boolean {
  // `process.platform` is authoritative; env sniffing keeps tests portable.
  if (process.platform === 'win32') return true;
  return envValue(env, 'OS') === 'Windows_NT' && envValue(env, 'HOME') === undefined;
}

/**
 * Compute the Argonaut paths for the given environment.
 *
 * Precedence for each location:
 *   1. explicit `ARGO_*_HOME` override
 *   2. `ARGO_HOME` base directory (appended with the location name)
 *   3. XDG base directory (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`, ...)
 *   4. platform default (`~/.local/share`, `~/.config`, `~/.cache`, `~/.local/state`)
 *
 * The database path additionally honours `ARGO_DB_PATH` and defaults to
 * `<data>/argonaut.db`.
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): ArgoPaths {
  const home = homeDir(env);
  const win = isWindows(env);
  const argoHome = envValue(env, 'ARGO_HOME');

  const localAppData = envValue(env, 'LOCALAPPDATA') ?? join(home, 'AppData', 'Local');
  const roamingAppData = envValue(env, 'APPDATA') ?? join(home, 'AppData', 'Roaming');

  const defaultData = win ? join(localAppData, APP_DIR) : join(home, '.local', 'share', APP_DIR);
  const defaultConfig = win ? join(roamingAppData, APP_DIR) : join(home, '.config', APP_DIR);
  const defaultCache = win ? join(localAppData, APP_DIR, 'cache') : join(home, '.cache', APP_DIR);
  const defaultLog = win ? join(localAppData, APP_DIR, 'log') : join(home, '.local', 'state', APP_DIR, 'log');

  const data = toAbsolute(
    envValue(env, 'ARGO_DATA_HOME') ??
      (argoHome ? join(argoHome, 'data') : undefined) ??
      envValue(env, 'XDG_DATA_HOME') ??
      defaultData,
  );

  const config = toAbsolute(
    envValue(env, 'ARGO_CONFIG_HOME') ??
      (argoHome ? join(argoHome, 'config') : undefined) ??
      envValue(env, 'XDG_CONFIG_HOME') ??
      defaultConfig,
  );

  const cache = toAbsolute(
    envValue(env, 'ARGO_CACHE_HOME') ??
      (argoHome ? join(argoHome, 'cache') : undefined) ??
      envValue(env, 'XDG_CACHE_HOME') ??
      defaultCache,
  );

  const log = toAbsolute(
    envValue(env, 'ARGO_LOG_HOME') ??
      (argoHome ? join(argoHome, 'log') : undefined) ??
      envValue(env, 'XDG_STATE_HOME') ??
      defaultLog,
  );

  const db = toAbsolute(envValue(env, 'ARGO_DB_PATH') ?? join(data, DB_FILE));

  return { data, config, cache, log, db };
}

/**
 * Create every directory referenced by `p` (including the parent of the
 * database file). Idempotent; safe to call concurrently.
 */
export async function ensureDirs(p: ArgoPaths): Promise<void> {
  const dirs = new Set<string>([p.data, p.config, p.cache, p.log, dirname(p.db)]);
  await Promise.all(
    [...dirs].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
  );
}
