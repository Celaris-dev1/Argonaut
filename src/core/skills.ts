/**
 * skills-loader — discover reusable skill packages.
 *
 * A skill is a directory containing a `SKILL.md` file: YAML-ish frontmatter
 * followed by a markdown body that gets injected into the model context when
 * the skill is invoked (see the `skill` tool).
 *
 * Layouts understood (first match wins, project before user):
 *
 *   <cwd>/.argonaut/skills/<name>/SKILL.md      native
 *   <cwd>/.claude/skills/<name>/SKILL.md        compat
 *   <cwd>/.opencode/skills/<name>/SKILL.md      compat
 *   <cwd>/.opencode/skill/<name>/SKILL.md       compat (singular)
 *   <config>/skills/<name>/SKILL.md             user level
 *   ~/.claude/skills/<name>/SKILL.md            user level compat
 *   ~/.opencode/skills/<name>/SKILL.md          user level compat
 *
 * A flat `<name>.md` file inside a skills root is also accepted (the skill
 * directory is then the root itself and no supporting files are listed).
 *
 * Wave-2 additions: `paths` and `disable-model-invocation` frontmatter keys,
 * plus `watchSkills()` for live reload when skill files change on disk.
 *
 * The module intentionally has no runtime imports from other Argonaut modules
 * so it can be exercised in isolation.
 */

import type { Dirent } from 'node:fs';
import { watch as fsWatch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface Skill {
  name: string;
  description?: string;
  whenToUse?: string;
  allowedTools?: string[];
  model?: string;
  contextFork?: boolean;
  userInvocable?: boolean;
  /**
   * Glob-ish path patterns (relative, posix separators) that scope the skill:
   * the skill is only auto-invoked when the conversation touches a matching
   * path. Empty/absent means "always eligible".
   */
  paths?: string[];
  /**
   * When true the model may not invoke the skill on its own; it is reachable
   * only through the user (slash command / explicit mention).
   */
  disableModelInvocation?: boolean;
  body: string;
  dir: string;
  /**
   * Relative paths (posix separators) of the files shipped next to `SKILL.md`
   * — references, scripts, templates. Sorted, hidden entries excluded.
   * Additive to the wave-1 contract shape; consumers may ignore it.
   */
  files?: string[];
}

const SKILL_FILE = 'SKILL.md';
const MAX_SUPPORTING_FILES = 200;
const MAX_SUPPORTING_DEPTH = 4;
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);

/* ------------------------------------------------------------------ */
/* frontmatter                                                         */
/* ------------------------------------------------------------------ */

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/** Map the many spellings of a frontmatter key onto the canonical one. */
function normalizeKey(key: string): string {
  const k = key.trim().toLowerCase().replace(/[\s_]+/g, '-');
  switch (k) {
    case 'when-to-use':
    case 'whentouse':
    case 'when':
      return 'whenToUse';
    case 'allowed-tools':
    case 'allowedtools':
    case 'tools':
      return 'allowedTools';
    case 'context-fork':
    case 'contextfork':
    case 'fork':
      return 'contextFork';
    case 'user-invocable':
    case 'userinvocable':
    case 'invocable':
      return 'userInvocable';
    case 'disable-model-invocation':
    case 'disablemodelinvocation':
    case 'no-model-invocation':
      return 'disableModelInvocation';
    case 'paths':
    case 'path':
    case 'globs':
    case 'glob':
      return 'paths';
    case 'name':
      return 'name';
    case 'description':
      return 'description';
    case 'model':
      return 'model';
    default:
      return key.trim();
  }
}

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

/**
 * Parse a leading `---` fenced block. Anything malformed (no closing fence,
 * no fence at all) degrades to "no frontmatter" so a broken header never
 * hides the skill body.
 */
