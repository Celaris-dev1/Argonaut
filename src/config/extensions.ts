/**
 * extensions — config for things that run commands around the agent: hooks,
 * formatters and language servers. Parsed here once, for every config layer.
 */

/** When a hook runs. Names and payloads follow Claude Code, so its hooks carry over. */
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookCommand {
  type: 'command';
  command: string;
  /** Seconds. */
  timeout?: number;
}

export interface HookMatcher {
  /** Regular expression matched against the whole tool name. Empty or `*` matches all. */
  matcher?: string;
  hooks: HookCommand[];
}

export type HooksConfig = Partial<Record<HookEvent, HookMatcher[]>>;

/** A program for files with certain extensions. `$FILE` in the command is the file's path. */
export interface FileCommand {
  command: string[];
  extensions: string[];
  env?: Record<string, string>;
}

/** `true` turns the built-in entries on; an object also adds, replaces or (`false`) removes entries. */
export type FileCommands = boolean | Record<string, FileCommand | false>;

type Report = (key: string, reason: string) => void;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStrings(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
}

export function parseHooks(raw: unknown, report: Report): HooksConfig {
  if (!isObject(raw)) {
    report('hooks', 'expected an object');
    return {};
  }
  const out: HooksConfig = {};
  for (const [event, matchers] of Object.entries(raw)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
      report(`hooks.${event}`, `unknown event (use ${HOOK_EVENTS.join(', ')})`);
      continue;
    }
    if (!Array.isArray(matchers)) {
      report(`hooks.${event}`, 'expected an array');
      continue;
    }
    const list: HookMatcher[] = [];
    matchers.forEach((entry: unknown, i) => {
      const at = `hooks.${event}[${i}]`;
      if (!isObject(entry) || !Array.isArray(entry.hooks)) return report(at, 'expected { matcher?, hooks: [...] }');
      if (entry.matcher !== undefined && typeof entry.matcher !== 'string') return report(`${at}.matcher`, 'expected a string');
      if (typeof entry.matcher === 'string' && !validPattern(entry.matcher)) return report(`${at}.matcher`, 'not a valid regular expression');
      const hooks: HookCommand[] = [];
      for (const hook of entry.hooks as unknown[]) {
        if (!isObject(hook) || typeof hook.command !== 'string' || (hook.type !== undefined && hook.type !== 'command')) {
          report(`${at}.hooks`, 'expected { type: "command", command }');
          continue;
        }
        const parsed: HookCommand = { type: 'command', command: hook.command };
        if (typeof hook.timeout === 'number' && hook.timeout > 0) parsed.timeout = hook.timeout;
        hooks.push(parsed);
      }
      if (hooks.length > 0) list.push(typeof entry.matcher === 'string' ? { matcher: entry.matcher, hooks } : { hooks });
    });
    if (list.length > 0) out[event as HookEvent] = list;
  }
  return out;
}

function validPattern(pattern: string): boolean {
  if (pattern === '*') return true;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

export function mergeHooks(a: HooksConfig | undefined, b: HooksConfig | undefined): HooksConfig | undefined {
  if (!a || !b) return a ?? b;
  const out: HooksConfig = { ...a };
  for (const event of HOOK_EVENTS) if (b[event]) out[event] = [...(a[event] ?? []), ...b[event]!];
  return out;
}

export function parseFileCommands(raw: unknown, key: string, report: Report): FileCommands | undefined {
  if (typeof raw === 'boolean') return raw;
  if (!isObject(raw)) {
    report(key, 'expected true, false or an object');
    return undefined;
  }
  const out: Record<string, FileCommand | false> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (entry === false) {
      out[name] = false;
    } else if (isObject(entry) && isStrings(entry.command) && isStrings(entry.extensions)) {
      out[name] = { command: entry.command, extensions: entry.extensions };
      if (isObject(entry.env)) (out[name] as FileCommand).env = entry.env as Record<string, string>;
    } else {
      report(`${key}.${name}`, 'expected { command: [...], extensions: [...] } or false');
    }
  }
  return out;
}

/** The entries in effect: built-ins (when turned on) plus configured ones. */
export function resolveFileCommands(cfg: FileCommands | undefined, builtins: Record<string, FileCommand>): Record<string, FileCommand> {
  if (cfg === undefined || cfg === false) return {};
  if (cfg === true) return builtins;
  const out: Record<string, FileCommand> = { ...builtins };
  for (const [name, entry] of Object.entries(cfg)) {
    if (entry === false) delete out[name];
    else out[name] = entry;
  }
  return out;
}
