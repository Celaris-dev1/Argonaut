import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { ArgoError, Codes } from './errors';
import type { AgentConfig, PermissionRule } from '../config/schema';
import type { LoadedConfig } from '../config/loader';

export interface ResolvedAgent extends AgentConfig {
  name: string;
  builtin?: boolean;
}

/** Built-in agents shipped with Argonaut. */
const BUILTINS: ResolvedAgent[] = [
  {
    name: 'build',
    description: 'Primary agent that writes code, runs commands and edits files.',
    mode: 'primary',
    tools: ['*'],
    steps: 50,
    color: 'blue',
    builtin: true,
  },
  {
    name: 'plan',
    description: 'Read-only planning agent. Explores the codebase and proposes a plan.',
    mode: 'primary',
    tools: ['read', 'glob', 'grep', 'webfetch', 'websearch', 'todo', 'question'],
    steps: 30,
    color: 'magenta',
    builtin: true,
  },
  {
    name: 'general',
    description: 'General purpose agent usable as a subagent for delegated work.',
    mode: 'all',
    tools: ['*'],
    steps: 40,
    color: 'green',
    builtin: true,
  },
  {
    name: 'explore',
    description: 'Fast read-only exploration agent for locating code.',
    mode: 'subagent',
    tools: ['read', 'glob', 'grep'],
    steps: 20,
    color: 'cyan',
    builtin: true,
  },
  {
    name: 'compaction',
    description: 'Hidden agent that summarizes conversation history during compaction.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    builtin: true,
  },
  {
    name: 'title',
    description: 'Hidden agent that generates short session titles.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    builtin: true,
  },
  {
    name: 'summary',
    description: 'Hidden agent that generates session summaries.',
    mode: 'subagent',
    tools: [],
    steps: 1,
    hidden: true,
    builtin: true,
  },
];

const AGENT_FILE_EXT = '.md';

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

/**
 * Minimal YAML-ish frontmatter parser. Supports `key: value` scalars,
 * quoted strings, inline arrays (`[a, b]`), block arrays (`- item`) and
 * nested one-level maps. Anything it cannot understand is ignored rather
 * than throwing, so a malformed agent file never breaks the registry.
 */
function parseFrontmatter(raw: string): Frontmatter {
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return { data: {}, body: text };
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: text };
  const body = lines.slice(end + 1).join('\n');
  const data: Record<string, unknown> = {};
  let currentKey: string | null = null;
  let currentList: unknown[] | null = null;
  let currentMap: Record<string, unknown> | null = null;

  const flush = () => {
    if (currentKey === null) return;
    if (currentList) data[currentKey] = currentList;
    else if (currentMap) data[currentKey] = currentMap;
    currentList = null;
    currentMap = null;
  };

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      flush();
      const idx = trimmed.indexOf(':');
      if (idx === -1) {
        currentKey = null;
        continue;
      }
      const key = trimmed.slice(0, idx).trim();
      const rest = trimmed.slice(idx + 1).trim();
      currentKey = key;
      if (rest === '') {
        // Value may be a block list or nested map on following lines.
        currentList = null;
        currentMap = null;
        // Peek next meaningful line to decide.
        let j = i + 1;
        while (j < end && !lines[j].trim()) j++;
        if (j < end && lines[j].trim().startsWith('-')) currentList = [];
        else if (j < end && (lines[j].length - lines[j].trimStart().length) > 0) currentMap = {};
        else data[key] = undefined;
      } else {
        data[key] = parseScalar(rest);
      }
      continue;
    }

    if (currentKey === null) continue;
    if (trimmed.startsWith('-')) {
      if (!currentList) currentList = [];
      currentList.push(parseScalar(trimmed.slice(1).trim()));
      continue;
    }
    const idx = trimmed.indexOf(':');
    if (idx !== -1) {
      if (!currentMap) currentMap = {};
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      currentMap[k] = parseScalar(v);
    }
  }
  flush();
  return { data, body };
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
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    return v.slice(1, -1);
  }
  return v;
}

function asStringArray(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === 'string');
    return out.length ? out : undefined;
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
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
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

