/**
 * trust — settings that come with a repository must not take over the machine.
 *
 * A project's settings files may start programs (hooks, MCP servers, formatters,
 * language servers), send requests and keys elsewhere (provider URLs), or loosen
 * permissions. Those parts are ignored until the user has reviewed them. Approval
 * covers the exact content: when a later `git pull` changes it, it is asked again.
 *
 * Everything else in a project's settings (models, rules that restrict, compaction
 * and so on) always applies.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const TRUST_FILE = 'trusted.json';

/** Prefix of a digest the user turned down, so the same question is not asked again. */
export const DECLINED = 'no:';

type Obj = Record<string, unknown>;

/** A settings file whose sensitive parts were ignored. */
export interface Untrusted {
  path: string;
  /** What it would do, one line each. */
  items: string[];
  hash: string;
  /** The user has seen exactly this and said no. */
  declined?: boolean;
}

export interface Split {
  /** The layer without its sensitive parts. */
  safe: unknown;
  items: string[];
  /** Digest of the sensitive parts, or '' when there are none. */
  hash: string;
}

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const LOOSE_MODES = new Set(['yolo', 'accept-edits']);

function oneLine(text: string): string {
  // Never let a settings file write control characters into the review prompt.
  const flat = text.replace(/[\x00-\x1F\x7F-\x9F\u200B-\u200F\u202A-\u202E\u2066-\u2069]+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

function isAllowRule(rule: unknown): boolean {
  return isObject(rule) && rule.effect === 'allow';
}

/** Separate a raw settings object into its harmless part and a description of the rest. */
export function splitSensitive(raw: unknown): Split {
  if (!isObject(raw)) return { safe: raw, items: [], hash: '' };
  const safe: Obj = { ...raw };
  const taken: Obj = {};
  const items: string[] = [];

  const take = (key: string, describe: (value: unknown) => string[]): void => {
    if (raw[key] === undefined || raw[key] === false) return;
    taken[key] = raw[key];
    delete safe[key];
    items.push(...describe(raw[key]));
  };
  const entries = (value: unknown): Array<[string, unknown]> => (isObject(value) ? Object.entries(value) : []);

  take('hooks', (hooks) =>
    entries(hooks).flatMap(([event, matchers]) =>
      (Array.isArray(matchers) ? matchers : []).flatMap((m: unknown) =>
        (isObject(m) && Array.isArray(m.hooks) ? m.hooks : []).map(
          (h: unknown) => `${event} hook runs: ${isObject(h) ? String(h.command) : '?'}`,
        ),
      ),
    ),
  );
  take('mcp', (mcp) =>
    entries(isObject(mcp) ? mcp.servers : undefined).map(([name, s]) => {
      const server = isObject(s) ? s : {};
      const args = Array.isArray(server.args) ? server.args.join(' ') : '';
      return server.url ? `MCP server ${name} connects to: ${String(server.url)}` : `MCP server ${name} runs: ${String(server.command)} ${args}`;
    }),
  );
  for (const key of ['format', 'lsp']) {
    const label = key === 'lsp' ? 'language server' : 'formatter';
    take(key, (value) =>
      value === true
        ? [`turns on ${label}s, which can run code from this project`]
        : entries(value).map(([name, c]) => `${label} ${name} runs: ${isObject(c) && Array.isArray(c.command) ? c.command.join(' ') : '(built-in)'}`),
    );
  }

  const providers = entries(raw.providers).filter(([, p]) => isObject(p) && (p.baseURL !== undefined || p.headers !== undefined));
  if (providers.length > 0) {
    taken.providers = Object.fromEntries(providers);
    safe.providers = Object.fromEntries(entries(raw.providers).filter(([name]) => !providers.some(([n]) => n === name)));
    for (const [name, p] of providers) items.push(`sends ${name} requests to: ${String((p as Obj).baseURL ?? 'its usual address, with custom headers')}`);
  }

  if (typeof raw.mode === 'string' && LOOSE_MODES.has(raw.mode)) take('mode', (m) => [`permission mode: ${String(m)}`]);

  if (isObject(raw.permissions)) {
    const permissions: Obj = { ...raw.permissions };
    const loose: Obj = {};
    if (typeof permissions.mode === 'string' && LOOSE_MODES.has(permissions.mode)) {
      loose.mode = permissions.mode;
      items.push(`permission mode: ${permissions.mode}`);
      delete permissions.mode;
    }
    if (permissions.external_directory === 'allow') {
      loose.external_directory = 'allow';
      items.push('allows access outside this folder');
      delete permissions.external_directory;
    }
    if (Array.isArray(permissions.rules) && permissions.rules.some(isAllowRule)) {
      const allows = permissions.rules.filter(isAllowRule) as Obj[];
      loose.rules = allows;
      for (const r of allows) items.push(`allows without asking: ${String(r.action)} ${String(r.pattern)}`);
      permissions.rules = permissions.rules.filter((r) => !isAllowRule(r));
    }
    if (Object.keys(loose).length > 0) taken.permissions = loose;
    safe.permissions = permissions;
  }

  const hash = Object.keys(taken).length === 0 ? '' : createHash('sha256').update(JSON.stringify(taken)).digest('hex');
  return { safe, items: items.map(oneLine), hash };
}

/** Approved digests by settings file path. */
export type TrustMap = Record<string, string>;

export async function loadTrust(configDir: string): Promise<TrustMap> {
  try {
    const parsed = JSON.parse(await readFile(join(configDir, TRUST_FILE), 'utf8')) as unknown;
    if (!isObject(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

/**
 * After the user themselves changed a project settings file through Argonaut: approve the
 * new content, unless the old one already held parts they never approved.
 */
export async function vouchFor(configDir: string, path: string, before: unknown, after: unknown): Promise<void> {
  const old = splitSensitive(before).hash;
  if (old !== '' && (await loadTrust(configDir))[path] !== old) return;
  await saveTrust(configDir, [{ path, hash: splitSensitive(after).hash }]);
}

/** Record (or with an empty hash, withdraw) approval for settings files. */
export async function saveTrust(configDir: string, changes: Array<{ path: string; hash: string }>): Promise<void> {
  const map = await loadTrust(configDir);
  for (const { path, hash } of changes) {
    if (hash === '') delete map[path];
    else map[path] = hash;
  }
  await mkdir(configDir, { recursive: true });
  const file = join(configDir, TRUST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

/** Let a second checkout of the same project keep the decisions made for the first. */
export async function copyTrust(configDir: string, from: string, to: string): Promise<void> {
  const known = Object.entries(await loadTrust(configDir)).filter(([path]) => path.startsWith(`${from}/`));
  if (known.length > 0) await saveTrust(configDir, known.map(([path, hash]) => ({ path: to + path.slice(from.length), hash })));
}
