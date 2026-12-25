import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ArgoError, Codes } from './errors';
import type { AgentConfig, PermissionRule } from '../config/schema';
import type { LoadedConfig } from '../config/loader';

/** Where an agent definition came from. Precedence: builtin < user < project. */
export type AgentSource = 'builtin' | 'project' | 'user';

/**
 * Wave-2 agent shape: a full `AgentConfig` plus provenance and, for markdown
 * definitions, the markdown body (used as the agent's system prompt).
 */
export interface LoadedAgent extends AgentConfig {
  name: string;
  body?: string;
  source: AgentSource;
}

/** Wave-1 alias kept for backwards compatibility with existing call sites. */
export interface ResolvedAgent extends LoadedAgent {
  builtin?: boolean;
}

/** Built-in agents shipped with Argonaut. */
const BUILTINS: ResolvedAgent[] = [
  {
    name: 'build',
    description: 'Primary agent that writes code, runs commands and edits files.',
    mode: 'primary',
    tools: ['*'],
    steps: 200,
    color: 'blue',
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'plan',
    description: 'Read-only planning agent. Explores the codebase and proposes a plan.',
    mode: 'primary',
    tools: ['read', 'glob', 'grep', 'webfetch', 'websearch', 'todo', 'question'],
    steps: 60,
    color: 'magenta',
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'general',
    description: 'General purpose agent, usable as a subagent for delegated work.',
    mode: 'all',
    tools: ['*'],
    steps: 100,
    color: 'green',
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'explore',
    description: 'Fast read-only exploration agent for locating code.',
    mode: 'subagent',
    tools: ['read', 'glob', 'grep'],
    steps: 40,
    color: 'cyan',
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'compaction',
    description: 'Hidden agent that summarizes conversation history during compaction.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'title',
    description: 'Hidden agent that generates short session titles.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'summary',
    description: 'Hidden agent that generates session summaries.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'review',
    description: 'Reviews changes for bugs and risks without editing files.',
    mode: 'all',
    tools: ['read', 'glob', 'grep', 'shell', 'todo', 'question'],
    steps: 80,
    color: 'yellow',
    source: 'builtin',
    builtin: true,
  },
  {
    name: 'fix',
    description: 'Finds the cause of a failure, fixes it and checks the result.',
    mode: 'all',
    tools: ['*'],
    steps: 150,
    color: 'red',
    source: 'builtin',
    builtin: true,
  },
];

/** What the built-in agents are told about their role, by name. */
const ROLES: Record<string, string> = {
  plan: `Work out how to do what the user asks, without changing anything. Read the code that matters until you know, rather than guess, how it works. Ask when a choice is really the user's.
End with a plan another engineer could follow: the goal in a sentence, the steps in order with the files and functions each one touches, how to check the result, and anything risky or undecided. Leave out steps that are obvious.`,
  explore: `Find what you were asked about and report it; do not change anything. Search broadly first, then read the parts that matter. Run independent searches in one step.
Your answer goes to another agent that cannot see what you read. Give the conclusion first, then the evidence as path:line references with the few lines of code that matter. Say what you looked for and did not find.`,
  general: `You were given one self-contained task. Do all of it, check it, and nothing beyond it.
Your answer goes to another agent that cannot see your work. Report what you did, which files changed, how you checked it, and anything that is unfinished or uncertain.`,
  review: `Review changes for problems that matter: bugs, security holes, lost data, broken callers, missing error handling, tests that do not test. Do not change files.
See the change with git diff (against the base branch if the work is committed), then read the surrounding code and the callers. Check each suspicion against the code before you report it, and drop the ones you cannot support.
List findings by severity. For each: path:line, what goes wrong and with what input, and the fix. Leave out style and praise. If there is nothing wrong, say so in one line.`,
  fix: `Find the cause of a failure and fix it. Reproduce it first. Follow it to its origin rather than hiding the symptom, make the smallest change that fixes the cause, and run the failing check again along with its neighbours.
Never make a check pass by weakening or skipping it. Report the cause, the fix, and the result of the checks.`,
};