/** Convert a raw frontmatter/JSON record into an AgentConfig. */
function toAgentConfig(raw: Record<string, unknown>): AgentConfig {
  const cfg: AgentConfig = {};
  if (typeof raw.description === 'string') cfg.description = raw.description;
  const mode = asMode(raw.mode);
  if (mode) cfg.mode = mode;
  if (typeof raw.model === 'string') cfg.model = raw.model;
  const tools = asStringArray(raw.tools);
  if (tools) cfg.tools = tools;
  const disallowed = asStringArray(raw.disallowed_tools ?? raw.disallowedTools);
  if (disallowed) cfg.disallowed_tools = disallowed;
  const perms = asPermissionRules(raw.permissions);
  if (perms) cfg.permissions = perms;
  const steps = raw.steps;
  if (typeof steps === 'number' && Number.isFinite(steps) && steps > 0) cfg.steps = Math.floor(steps);
  else if (typeof steps === 'string' && /^\d+$/.test(steps)) cfg.steps = Number(steps);
  if (typeof raw.color === 'string') cfg.color = raw.color;
  if (typeof raw.hidden === 'boolean') cfg.hidden = raw.hidden;
  if (typeof raw.background === 'boolean') cfg.background = raw.background;
  return cfg;
}

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {
    return [];
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Recursively walk `.argonaut/agents` collecting `*.md` files.
 * Nested directories become part of the agent name: `team/reviewer`.
 */
async function collectAgentFiles(root: string): Promise<Array<{ name: string; path: string }>> {
  const out: Array<{ name: string; path: string }> = [];
  async function walk(dir: string, prefix: string[]): Promise<void> {
    const entries = await readDirSafe(dir);
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      if (entry.endsWith('/')) {
        const seg = entry.slice(0, -1);
        await walk(join(dir, seg), [...prefix, seg]);
        continue;
      }
      if (!entry.endsWith(AGENT_FILE_EXT)) continue;
      const base = entry.slice(0, -AGENT_FILE_EXT.length);
      if (!base) continue;
      out.push({ name: [...prefix, base].join('/'), path: join(dir, entry) });
    }
  }
  await walk(root, []);
  return out;
}

function mergeAgent(base: ResolvedAgent, override: AgentConfig): ResolvedAgent {
  const merged: ResolvedAgent = { ...base, ...override, name: base.name };
  if (base.builtin) merged.builtin = true;
  return merged;
}

export class AgentRegistry {
  private readonly cfg: LoadedConfig;
  private readonly cwd: string;
  private agents: Map<string, ResolvedAgent> | null = null;

  constructor(cfg: LoadedConfig, cwd: string) {
    this.cfg = cfg;
    this.cwd = resolve(cwd);
  }

  /** Resolve an agent by name, falling back to `general` for unknown names. */
  resolve(name: string): ResolvedAgent {
    const agents = this.load();
    const direct = agents.get(name);
    if (direct) return direct;
    const fallback = agents.get('general');
    if (fallback) return fallback;
    // Should be unreachable: built-ins always include `general`.
    throw new ArgoError(Codes.ConfigInvalid, `unknown agent: ${name}`);
  }

  /** All agents, built-ins first, then custom ones sorted by name. */
  list(): ResolvedAgent[] {
    const agents = this.load();
    const builtinOrder = new Map(BUILTINS.map((b, i) => [b.name, i]));
    return [...agents.values()].sort((a, b) => {
      const ai = builtinOrder.get(a.name);
      const bi = builtinOrder.get(b.name);
      if (ai !== undefined && bi !== undefined) return ai - bi;
      if (ai !== undefined) return -1;
      if (bi !== undefined) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  private load(): Map<string, ResolvedAgent> {
    if (this.agents) return this.agents;
    const map = new Map<string, ResolvedAgent>();
    for (const b of BUILTINS) map.set(b.name, { ...b });

    // Config-declared agents (lowest custom precedence).
    const configured = this.cfg?.config?.agents;
    if (configured && typeof configured === 'object') {
      for (const [name, raw] of Object.entries(configured)) {
        if (!raw || typeof raw !== 'object') continue;
        const cfg = toAgentConfig(raw as Record<string, unknown>);
        const existing = map.get(name);
        if (existing) map.set(name, mergeAgent(existing, cfg));
        else map.set(name, { ...cfg, name });
      }
    }

    // File-declared agents, loaded synchronously from a pre-scanned cache.
    for (const [name, cfg] of this.fileAgents()) {
      const existing = map.get(name);
      if (existing) map.set(name, mergeAgent(existing, cfg));
      else map.set(name, { ...cfg, name });
    }

    this.agents = map;
    return map;
  }

  /**
   * Synchronously discover `.argonaut/agents/**/*.md` files. `resolve`/`list`
   * are synchronous per the contract, so we use a small sync scan here.
   */
  private fileAgents(): Array<[string, AgentConfig]> {
    const out: Array<[string, AgentConfig]> = [];
    const roots = [join(this.cwd, '.argonaut', 'agents')];
    for (const root of roots) {
      if (!existsSync(root)) continue;
      for (const file of syncCollect(root)) {
        try {
          const raw = readFileSyncUtf8(file.path);
          const { data } = parseFrontmatter(raw);
          const cfg = toAgentConfig(data);
          out.push([file.name, cfg]);
        } catch {
          // Ignore unreadable agent files.
        }
      }
    }
    return out;
  }
}

// --- synchronous helpers (kept separate so async helpers stay pure) ---

import { readdirSync, readFileSync, statSync } from 'node:fs';

function readFileSyncUtf8(path: string): string {
  return readFileSync(path, 'utf8');
}

function syncCollect(root: string): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const walk = (dir: string, prefix: string[]): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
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
        walk(full, [...prefix, entry]);
        continue;
      }
      if (!entry.endsWith(AGENT_FILE_EXT)) continue;
      const base = entry.slice(0, -AGENT_FILE_EXT.length);
      if (!base) continue;
      out.push({ name: [...prefix, base].join('/'), path: full });
    }
  };
  walk(root, []);
  return out;
}

// Keep unused async helpers referenced so tree-shaking/type-check stays honest.
void collectAgentFiles;
void isDirectory;
void sep;