function parseFrontmatter(raw: string): Frontmatter {
  const text = raw.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const first = lines[0];
  if (first === undefined || first.trim() !== '---') return { data: {}, body: text };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: text };

  const data: Record<string, unknown> = {};
  let listKey: string | null = null;

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const list = data[listKey];
      const value0 = item[1];
      if (Array.isArray(list) && value0 !== undefined) list.push(unquote(value0.trim()));
      continue;
    }

    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;

    const key = normalizeKey(kv[1]!);
    const value = kv[2]!.trim();

    if (/^[>|][+-]?$/.test(value)) {
      // YAML block scalar: indented lines that follow form the value.
      const parts: string[] = [];
      while (i + 1 < end) {
        const next = lines[i + 1]!;
        if (next.trim() !== '' && !/^\s/.test(next)) break;
        parts.push(next.trim());
        i++;
      }
      data[key] = parts.filter(Boolean).join(value.startsWith('>') ? ' ' : '\n');
      listKey = null;
      continue;
    }

    if (value === '') {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = value
        .slice(1, -1)
        .split(',')
        .map((s) => unquote(s.trim()))
        .filter((s) => s.length > 0);
      listKey = null;
    } else {
      data[key] = unquote(value);
      listKey = null;
    }
  }

  return { data, body: lines.slice(end + 1).join('\n') };
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

function asStringList(value: unknown): string[] | undefined {
  const split = (s: string): string[] =>
    s
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  if (Array.isArray(value)) {
    const out = value
      .filter((x): x is string => typeof x === 'string')
      .flatMap((x) => split(x));
    return out.length > 0 ? out : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const out = split(value);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === 'on' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === 'off' || s === '0') return false;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* discovery                                                           */
/* ------------------------------------------------------------------ */

function sanitizeName(name: string): string {
  return name
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/\s+/g, '-')
    .replace(/\/+/g, '-');
}

function cleanBody(body: string): string {
  return body.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

export function projectSkillDirs(root: string): string[] {
  return [
    join(root, '.argonaut', 'skills'),
    join(root, '.claude', 'skills'),
    join(root, '.opencode', 'skills'),
    join(root, '.opencode', 'skill'),
  ];
}

export function userSkillDirs(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.ARGONAUT_CONFIG_DIR;
  const xdg = env.XDG_CONFIG_HOME;
  const home = env.HOME && env.HOME.trim().length > 0 ? env.HOME : homedir();
  const base = explicit ?? (xdg ? join(xdg, 'argonaut') : join(home, '.config', 'argonaut'));

  const dirs = [join(base, 'skills')];
  if (!explicit) {
    dirs.push(join(home, '.claude', 'skills'));
    dirs.push(join(home, '.opencode', 'skills'));
    dirs.push(join(home, '.opencode', 'skill'));
  }
  return dirs;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/** Locate `SKILL.md` inside a skill directory, tolerating case differences. */
async function findSkillFile(dir: string): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries.filter((e) => e.isFile() || e.isSymbolicLink());
  const exact = files.find((e) => e.name === SKILL_FILE);
  if (exact) return join(dir, exact.name);
  const loose = files.find((e) => e.name.toLowerCase() === SKILL_FILE.toLowerCase());
  return loose ? join(dir, loose.name) : null;
}

/** Recursively list files shipped alongside `SKILL.md`. */
async function listSupportingFiles(dir: string, skillFile: string): Promise<string[]> {
  const out: string[] = [];

  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SUPPORTING_DEPTH || out.length >= MAX_SUPPORTING_FILES) return;

    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (out.length >= MAX_SUPPORTING_FILES) return;
      if (entry.name.startsWith('.')) continue;

      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full, rel, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (resolve(full) === resolve(skillFile)) continue;
        out.push(rel);
      }
    }
  };

  await walk(dir, '', 0);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

async function readSkill(
  dir: string,
  file: string,
  fallbackName: string,
  withSupportingFiles: boolean,
): Promise<Skill | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }

  const { data, body } = parseFrontmatter(raw);
  const declared = asString(data.name);
  const name = sanitizeName(declared ?? fallbackName);
  if (!name) return null;

  const skill: Skill = { name, body: cleanBody(body), dir };

  const description = asString(data.description);
  if (description) skill.description = description;

  const whenToUse = asString(data.whenToUse);
  if (whenToUse) skill.whenToUse = whenToUse;

  const allowedTools = asStringList(data.allowedTools);
  if (allowedTools) skill.allowedTools = allowedTools;

  const model = asString(data.model);
  if (model) skill.model = model;

  const contextFork = asBool(data.contextFork);
  if (contextFork !== undefined) skill.contextFork = contextFork;

  const userInvocable = asBool(data.userInvocable);
  if (userInvocable !== undefined) skill.userInvocable = userInvocable;

  const paths = asStringList(data.paths);
  if (paths) skill.paths = paths;

  const disableModelInvocation = asBool(data.disableModelInvocation);
  if (disableModelInvocation !== undefined) skill.disableModelInvocation = disableModelInvocation;

  if (withSupportingFiles) {
    const files = await listSupportingFiles(dir, file);
    if (files.length > 0) skill.files = files;
  }

  return skill;
}

