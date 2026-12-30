import { realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Paths that must never be auto-written by the agent, even in `yolo` mode.
 *
 * The rules are intentionally conservative: a false positive only costs the
 * user one extra confirmation, while a false negative can silently rewrite
 * the very configuration that governs the agent (settings, hooks, shell rc).
 */

/** Basenames of shell startup / rc files that are considered protected. */
const SHELL_RC_BASENAMES = new Set<string>([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.bash_functions',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.zlogout',
  '.zsh_aliases',
  '.kshrc',
  '.cshrc',
  '.tcshrc',
  '.login',
  '.logout',
  '.inputrc',
  'config.fish',
]);

/** Directories whose immediate `hooks/` child is protected. */
const HOOK_PARENTS = new Set<string>(['.git', '.argonaut', '.claude', '.opencode']);

/** Names that only count as hook parents when nested under `.config/` or `/etc/`. */
const CONFIG_HOOK_PARENTS = new Set<string>(['argonaut', 'claude', 'opencode']);

/** Agent config directories whose `settings*` files are protected. */
const SETTINGS_DIRS = new Set<string>(['.argonaut', '.claude', '.opencode']);

/** `/etc` files that configure the login shell. */
const ETC_SHELL_FILES = new Set<string>([
  'profile',
  'bashrc',
  'bash.bashrc',
  'zshrc',
  'zsh.zshrc',
  'zshenv',
  'zsh.zshenv',
  'zprofile',
  'zsh.zprofile',
  'zlogin',
  'zsh.zlogin',
  'zlogout',
  'zsh.zlogout',
  'csh.cshrc',
  'csh.login',
  'csh.logout',
]);

/**
 * Split a path into normalized, lower-cased segments.
 *
 * Both separators are accepted, and a drive letter is left out, so Windows-style
 * inputs behave the same as POSIX ones, and `.` / `..` are collapsed before matching so that
 * `/repo/.git/../src/a.ts` is not mistaken for a protected path.
 */
function segmentsOf(input: string): string[] {
  const unified = input.replace(/\\/g, '/');
  const normalized = path.posix.normalize(unified);
  return normalized
    .split('/')
    .filter((s, i) => s.length > 0 && s !== '.' && !(i === 0 && /^[a-z]:$/i.test(s)))
    .map((s) => s.toLowerCase());
}

function endsWithSegments(segs: string[], tail: string[]): boolean {
  if (segs.length < tail.length) return false;
  const offset = segs.length - tail.length;
  for (let i = 0; i < tail.length; i++) {
    if (segs[offset + i] !== tail[i]) return false;
  }
  return true;
}

function isHooksPath(segs: string[]): boolean {
  for (let i = 1; i < segs.length; i++) {
    if (segs[i] !== 'hooks') continue;
    const parent = segs[i - 1];
    if (parent === undefined) continue;
    if (HOOK_PARENTS.has(parent)) return true;
    // `~/.config/<agent>/hooks/` and the managed `/etc/<agent>/hooks/`
    if (CONFIG_HOOK_PARENTS.has(parent)) {
      const grandparent = segs[i - 2];
      if (grandparent === '.config' || grandparent === 'etc') return true;
    }
  }
  return false;
}

function isSettingsPath(segs: string[]): boolean {
  for (let i = 0; i < segs.length - 1; i++) {
    const dir = segs[i];
    const next = segs[i + 1];
    if (dir === undefined || next === undefined) continue;
    if (!next.startsWith('settings')) continue;
    // `.argonaut/settings*`, `.claude/settings*`, `.opencode/settings*`
    if (SETTINGS_DIRS.has(dir)) return true;
    // `~/.config/<agent>/settings*` and the managed `/etc/<agent>/settings*`
    if (CONFIG_HOOK_PARENTS.has(dir)) {
      const grandparent = segs[i - 1];
      if (grandparent === '.config' || grandparent === 'etc') return true;
    }
  }
  return false;
}

function isShellRc(segs: string[]): boolean {
  const base = segs[segs.length - 1];
  if (base === undefined) return false;
  if (SHELL_RC_BASENAMES.has(base)) return true;

  // Fish: ~/.config/fish/config.fish and ~/.config/fish/conf.d/*.fish
  if (endsWithSegments(segs, ['.config', 'fish', 'config.fish'])) return true;
  if (segs.length >= 2 && segs[segs.length - 2] === 'conf.d' && base.endsWith('.fish')) {
    if (segs.includes('fish')) return true;
  }

  // System-wide shell configuration.
  if (segs[0] === 'etc') {
    if (ETC_SHELL_FILES.has(base)) return true;
    if (segs[1] === 'profile.d' && base.endsWith('.sh')) return true;
    if (segs[1] === 'fish' && (base === 'config.fish' || segs[2] === 'conf.d')) return true;
  }

  // PowerShell profiles (any casing, e.g. Microsoft.PowerShell_profile.ps1).
  // Match `profile.ps1` and `*_profile.ps1` only, so an unrelated
  // `myprofile.ps1` is not mistaken for a profile script.
  if (base === 'profile.ps1' || base.endsWith('_profile.ps1')) return true;

  return false;
}

/**
 * True when `absPath` points at a path the agent must never write without an
 * explicit user decision: `.git/`, `.argonaut/settings*`, hooks, shell rc
 * files and git config.
 */
export function isProtectedPath(absPath: string): boolean {
  if (typeof absPath !== 'string' || absPath.length === 0) return false;

  const segs = segmentsOf(absPath);
  if (segs.length === 0) return false;

  const base = segs[segs.length - 1];
  if (base === undefined) return false;

  // Anything inside a `.git` directory (including the directory itself).
  if (segs.includes('.git')) return true;

  // Git configuration.
  if (base === '.gitconfig' || base === '.gitmodules') return true;
  if (endsWithSegments(segs, ['.config', 'git', 'config'])) return true;

  // Agent settings.
  if (isSettingsPath(segs)) return true;

  // Hooks.
  if (isHooksPath(segs)) return true;

  // Shell startup files.
  if (isShellRc(segs)) return true;

  return false;
}

function comparable(p: string): string {
  // macOS and Windows filesystems are commonly case-insensitive; normalizing
  // here keeps the containment check consistent with what the OS will do.
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

function isInside(target: string, root: string): boolean {
  const rel = path.relative(comparable(root), comparable(target));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

/** Expand a leading `~` so `--add-dir ~/shared` behaves like the shell would. */
function expandTilde(p: string): string {
  if (p !== '~' && !p.startsWith('~/') && !p.startsWith('~\\')) return p;
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return p;
  return p === '~' ? home : path.join(home, p.slice(2));
}

/**
 * True when `absPath` lies outside both the project directory and every
 * explicitly allowed extra directory (`--add-dir`).
 */
export function isExternalPath(absPath: string, projectDir: string, addDirs: string[]): boolean {
  if (typeof absPath !== 'string' || absPath.length === 0) return false;

  const target = path.resolve(expandTilde(absPath));
  const roots: string[] = [];
  if (typeof projectDir === 'string' && projectDir.length > 0) {
    roots.push(path.resolve(expandTilde(projectDir)));
  }
  for (const dir of addDirs ?? []) {
    if (typeof dir === 'string' && dir.length > 0) roots.push(path.resolve(expandTilde(dir)));
  }

  for (const root of roots) {
    if (isInside(target, root)) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* reading without asking                                              */
/* ------------------------------------------------------------------ */

/**
 * Names of files that usually hold keys or passwords, as case-insensitive globs.
 * Shared by the permission check and by grep, which leaves them out of folder searches.
 */
export const SECRET_FILE_GLOBS = [
  '.env*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  '*.ppk',
  '*.tfstate',
  '*.tfstate.*',
  '*.tfvars',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.htpasswd',
  '.git-credentials',
  '.vault-token',
  'service-account*.json',
  'service_account*.json',
  // Data files only: `credentials.ts` is ordinary code.
  'credentials',
  ...['credentials', 'secret', 'secrets'].flatMap((name) =>
    ['json', 'yml', 'yaml', 'toml', 'ini', 'txt', 'csv', 'xml', 'properties'].map((ext) => `${name}.${ext}`),
  ),
];

/** Folders whose whole content counts as secret. */
export const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.azure', '.gcloud', '.password-store'];

/** Single files that can carry an access token although their folder is ordinary. */
export const SECRET_PATHS = ['.git/config', '.docker/config.json'];

const SECRET_FILE_PATTERNS = SECRET_FILE_GLOBS.map(
  (glob) => new RegExp('^' + glob.replace(/[.]/g, '\\.').replace(/[*]/g, '.*') + '$'),
);

/** True when a path looks like it holds keys or passwords. */
export function isSecretPath(input: string): boolean {
  const segs = segmentsOf(input);
  const base = segs[segs.length - 1];
  if (base === undefined) return false;
  if (segs.some((s) => SECRET_DIRS.includes(s))) return true;
  if (SECRET_PATHS.some((p) => endsWithSegments(segs, p.split('/')))) return true;
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

/** Follow symlinks; for a path that does not exist yet, follow its nearest existing parent. */
function realPath(p: string): string {
  const missing: string[] = [];
  let current = p;
  for (;;) {
    try {
      return path.join(realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * True when `target` may be read without asking: it really is inside the opened folder (or an
 * `--add-dir`) once `..` and symlinks are resolved, and it does not look like a secret.
 *
 * Opening the home folder, or anything above it, does not count as choosing a project.
 */
export function isFreelyReadable(target: string, projectDir: string, addDirs: string[]): boolean {
  const lexical = path.resolve(projectDir, expandTilde(target));
  const real = realPath(lexical);
  if (isSecretPath(lexical) || isSecretPath(real)) return false;
  const home = realPath(process.env.HOME || process.env.USERPROFILE || os.homedir());
  return [projectDir, ...addDirs].some((dir) => {
    const root = realPath(path.resolve(expandTilde(dir)));
    return !isInside(home, root) && isInside(real, root);
  });
}
