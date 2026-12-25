import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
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

/** A path with forward slashes, the one form used in rules and in what the model sees. */
export function toSlashes(path: string): string {
  return process.platform === 'win32' ? path.replace(/\\/g, '/') : path;
}

/** Treat empty / whitespace-only env values as unset. */
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Windows detection. The platform is authoritative; the `OS` sniff keeps
 * behaviour faithful when a caller injects a Windows-shaped environment.
 */
function isWindows(env: NodeJS.ProcessEnv, platform: string): boolean {
  if (platform === 'win32') return true;
  return envValue(env, 'OS') === 'Windows_NT';
}

/** Path flavour matching the detected platform, so joins stay consistent. */
type PathImpl = typeof posix;

function pathImpl(win: boolean): PathImpl {
  return win ? (win32 as unknown as PathImpl) : posix;
}

function homeDir(env: NodeJS.ProcessEnv, win: boolean): string {
  const explicit = envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE');
  if (explicit) return explicit;

  // Windows splits the home directory across HOMEDRIVE + HOMEPATH; either one
  // alone is not a usable directory.
  if (win) {
    const drive = envValue(env, 'HOMEDRIVE');
    const homePath = envValue(env, 'HOMEPATH');
    if (drive && homePath) return `${drive}${homePath}`;
  }

  return homedir();
}

/** Expand a leading `~` against the resolved home directory. */
function expandHome(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return home + value.slice(1);
  return value;
}

/** Resolve a possibly-relative override against the current working directory. */
function toAbsolute(value: string, p: PathImpl): string {
  return p.isAbsolute(value) ? p.normalize(value) : p.resolve(process.cwd(), value);
}

/**
 * Read an XDG base directory. Per the XDG Base Directory spec a relative value
 * is invalid and must be ignored, so callers fall through to the default.
 */
function xdgValue(env: NodeJS.ProcessEnv, key: string, p: PathImpl): string | undefined {
  const value = envValue(env, key);
  if (value === undefined) return undefined;
  return p.isAbsolute(value) ? value : undefined;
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
export function resolvePaths(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): ArgoPaths {
  const win = isWindows(env, platform);
  const p = pathImpl(win);
  const home = homeDir(env, win);
  const argoHome = envValue(env, 'ARGO_HOME');

  const localAppData = envValue(env, 'LOCALAPPDATA') ?? p.join(home, 'AppData', 'Local');
  const roamingAppData = envValue(env, 'APPDATA') ?? p.join(home, 'AppData', 'Roaming');

  const defaultData = win ? p.join(localAppData, APP_DIR) : p.join(home, '.local', 'share', APP_DIR);
  const defaultConfig = win ? p.join(roamingAppData, APP_DIR) : p.join(home, '.config', APP_DIR);
  const defaultCache = win ? p.join(localAppData, APP_DIR, 'cache') : p.join(home, '.cache', APP_DIR);
  const defaultLog = win
    ? p.join(localAppData, APP_DIR, 'log')
    : p.join(home, '.local', 'state', APP_DIR, 'log');

  /** Resolve one location through the precedence chain. */
  const pick = (overrideKey: string, argoSub: string, xdgKey: string, fallback: string): string => {
    const override = envValue(env, overrideKey);
    if (override !== undefined) return toAbsolute(expandHome(override, home), p);

    if (argoHome !== undefined) {
      return toAbsolute(p.join(expandHome(argoHome, home), argoSub), p);
    }

    const xdg = xdgValue(env, xdgKey, p);
    if (xdg !== undefined) return toAbsolute(p.join(xdg, APP_DIR), p);

    return toAbsolute(fallback, p);
  };

  const data = pick('ARGO_DATA_HOME', 'data', 'XDG_DATA_HOME', defaultData);
  const config = pick('ARGO_CONFIG_HOME', 'config', 'XDG_CONFIG_HOME', defaultConfig);
  const cache = pick('ARGO_CACHE_HOME', 'cache', 'XDG_CACHE_HOME', defaultCache);

  // Logs live under the state directory; `XDG_STATE_HOME` maps to `<state>/argonaut/log`.
  const logOverride = envValue(env, 'ARGO_LOG_HOME');
  let log: string;
  if (logOverride !== undefined) {
    log = toAbsolute(expandHome(logOverride, home), p);
  } else if (argoHome !== undefined) {
    log = toAbsolute(p.join(expandHome(argoHome, home), 'log'), p);
  } else {
    const xdgState = xdgValue(env, 'XDG_STATE_HOME', p);
    log = toAbsolute(xdgState !== undefined ? p.join(xdgState, APP_DIR, 'log') : defaultLog, p);
  }

  const dbOverride = envValue(env, 'ARGO_DB_PATH');
  const db = toAbsolute(
    dbOverride !== undefined ? expandHome(dbOverride, home) : p.join(data, DB_FILE),
    p,
  );

  return { data, config, cache, log, db };
}

/**
 * Create every directory referenced by `p` (including the parent of the
 * database file). Idempotent; safe to call concurrently.
 */
export async function ensureDirs(p: ArgoPaths): Promise<void> {
  // Pick the dirname flavour from the paths themselves so Windows-shaped paths
  // are handled even when running on a posix host (and vice versa).
  const impl = pathImpl(isWindows(process.env, process.platform) || /^[A-Za-z]:[\\/]/.test(p.db));
  const dirs = new Set<string>([p.data, p.config, p.cache, p.log, impl.dirname(p.db)]);
  await Promise.all(
    [...dirs].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
  );
}