/**
 * Load every skill visible from `cwd`.
 *
 * Project skills shadow user-level skills with the same name; within a level
 * the native `.argonaut` layout shadows the compat layouts. Results are sorted
 * by name so callers (and tests) see a stable order.
 */
export async function loadSkills(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Skill[]> {
  const root = resolve(cwd);
  const roots = [...projectSkillDirs(root), ...userSkillDirs(env)];

  const byName = new Map<string, Skill>();

  for (const skillsRoot of roots) {
    let entries: Dirent[];
    try {
      entries = await readdir(skillsRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;

      const full = join(skillsRoot, entry.name);
      let skill: Skill | null = null;

      if (entry.isDirectory() || (entry.isSymbolicLink() && (await isDirectory(full)))) {
        const file = await findSkillFile(full);
        if (!file) continue;
        skill = await readSkill(full, file, entry.name, true);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const stem = entry.name.slice(0, -3);
        if (stem.toLowerCase() === 'readme') continue;
        skill = await readSkill(skillsRoot, full, stem, false);
      }

      if (!skill) continue;
      if (byName.has(skill.name)) continue;
      byName.set(skill.name, skill);
    }
  }

  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/* ------------------------------------------------------------------ */
/* live reload                                                         */
/* ------------------------------------------------------------------ */

export interface SkillWatcher {
  /** Latest snapshot; refreshed after every change event. */
  current(): Skill[];
  /** Register a callback fired with the new snapshot after each reload. */
  onChange(cb: (skills: Skill[]) => void): () => void;
  close(): Promise<void>;
}

/**
 * Watch every skills root visible from `cwd` (and their parents, so roots
 * created later are picked up) and re-run `loadSkills` whenever something
 * changes underneath. Events are debounced so a burst of writes (editors,
 * `git checkout`) triggers a single reload.
 */
export async function watchSkills(
  cwd: string,
  opts?: { debounceMs?: number },
): Promise<SkillWatcher> {
  const root = resolve(cwd);
  const debounceMs = opts?.debounceMs ?? 100;
  const roots = [...projectSkillDirs(root), ...userSkillDirs(process.env)];

  const watchers = new Map<string, { close: () => void }>();
  const listeners = new Set<(skills: Skill[]) => void>();
  let snapshot = await loadSkills(root);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const schedule = (): void => {
    if (closed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void reload();
    }, debounceMs);
  };

  // Attach watchers before reading, so a change made during the read is
  // caught by the next event instead of being lost.
  const reload = async (): Promise<void> => {
    if (closed) return;
    await ensureWatchers();
    try {
      snapshot = await loadSkills(root);
    } catch {
      return; // keep the previous snapshot on transient fs errors
    }
    for (const cb of listeners) {
      try {
        cb(snapshot);
      } catch {
        /* listener errors must not break the watcher */
      }
    }
  };

  const ensureWatchers = async (): Promise<void> => {
    for (const [dir, recursive] of await watchTargets(roots)) {
      if (closed || watchers.has(dir)) continue;
      try {
        const w = fsWatch(dir, { persistent: false, recursive }, () => schedule());
        w.on('error', () => {});
        watchers.set(dir, { close: () => w.close() });
      } catch {
        /* directory vanished or the platform cannot watch it; retried on reload */
      }
    }
  };

  await ensureWatchers();

  return {
    current: () => snapshot,
    onChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    close: async () => {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      listeners.clear();
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}

/**
 * What to watch for each skills root: the root itself (recursively) when it
 * exists, otherwise its deepest existing ancestor (non-recursively) so that the
 * creation of the next path component is noticed. Maps dir -> recursive.
 */
async function watchTargets(roots: string[]): Promise<Map<string, boolean>> {
  const targets = new Map<string, boolean>();
  for (const r of roots) {
    let dir = r;
    while (!(await isDirectory(dir))) {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    targets.set(dir, (targets.get(dir) ?? false) || dir === r);
  }
  return targets;
}