const MD_EXT = '.md';
const JSON_EXT = '.json';

/** Guard against symlink cycles when walking agent directories. */
const MAX_WALK_DEPTH = 16;

// ---------------------------------------------------------------------------
// Frontmatter parsing
// ---------------------------------------------------------------------------

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

function parseScalar(raw: string): unknown {
  const v = raw.trim();
  if (v === '') return '';
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^-?\d*\.\d+$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((s) => parseScalar(s));
  }
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Minimal YAML-ish frontmatter parser. Supports `key: value` scalars, quoted
 * strings, inline arrays (`[a, b]`), block arrays (`- item`), block arrays of
 * maps (`- action: x` / `  pattern: y`) and one level of nested maps. Anything
 * it cannot understand is skipped rather than throwing, so a malformed agent
 * file never breaks the registry.
 */
function parseFrontmatter(raw: string): Frontmatter {
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return { data: {}, body: text };
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: text };
  const body = lines.slice(end + 1).join('\n');
  const data: Record<string, unknown> = {};

  let key: string | null = null;
  let list: unknown[] | null = null;
  let map: Record<string, unknown> | null = null;
  let item: Record<string, unknown> | null = null;

  const flush = (): void => {
    if (key === null) return;
    if (list) data[key] = list;
    else if (map) data[key] = map;
    list = null;
    map = null;
    item = null;
  };

  const indentOf = (s: string): number => s.length - s.trimStart().length;

  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();

    if (indent === 0) {
      flush();
      const idx = trimmed.indexOf(':');
      if (idx === -1) {
        key = null;
        continue;
      }
      key = trimmed.slice(0, idx).trim();
      const rest = trimmed.slice(idx + 1).trim();
      if (rest !== '') {
        data[key] = parseScalar(rest);
        key = null;
        continue;
      }
      // Empty value: decide from the next meaningful line whether this is a
      // block list, a nested map, or just an empty value.
      let j = i + 1;
      while (j < end && !lines[j]!.trim()) j++;
      const next = j < end ? lines[j]! : undefined;
      if (next !== undefined && indentOf(next) > 0 && next.trim().startsWith('-')) list = [];
      else if (next !== undefined && indentOf(next) > 0) map = {};
      else {
        data[key] = undefined;
        key = null;
      }
      continue;
    }

    if (key === null) continue;

    if (trimmed.startsWith('-')) {
      if (!list) list = [];
      const rest = trimmed.slice(1).trim();
      const idx = rest.indexOf(':');
      if (idx !== -1) {
        item = {};
        const k = rest.slice(0, idx).trim();
        const v = rest.slice(idx + 1).trim();
        item[k] = parseScalar(v);
        list.push(item);
      } else {
        item = null;
        list.push(parseScalar(rest));
      }
      continue;
    }

    const idx = trimmed.indexOf(':');
    if (idx === -1) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (item) {
      item[k] = parseScalar(v);
    } else {
      if (!map) map = {};
      map[k] = parseScalar(v);
    }
  }
  flush();
  return { data, body };
}

// ---------------------------------------------------------------------------
// Coercion helpers
// ---------------------------------------------------------------------------

/**
 * Normalise a tool list. An explicit empty array is preserved (it means "no
 * tools", as used by the hidden helper agents); only absent/invalid values
 * yield `undefined`.
 */
function asStringArray(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === 'string');
    // Preserve an explicitly empty list; drop arrays with no usable entries.
    if (out.length === 0 && v.length > 0) return undefined;
    return out;
  }
  if (typeof v === 'string') {
    const parts = v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length ? parts : undefined;
  }
  return undefined;
}

function asPermissionRules(v: unknown): PermissionRule[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PermissionRule[] = [];
  for (const entry of v) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const action = typeof rec.action === 'string' ? rec.action : undefined;
    const pattern = typeof rec.pattern === 'string' ? rec.pattern : undefined;
    const effect = rec.effect;
    if (!action || pattern === undefined) continue;
    if (effect !== 'allow' && effect !== 'ask' && effect !== 'deny') continue;
    out.push({ action, pattern, effect });
  }
  return out.length ? out : undefined;
}

