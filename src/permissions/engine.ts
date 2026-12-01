/**
 * permission-engine — §3 rule matching.
 *
 * Rule patterns use gitignore-like syntax for file targets:
 *   `~/`      home-relative
 *   `//`      filesystem-absolute
 *   `./`      project-relative (cwd)
 *   `!`       negation (only meaningful inside rule lists; handled by precedence scan)
 *   `*`       within a path segment; `**` across segments; trailing `/` = directory prefix
 *
 * Non-file actions use structured patterns:
 *   `shell(git push *)`, `webfetch(domain:*.example.com)`,
 *   `mcp(servername)`, `subagent(agentname)`, `skill(skillname)`
 *
 * Precedence: managed_denies (cannot be overridden) > explicit rules where
 * deny > ask > allow. Unmatched targets fall back to mode-aware defaults,
 * with `.env*` always defaulting to `ask` and protected paths never being
 * auto-allowed for write actions.
 */
import type { PermissionMode } from '../core/types';
import type { ArgoError } from '../core/errors';

// ---- Structural types matching the shared contract (kept local so this
// ---- module works before/without its sibling modules) ----

export interface PermissionRule {
  action: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
}

export interface LoadedConfigLike {
  config: {
    permissions?: {
      rules?: PermissionRule[];
      managed_denies?: PermissionRule[];
      mode?: PermissionMode;
      external_directory?: 'ask' | 'deny' | 'allow';
    };
    [k: string]: unknown;
  };
  layers: Array<{ path: string; managed: boolean }>;
  invalidKeys: Array<{ path: string; key: string; reason: string }>;
}

export interface PermissionRequest {
  id: string;
  action: string;
  pattern: string;
  detail: Record<string, unknown>;
  sessionId: string;
}

export type PermissionReply = 'once' | 'always' | 'reject';

export interface PermissionDecision {
  effect: 'allow' | 'ask' | 'deny';
  matchedRule?: PermissionRule;
  managed?: boolean;
}

function argoError(code: string, message: string): ArgoError {
  const e = new Error(message) as ArgoError;
  (e as unknown as { code: string }).code = code;
  e.name = 'ArgoError';
  return e;
}

// ---- Glob matching (gitignore-flavored) ----

/** Expand `~/` to the user's home directory. */
function expandHome(p: string): string {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return HOME + p.slice(1);
  return p;
}

const HOME = (typeof process !== 'undefined' && process.env.HOME) || (process.env.USERPROFILE ?? '~');

function globToRegex(glob: string): RegExp {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**` — crosses segment boundaries. `**/` also matches zero segments.
        if (glob[i + 2] === '/') {
          re += '(?:[^/]*/)*';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(c)) {
      re += '\\' + c;
      i += 1;
      continue;
    }
    re += c;
    i += 1;
  }
  return new RegExp('^' + re + '$');
}

/**
 * Match a gitignore-style pattern against an absolute path.
 * Supports `~/`, `//`, `./` anchors, `**`, `*`, `?`, trailing `/` (dir prefix).
 * `base` is the project dir used to resolve `./` and bare relative patterns.
 */
export function matchGlobPattern(pattern: string, absPath: string, base: string): boolean {
  let pat = pattern;
  let dirOnly = false;
  if (pat.endsWith('/')) {
    dirOnly = true;
    pat = pat.slice(0, -1);
  }

  let anchored: string;
  if (pat.startsWith('~/')) {
    anchored = expandHome(pat);
  } else if (pat.startsWith('//')) {
    anchored = pat.slice(1); // '//' anchor → absolute path; keep single leading '/'
  } else if (pat.startsWith('./')) {
    anchored = joinPath(base, pat.slice(2));
  } else if (pat.startsWith('/')) {
    anchored = joinPath(base, pat.slice(1));
  } else {
    // Bare relative pattern: matches at any depth (gitignore semantics),
    // but also match directly against the project-relative path.
    const rel = relativePath(base, absPath);
    if (rel !== null) {
      const rx = globToRegex(pat);
      if (rx.test(rel)) return true;
      // directory-prefix semantics for dirOnly patterns
      if (dirOnly && rel.startsWith(pat + '/')) return true;
    }
    // also allow matching against any path suffix segment-wise
    const rxAny = globToRegex('(?:[^/]*/)*' + pat);
    return rxAny.test(absPath) || (dirOnly && absPath.includes('/' + pat + '/'));
  }

  const target = dirOnly ? absPath : absPath;
  const rx = globToRegex(anchored + (dirOnly ? '/**' : ''));
  if (rx.test(target)) return true;
  if (dirOnly) {
    // pattern names a directory: match anything inside it
    return absPath.startsWith(anchored + '/');
  }
  return false;
}

function joinPath(base: string, rel: string): string {
  if (!rel) return base;
  return base.replace(/\/+$/, '') + '/' + rel.replace(/^\/+/, '');
}

function relativePath(base: string, abs: string): string | null {
  const b = base.replace(/\/+$/, '');
  if (abs === b) return '';
  if (abs.startsWith(b + '/')) return abs.slice(b.length + 1);
  return null;
}

/** Normalize a file target to an absolute path for matching. */
function toAbs(target: string, cwd: string): string {
  const t = expandHome(target);
  if (t.startsWith('/')) return t;
  return joinPath(cwd, t);
}

// ---- Structured (non-file) pattern matching ----

function matchStructuredPattern(pattern: string, action: string, target: string): boolean {
  const m = /^(\w+)\((.*)\)$/.exec(pattern.trim());
  if (!m) return false;
  const [, patAction, patBody] = m;
  if (patAction !== action) return false;

  if (action === 'webfetch') {
    // webfetch(domain:example.com) or webfetch(domain:*.example.com)
    const dm = /^domain:(.+)$/.exec(patBody);
    if (!dm) return pattern === `webfetch(${target})`;
    const domainPat = dm[1];
    // extract hostname from target URL
    let host = target;
    try {
      host = new URL(target).hostname;
    } catch {
      /* treat target as bare host */
    }
    if (domainPat.startsWith('*.')) {
      const suffix = domainPat.slice(1); // ".example.com"
      return host === domainPat.slice(2) || host.endsWith(suffix);
    }
    return host === domainPat;
  }

  // shell / mcp / subagent / skill: trailing `*` means prefix match
  if (patBody.endsWith(' *') || patBody.endsWith('*')) {
    const prefix = patBody.replace(/\s*\*$/, '');
    return target.startsWith(prefix);
  }
  return patBody === target;
}

// ---- Defaults & protected paths (minimal local copy of protected-paths) ----

const PROTECTED_SUFFIXES = [
  '/.git/',
  '/.gitconfig',
  '/.argonaut/settings.json',
  '/.argonaut/settings.local.json',
  '/.argonaut/settings.jsonc',
  '/.argonaut/settings.local.jsonc',
  '/.argonaut/hooks/',
  '/.bashrc',
  '/.zshrc',
  '/.profile',
];

export function isProtectedPath(absPath: string): boolean {
  const p = absPath.replace(/\/+$/, '');
  return PROTECTED_SUFFIXES.some((s) => p.endsWith(s.replace(/\/+$/, '')) || p.includes(s));
}

const WRITE_ACTIONS = new Set(['write', 'edit', 'multiedit', 'patch', 'shell']);
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'webfetch', 'todo', 'question']);

