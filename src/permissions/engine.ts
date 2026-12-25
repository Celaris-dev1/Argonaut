/**
 * permission-engine — §3 rule matching.
 *
 * Rule patterns use gitignore-like syntax for file targets:
 *   `~/`      home-relative
 *   `//`      filesystem-absolute
 *   `/`       filesystem-absolute (single-slash form, as emitted by buildPattern)
 *   `./`      project-relative (cwd)
 *   `!`       negation (re-includes a target; the rule's own effect applies)
 *   `*`       within a path segment; `**` across segments; trailing `/` = directory prefix
 *
 * Non-file actions use structured patterns:
 *   `shell(git push *)`, `webfetch(domain:*.example.com)`,
 *   `mcp(servername)`, `subagent(agentname)`, `skill(skillname)`
 *
 * Precedence: managed_denies (cannot be overridden) > explicit rules where
 * negated (`!`) rules override plain rules, and within each group
 * deny > ask > allow. Unmatched targets fall back to mode-aware defaults,
 * with `.env*` always defaulting to `ask` and protected paths never being
 * auto-allowed for write actions. Reading, listing and searching inside the
 * opened folder is allowed by default, except for files that look like secrets.
 */
import { toSlashes } from '../lib/paths.ts';
import type { PermissionMode } from '../core/types';
import { ArgoError, Codes } from '../core/errors';
import { vouchFor } from '../config/trust';
import { isReadOnlyShell } from './readonly-shell';
import { isExternalPath, isFreelyReadable, isProtectedPath, isSecretPath } from './protected';

export { isProtectedPath };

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

// ---- Glob matching (gitignore-flavored) ----

const WINDOWS = process.platform === 'win32';
/** Windows file names ignore case, so a rule for `Secrets/` must cover `secrets/` too. */
const PATH_FLAGS = WINDOWS ? 'i' : '';

/** Absolute, in the forward-slash form: `/x`, or `C:/x` on Windows. */
function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || (WINDOWS && /^[A-Za-z]:\//.test(p));
}

const HOME = toSlashes(process.env.HOME || process.env.USERPROFILE || '~');

/** Expand `~/` to the user's home directory. */
function expandHome(p: string): string {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return HOME + p.slice(1);
  return p;
}

function globBody(glob: string): string {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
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
  return re;
}

function globToRegex(glob: string): RegExp {
  return new RegExp('^' + globBody(glob) + '$', PATH_FLAGS);
}

/** Wildcard match for non-path targets: `*` crosses anything, `?` one char. */
function wildcardMatch(pattern: string, target: string): boolean {
  let re = '';
  for (const c of pattern) {
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else re += '\\^$.|+()[]{}'.includes(c) ? '\\' + c : c;
  }
  return new RegExp('^' + re + '$').test(target);
}

/**
 * Match a gitignore-style pattern against an absolute path.
 * Supports `~/`, `//`, `/` (absolute), `./` anchors, `**`, `*`, `?`,
 * trailing `/` (dir prefix). `base` is the project dir used to resolve `./`
 * and bare relative patterns.
 */
export function matchGlobPattern(pattern: string, target: string, project: string): boolean {
  const absPath = toSlashes(target);
  const base = toSlashes(project);
  let pat = toSlashes(pattern);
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
  } else if (isAbsolutePath(pat)) {
    // Single leading slash (or a drive on Windows): filesystem-absolute (buildPattern emits this form
    // for targets outside the project). `./` is the project-relative anchor.
    anchored = pat;
  } else {
    // Bare relative pattern: matches at any depth (gitignore semantics),
    // but also match directly against the project-relative path.
    const rel = relativePath(base, absPath);
    if (rel !== null) {
      const rx = globToRegex(pat);
      if (rx.test(rel)) return true;
      // directory-prefix semantics for dirOnly patterns
      if (dirOnly && startsWithPath(rel, pat + '/')) return true;
    }
    // also allow matching at any depth (gitignore semantics)
    const rxAny = new RegExp('^(?:[^/]*/)*' + globBody(pat) + (dirOnly ? '(?:/.*)?$' : '$'), PATH_FLAGS);
    return rxAny.test(absPath);
  }

  const rx = globToRegex(anchored + (dirOnly ? '/**' : ''));
  if (rx.test(absPath)) return true;
  if (dirOnly) {
    // pattern names a directory: match anything inside it
    return startsWithPath(absPath, anchored + '/');
  }
  return false;
}