function asMode(v: unknown): AgentConfig['mode'] | undefined {
  return v === 'primary' || v === 'subagent' || v === 'all' ? v : undefined;
}

function asSteps(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return n > 0 ? n : undefined;
  }
  return undefined;
}

/** Convert a raw frontmatter/JSON record into an AgentConfig. */
function toAgentConfig(raw: Record<string, unknown>): AgentConfig {
  const cfg: AgentConfig = {};
  if (typeof raw.description === 'string') cfg.description = raw.description;
  const mode = asMode(raw.mode);
  if (mode) cfg.mode = mode;
  if (typeof raw.model === 'string' && raw.model.trim()) cfg.model = raw.model.trim();
  const tools = asStringArray(raw.tools);
  if (tools) cfg.tools = tools;
  const disallowed = asStringArray(raw.disallowed_tools ?? raw.disallowedTools);
  if (disallowed) cfg.disallowed_tools = disallowed;
  const perms = asPermissionRules(raw.permissions);
  if (perms) cfg.permissions = perms;
  const steps = asSteps(raw.steps);
  if (steps !== undefined) cfg.steps = steps;
  if (typeof raw.color === 'string') cfg.color = raw.color;
  if (typeof raw.hidden === 'boolean') cfg.hidden = raw.hidden;
  if (typeof raw.background === 'boolean') cfg.background = raw.background;
  return cfg;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

interface AgentFile {
  name: string;
  path: string;
  kind: 'md' | 'json';
}

interface ParsedAgentFile {
  name: string;
  config: AgentConfig;
  body?: string;
}

/**
 * Recursively walk an agent directory collecting `*.md` / `*.json` files.
 * Nested directories become part of the agent name: `team/reviewer`.
 *
 * Entries are sorted so discovery is deterministic regardless of the order the
 * filesystem happens to return them in (this also fixes which of `x.md` /
 * `x.json` wins when both exist: `.md` sorts last and therefore overrides).
 */
function collectAgentFiles(root: string): AgentFile[] {
  const out: AgentFile[] = [];
  const walk = (dir: string, prefix: string[], depth: number): void => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    entries.sort();
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        walk(full, [...prefix, entry], depth + 1);
        continue;
      }
      let base: string | null = null;
      let kind: 'md' | 'json' | null = null;
      if (entry.endsWith(MD_EXT)) {
        base = entry.slice(0, -MD_EXT.length);
        kind = 'md';
      } else if (entry.endsWith(JSON_EXT)) {
        base = entry.slice(0, -JSON_EXT.length);
        kind = 'json';
      }
      if (!base || !kind) continue;
      out.push({ name: [...prefix, base].join('/'), path: full, kind });
    }
  };
  walk(root, [], 0);
  return out;
}

function readAgentFile(file: AgentFile): ParsedAgentFile | null {
  let raw: string;
  try {
    raw = readFileSync(file.path, 'utf8');
  } catch {
    return null;
  }
  if (file.kind === 'json') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return { name: file.name, config: toAgentConfig(parsed as Record<string, unknown>) };
    } catch {
      return null;
    }
  }
  const { data, body } = parseFrontmatter(raw);
  return { name: file.name, config: toAgentConfig(data), body };
}

function mergeAgent(base: ResolvedAgent, override: LoadedAgent): ResolvedAgent {
  const merged: ResolvedAgent = { ...base, ...override, name: base.name };
  if (base.builtin) merged.builtin = true;
  // An overriding definition without a body must not erase the base body.
  if (override.body === undefined && base.body !== undefined) merged.body = base.body;
  return merged;
}

/** Locale-independent, deterministic string ordering. */
function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// User directory resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the user-level agent directory: `$ARGO_CONFIG_HOME/agents`,
 * `$XDG_CONFIG_HOME/argonaut/agents` or `~/.config/argonaut/agents`.
 * Kept dependency-free (no import of `lib/paths`) so the module stays cheap to
 * load from any entry point.
 */