// ---- Engine ----

export class PermissionEngine {
  private rules: PermissionRule[];
  private managedDenies: PermissionRule[];
  private cwd: string;
  private projectConfigPath: string;

  constructor(cfg: LoadedConfigLike, cwd: string) {
    this.cwd = cwd.replace(/\/+$/, '') || '/';
    this.rules = cfg.config.permissions?.rules ?? [];
    this.managedDenies = cfg.config.permissions?.managed_denies ?? [];
    this.projectConfigPath = joinPath(this.cwd, '.argonaut/settings.local.json');
  }

  check(
    action: string,
    target: string,
    ctx: { mode: PermissionMode; toolName: string },
  ): PermissionDecision {
    // 1. managed_denies always win — cannot be overridden by anything.
    for (const rule of this.managedDenies) {
      if (rule.effect !== 'deny') continue;
      if (this.ruleMatches(rule, action, target)) {
        return { effect: 'deny', matchedRule: rule, managed: true };
      }
    }

    // 2. Explicit rules: deny > ask > allow.
    let best: PermissionDecision | undefined;
    const rank = { deny: 3, ask: 2, allow: 1 } as const;
    for (const rule of this.rules) {
      if (!this.ruleMatches(rule, action, target)) continue;
      const cand: PermissionDecision = { effect: rule.effect, matchedRule: rule };
      if (!best || rank[rule.effect] > rank[best.effect]) best = cand;
    }

    if (best) {
      // Protected paths are never auto-allowed for write actions.
      if (
        best.effect === 'allow' &&
        WRITE_ACTIONS.has(action) &&
        this.isPathAction(action) &&
        isProtectedPath(toAbs(target, this.cwd))
      ) {
        return { effect: 'ask', matchedRule: best.matchedRule };
      }
      return best;
    }

    // 3. Defaults.
    return this.defaultDecision(action, target, ctx);
  }

  private isPathAction(action: string): boolean {
    return ['write', 'edit', 'multiedit', 'patch', 'read'].includes(action);
  }

  private ruleMatches(rule: PermissionRule, action: string, target: string): boolean {
    // Action matching: exact, or `*` wildcard action.
    if (rule.action !== '*' && rule.action !== action) {
      // allow grouped actions like "edit*" prefix form
      if (!(rule.action.endsWith('*') && action.startsWith(rule.action.slice(0, -1)))) return false;
    }

    if (this.isPathAction(action)) {
      return matchGlobPattern(rule.pattern, toAbs(target, this.cwd), this.cwd);
    }
    return matchStructuredPattern(rule.pattern, action, target);
  }