function startsWithPath(path: string, prefix: string): boolean {
  return WINDOWS ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
}

function joinPath(base: string, rel: string): string {
  if (!rel) return base;
  return base.replace(/\/+$/, '') + '/' + rel.replace(/^\/+/, '');
}

function relativePath(base: string, abs: string): string | null {
  const b = base.replace(/\/+$/, '');
  if (abs.length === b.length && startsWithPath(abs, b)) return '';
  if (startsWithPath(abs, b + '/')) return abs.slice(b.length + 1);
  return null;
}

/** Normalize a file target to an absolute path for matching. */
function toAbs(target: string, cwd: string): string {
  let t = expandHome(toSlashes(target));
  // Git's bash writes `C:/x` as `/c/x`.
  if (WINDOWS) t = t.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:`);
  if (isAbsolutePath(t)) return t;
  return joinPath(toSlashes(cwd), t);
}

// ---- Structured (non-file) pattern matching ----

function matchStructuredPattern(pattern: string, action: string, target: string): boolean {
  const m = /^(\w+)\((.*)\)$/.exec(pattern.trim());
  if (!m) return false;
  const patAction = m[1] ?? '';
  const patBody = m[2] ?? '';
  if (patAction !== action) return false;

  if (action === 'webfetch') {
    // webfetch(domain:example.com) or webfetch(domain:*.example.com)
    const dm = /^domain:(.+)$/.exec(patBody);
    if (!dm) return pattern === `webfetch(${target})`;
    const domainPat = dm[1] ?? '';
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

  // shell / mcp / subagent / skill: trailing `*` means prefix match.
  // `foo *` (space before star) requires a word boundary so that
  // `shell(git push *)` does not match `git pushy`.
  if (patBody.endsWith(' *')) {
    const prefix = patBody.slice(0, -2);
    return target === prefix || target.startsWith(prefix + ' ');
  }
  if (patBody.endsWith('*')) {
    const prefix = patBody.slice(0, -1);
    return target.startsWith(prefix);
  }
  return patBody === target;
}

// ---- Action classification ----

const WRITE_ACTIONS = new Set(['write', 'edit', 'multiedit', 'patch', 'shell']);
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'webfetch', 'todo', 'question']);

/** Tools that only look at files. */
const LOOK_ACTIONS = new Set(['read', 'glob', 'grep']);

/** Tools that only affect the session itself. */
const SESSION_TOOLS = new Set([
  'question', 'todo', 'skill', 'plan_enter', 'task_output', 'task_stop', 'subagent', 'send_message', 'structured_output', 'find_tools',
]);

const WEB_TOOLS = new Set(['webfetch', 'websearch']);

/** Programs whose "always allow" covers one exact command. */
const EXACT_ONLY = new Set(['rm', 'sudo', 'su', 'doas', 'chmod', 'chown', 'dd', 'mv', 'curl', 'wget', 'ssh', 'sh', 'bash', 'zsh', 'xargs', 'kill', 'pkill', 'killall']);

const RANK = { deny: 3, ask: 2, allow: 1 } as const;

// ---- Engine ----

export class PermissionEngine {
  private rules: PermissionRule[];
  private managedDenies: PermissionRule[];
  private cwd: string;
  private projectConfigPath: string;

  constructor(cfg: LoadedConfigLike, cwd: string) {
    this.cwd = toSlashes(cwd).replace(/\/+$/, '') || '/';
    // Copy so `recordAlways` never mutates the caller's config object.
    this.rules = [...(cfg.config.permissions?.rules ?? [])];
    this.managedDenies = [...(cfg.config.permissions?.managed_denies ?? [])];
    // The loader reads `.argonaut/settings.local.jsonc` (§15), so persist there
    // to make `always` rules survive across sessions.
    this.projectConfigPath = joinPath(this.cwd, '.argonaut/settings.local.jsonc');
    this.externalDir = cfg.config.permissions?.external_directory ?? null;
  }

  check(
    action: string,
    target: string,
    ctx: { mode: PermissionMode; toolName: string; agentRules?: PermissionRule[] },
  ): PermissionDecision {
    // 1. managed_denies always win — cannot be overridden by anything.
    for (const rule of this.managedDenies) {
      if (rule.effect !== 'deny') continue;
      if (this.ruleMatches(rule, action, target)) {
        return { effect: 'deny', matchedRule: rule, managed: true };
      }
    }

    // 2. Explicit rules. Negated (`!`) rules override plain rules; within each
    //    group the strongest effect wins (deny > ask > allow).
    const best = this.bestRule(action, target, ctx.agentRules);
    if (best) {
      // Plan mode changes no files, whatever the rules allow at other times.
      if (best.effect === 'allow' && ctx.mode === 'plan' && WRITE_ACTIONS.has(action) && action !== 'shell') {
        return { effect: 'deny' };
      }
      if (best.effect === 'allow' && this.isPathAction(action)) {
        const abs = toAbs(target, this.cwd);
        const base = abs.split('/').pop() ?? '';
        // `.env*` always asks unless a rule explicitly targets it.
        if (base.startsWith('.env') && !best.matchedRule!.pattern.includes('.env')) {
          return { effect: 'ask', matchedRule: best.matchedRule };
        }
        // Protected paths are never auto-allowed for write actions.
        if (WRITE_ACTIONS.has(action) && isProtectedPath(abs)) {
          return { effect: 'ask', matchedRule: best.matchedRule };
        }
      }
      return best;
    }

    // 3. Defaults.
    return this.defaultDecision(action, target, ctx);
  }

  /**
   * Resolve the winning explicit rule for a target. Negated rules take
   * precedence over plain rules; ties are broken by effect strength.
   */
  private bestRule(action: string, target: string, agentRules: PermissionRule[] = []): PermissionDecision | undefined {
    let plain: PermissionDecision | undefined;
    let negated: PermissionDecision | undefined;
    for (const rule of [...this.rules, ...agentRules]) {
      if (!this.ruleMatches(rule, action, target)) continue;
      const cand: PermissionDecision = { effect: rule.effect, matchedRule: rule };
      if (rule.pattern.startsWith('!')) {
        if (!negated || RANK[rule.effect] > RANK[negated.effect]) negated = cand;
      } else {
        if (!plain || RANK[rule.effect] > RANK[plain.effect]) plain = cand;
      }
    }
    return negated ?? plain;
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

    const pattern = rule.pattern.startsWith('!') ? rule.pattern.slice(1) : rule.pattern;
    const structured = /^\w+\(.*\)$/.test(pattern.trim());
    if (this.isPathAction(action)) {
      return matchGlobPattern(pattern, toAbs(target, this.cwd), this.cwd);
    }
    if (!structured) return wildcardMatch(pattern, target);
    return matchStructuredPattern(pattern, action, target);
  }

  private defaultDecision(
    action: string,
    target: string,
    ctx: { mode: PermissionMode; toolName: string; agentRules?: PermissionRule[] },
  ): PermissionDecision {
    if (this.canLook(action, target, ctx.agentRules)) return { effect: 'allow' };

    // .env* files always default to ask for file actions.
    if (this.isPathAction(action)) {
      const abs = toAbs(target, this.cwd);
      const base = abs.split('/').pop() ?? '';
      if (base.startsWith('.env')) return { effect: 'ask' };

      // Plan mode is authoritative for writes: it denies them even when an
      // external-directory policy would otherwise allow the path.
      if (ctx.mode === 'plan' && WRITE_ACTIONS.has(action)) return { effect: 'deny' };

      // External directory handling.
      if (this.externalDir && isExternalPath(abs, this.cwd, this.addDirs)) {
        return { effect: this.externalDir };
      }

      if (ctx.mode === 'yolo') {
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

    // Non-file actions. These have no effect outside the session, so they never prompt;
    // a subagent's own calls are checked one by one.
    if (SESSION_TOOLS.has(ctx.toolName)) return { effect: 'allow' };
    if (ctx.mode === 'yolo') return { effect: 'allow' };
    // Looking things up is part of planning, but what an outside service does is for the user to judge.
    if (ctx.mode === 'plan') return { effect: WEB_TOOLS.has(ctx.toolName) || ctx.toolName.startsWith('mcp__') ? 'ask' : 'deny' };
    return { effect: 'ask' };
  }

  /** Whether a command line only looks at things this session may read without asking. */
  isLookingCommand(command: string, agentRules: PermissionRule[] = []): boolean {
    // `cat` and `grep` may look at the same files, so the same rules hold them back.
    return this.canLook('grep', '.', agentRules) && isReadOnlyShell(command, (path) => this.canLook('grep', path, agentRules));
  }

  /** Looking at files in the opened folder needs no question, unless they look like secrets. */
  private canLook(action: string, target: string, agentRules: PermissionRule[] = []): boolean {
    if (!LOOK_ACTIONS.has(action)) return false;
    // A search can show what a file says, so it must not get around a rule that limits reading.
    const limitsReading = (r: PermissionRule): boolean =>
      r.effect !== 'allow' && (r.action === '*' || r.action.startsWith('read'));
    if (action !== 'read' && [...this.managedDenies, ...this.rules, ...agentRules].some(limitsReading)) return false;
    return isFreelyReadable(target, this.cwd, [...this.addDirs, ...this.readDirs]);
  }

  /** External-directory policy from config; settable for tests/wiring. */
  externalDir: 'ask' | 'deny' | 'allow' | null = null;

  /** Extra directories treated as inside the project (`--add-dir`). */
  addDirs: string[] = [];

  /** Directories outside the project that may be read, not written: saved tool output. */
  readDirs: string[] = [];

  /** User config directory. Set to keep rules the user approves trusted in later sessions. */
  trustDir: string | null = null;

  /**
   * Persist a proposed rule to the project config file
   * (`.argonaut/settings.local.jsonc`) under `permissions.rules`.
   */
  async recordAlways(rule: PermissionRule): Promise<void> {
    if (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny') {
      throw new ArgoError(Codes.ConfigInvalid, `invalid permission effect: ${rule.effect}`);
    }
    let doc: { permissions?: { rules?: PermissionRule[] } } = {};
    try {
      const text = await Bun.file(this.projectConfigPath).text();
      doc = parseJsoncLoose(text);
    } catch {
      doc = {};
    }
    if (typeof doc !== 'object' || doc === null) doc = {};
    const before = structuredClone(doc);
    doc.permissions ??= {};
    doc.permissions.rules ??= [];
    // de-duplicate identical rules
    const key = (r: PermissionRule) => `${r.action}\u0000${r.pattern}\u0000${r.effect}`;
    if (!doc.permissions.rules.some((r) => key(r) === key(rule))) {
      doc.permissions.rules.push(rule);
    }
    await Bun.write(this.projectConfigPath, JSON.stringify(doc, null, 2) + '\n');
    if (this.trustDir !== null) await vouchFor(this.trustDir, this.projectConfigPath, before, doc);
    // keep in-memory view consistent for the rest of the session
    if (!this.rules.some((r) => key(r) === key(rule))) this.rules.push(rule);
  }
}

/** Tolerant JSONC parse: strips comments and trailing commas; `{}` on failure. */
function parseJsoncLoose(text: string): any {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim().length === 0) return {};
  const cleaned = stripTrailingCommas(stripComments(body));
  try {
    return JSON.parse(cleaned);
  } catch {
    return {};
  }
}

function stripComments(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  let inString = false;
  while (i < n) {
    const ch = text[i]!;
    const next = i + 1 < n ? text[i + 1]! : '';
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripTrailingCommas(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  let inString = false;
  while (i < n) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) {
        j += 1;
      }
      if (j < n && (text[j] === '}' || text[j] === ']')) {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// ---- buildPattern: propose a rule pattern for an action/target ----

export function buildPattern(action: string, target: unknown, base?: string): string {
  const t = typeof target === 'string' ? target : String(target ?? '');
  const cwd = toSlashes(base ?? process.cwd());

  switch (action) {
    case 'shell': {
      const collapsed = t.replace(/\s+/g, ' ').trim();
      // Propose a prefix pattern: first two tokens + ` *`
      const tokens = collapsed.split(' ');
      // A prefix is only as narrow as its second word: `rm -rf *` or `sudo x *` would allow far too much.
      if (tokens.length > 1 && (tokens[1]!.startsWith('-') || EXACT_ONLY.has(tokens[0]!))) return `shell(${collapsed})`;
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
      const abs = toAbs(t, cwd);
      // Prefer a project-relative glob when the file lives under cwd.
      const rel = relativePath(cwd.replace(/\/+$/, ''), abs);
      if (rel !== null) {
        // "Always allow" on one secret must not open the ones next to it.
        if (action === 'read' && isSecretPath(abs)) return `./${rel}`;
        const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        return dir ? `./${dir}/**` : './*';
      }
      return abs;
    }
    default:
      // An MCP tool is allowed as a whole; its arguments rarely repeat.
      if (action.startsWith('mcp__')) return '*';
      return `${action}(${t})`;
  }
}