export function userAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ARGO_CONFIG_HOME?.trim();
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const base =
    override && override.length > 0
      ? override
      : xdg && xdg.length > 0
        ? join(xdg, 'argonaut')
        : join(home, '.config', 'argonaut');
  return join(base, 'agents');
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export class AgentRegistry {
  private readonly cfg: LoadedConfig;
  private readonly cwd: string;
  private agents: Map<string, ResolvedAgent> | null = null;

  constructor(cfg: LoadedConfig, cwd: string) {
    this.cfg = cfg;
    this.cwd = resolve(cwd);
  }

  /**
   * Resolve an agent by name. Unknown names fall back to `general` so a stale
   * `default_agent` or a typo in a subagent call never hard-fails a session.
   */
  resolve(name: string): ResolvedAgent {
    const agents = this.load();
    const direct = agents.get(name);
    if (direct) return direct;
    const fallback = agents.get('general');
    if (fallback) return fallback;
    throw new ArgoError(Codes.ConfigInvalid, `unknown agent: ${name}`);
  }

  /** All agents: built-ins in declaration order, then custom ones by name. */
  list(): ResolvedAgent[] {
    const agents = this.load();
    const order = new Map(BUILTINS.map((b, i) => [b.name, i]));
    return [...agents.values()].sort((a, b) => {
      const ai = order.get(a.name);
      const bi = order.get(b.name);
      if (ai !== undefined && bi !== undefined) return ai - bi;
      if (ai !== undefined) return -1;
      if (bi !== undefined) return 1;
      return compareNames(a.name, b.name);
    });
  }

  private load(): Map<string, ResolvedAgent> {
    if (this.agents) return this.agents;
    const map = new Map<string, ResolvedAgent>();
    for (const b of BUILTINS) map.set(b.name, ROLES[b.name] ? { ...b, body: ROLES[b.name] } : { ...b });

    // 1. Config-declared agents (lowest custom precedence, tagged `user`).
    const configured = this.cfg?.config?.agents;
    if (configured && typeof configured === 'object') {
      for (const [name, raw] of Object.entries(configured)) {
        if (!raw || typeof raw !== 'object') continue;
        const cfg = toAgentConfig(raw as Record<string, unknown>);
        const existing = map.get(name);
        if (existing) map.set(name, mergeAgent(existing, { ...cfg, name, source: 'user' }));
        else map.set(name, { ...cfg, name, source: 'user' });
      }
    }

    // 2. User-directory agents (`~/.config/argonaut/agents/**`).
    this.loadDir(userAgentsDir(), 'user', map);

    // 3. Project agents (`.argonaut/agents/**`), which win over everything.
    this.loadDir(join(this.cwd, '.argonaut', 'agents'), 'project', map);

    this.agents = map;
    return map;
  }

  /** Load agent files from `root`, merging over `map` with the given source. */
  private loadDir(root: string, source: AgentSource, map: Map<string, ResolvedAgent>): void {
    if (!existsSync(root)) return;
    for (const file of collectAgentFiles(root)) {
      const parsed = readAgentFile(file);
      if (!parsed) continue;
      const loaded: LoadedAgent = { ...parsed.config, name: file.name, source };
      if (parsed.body !== undefined) loaded.body = parsed.body;
      const existing = map.get(file.name);
      if (existing) map.set(file.name, mergeAgent(existing, loaded));
      else map.set(file.name, { ...loaded, builtin: undefined } as ResolvedAgent);
    }
  }
}

// ---------------------------------------------------------------------------
// Wave-2 functional API
// ---------------------------------------------------------------------------

/**
 * Load every agent visible from `cwd`: built-ins, config-declared agents,
 * user-directory agents and project `.argonaut/agents` — in ascending
 * precedence order, so later entries override earlier ones with the same name.
 *
 * Async per the wave-2 contract; the underlying discovery is synchronous and
 * cheap, so the promise resolves immediately.
 */
export async function loadAgents(cwd: string, config: LoadedConfig): Promise<LoadedAgent[]> {
  const registry = new AgentRegistry(config, cwd);
  return registry.list().map((a) => {
    const { builtin: _builtin, ...rest } = a;
    return rest as LoadedAgent;
  });
}