  private defaultDecision(
    action: string,
    target: string,
    ctx: { mode: PermissionMode; toolName: string },
  ): PermissionDecision {
    // .env* files always default to ask for file actions.
    if (this.isPathAction(action)) {
      const abs = toAbs(target, this.cwd);
      const base = abs.split('/').pop() ?? '';
      if (base.startsWith('.env')) return { effect: 'ask' };

      // External directory handling.
      if (!abs.startsWith(this.cwd + '/') && abs !== this.cwd) {
        const ext = this.externalDirPolicy();
        if (ext) return { effect: ext };
      }

      if (ctx.mode === 'yolo' || ctx.mode === 'dont-ask') {
        if (WRITE_ACTIONS.has(action) && isProtectedPath(abs)) return { effect: 'ask' };
        return { effect: 'allow' };
      }
      if (ctx.mode === 'plan') {
        return READ_TOOLS.has(ctx.toolName) && !WRITE_ACTIONS.has(action)
          ? { effect: 'allow' }
          : { effect: 'deny' };
      }
      // accept-edits: file writes allowed, everything else asks.
      if (ctx.mode === 'accept-edits' && this.isPathAction(action) && action !== 'read') {
        if (isProtectedPath(abs)) return { effect: 'ask' };
        return { effect: 'allow' };
      }
      return { effect: 'ask' };
    }

    // Non-file actions.
    if (ctx.mode === 'yolo') return { effect: 'allow' };
    if (ctx.mode === 'plan') return { effect: 'deny' };
    if (ctx.mode === 'dont-ask') return { effect: 'allow' };
    return { effect: 'ask' };
  }

  private externalDirPolicy(): 'ask' | 'deny' | 'allow' | null {
    // Read from the raw config at check time is not possible (we snapshot in
    // the constructor), so expose policy via a settable field instead.
    return this.externalDir;
  }

  externalDir: 'ask' | 'deny' | 'allow' | null = null;

  /**
   * Persist a proposed rule to the project config file
   * (`.argonaut/settings.local.json`) under `permissions.rules`.
   */
  async recordAlways(rule: PermissionRule): Promise<void> {
    if (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny') {
      throw argoError('config.invalid', `invalid permission effect: ${rule.effect}`);
    }
    let doc: { permissions?: { rules?: PermissionRule[] } } = {};
    try {
      const text = await Bun.file(this.projectConfigPath).text();
      doc = JSON.parse(text);
    } catch {
      doc = {};
    }
    if (typeof doc !== 'object' || doc === null) doc = {};
    doc.permissions ??= {};
    doc.permissions.rules ??= [];
    // de-duplicate identical rules
    const key = (r: PermissionRule) => `${r.action}\u0000${r.pattern}\u0000${r.effect}`;
    if (!doc.permissions.rules.some((r) => key(r) === key(rule))) {
      doc.permissions.rules.push(rule);
    }
    const dir = this.projectConfigPath.slice(0, this.projectConfigPath.lastIndexOf('/'));
    await Bun.write(this.projectConfigPath, JSON.stringify(doc, null, 2) + '\n');
    // keep in-memory view consistent for the rest of the session
    if (!this.rules.some((r) => key(r) === key(rule))) this.rules.push(rule);
    void dir;
  }
}

// ---- buildPattern: propose a rule pattern for an action/target ----

export function buildPattern(action: string, target: unknown): string {
  const t = typeof target === 'string' ? target : String(target ?? '');

  switch (action) {
    case 'shell': {
      const collapsed = t.replace(/\s+/g, ' ').trim();
      // Propose a prefix pattern: first two tokens + ` *`
      const tokens = collapsed.split(' ');
      const prefix = tokens.slice(0, 2).join(' ');
      return `shell(${prefix} *)`;
    }
    case 'webfetch': {
      let host = t;
      try {
        host = new URL(t).hostname;
      } catch {
        /* bare host */
      }
      const parts = host.split('.');
      if (parts.length > 2) return `webfetch(domain:*.${parts.slice(-2).join('.')})`;
      return `webfetch(domain:${host})`;
    }
    case 'mcp':
      return `mcp(${t})`;
    case 'subagent':
      return `subagent(${t})`;
    case 'skill':
      return `skill(${t})`;
    case 'read':
    case 'write':
    case 'edit':
    case 'multiedit':
    case 'patch': {
      const abs = toAbs(t, typeof process !== 'undefined' ? process.cwd() : '/');
      // Prefer a project-relative glob when the file lives under cwd.
      const cwd = typeof process !== 'undefined' ? process.cwd() : '/';
      const rel = relativePath(cwd.replace(/\/+$/, ''), abs);
      if (rel !== null) {
        const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        return dir ? `./${dir}/**` : `./*`;
      }
      return abs;
    }
    default:
      return `${action}(${t})`;
  }
}
