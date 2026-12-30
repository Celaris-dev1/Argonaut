/** `argonaut mcp` — add, list, test and remove MCP servers. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { configHome, loadConfig } from '../config/loader.ts';
import type { McpServerConfig } from '../config/schema.ts';
import { vouchFor } from '../config/trust.ts';
import { McpManager } from '../mcp/manager.ts';

const USAGE = `Usage:
  argonaut mcp list
  argonaut mcp add [options] <name> <command> [args...]
  argonaut mcp add [options] <name> <https://...>
  argonaut mcp test [name]
  argonaut mcp remove [--project] <name>

Options for add:
  --project              save in this project instead of your own settings
  -e, --env KEY=VALUE    environment for the server (use {env:NAME} for secrets)
  -H, --header K:VALUE   HTTP header (use {env:NAME} for secrets)
`;

export interface CliIO {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out(s: string): void;
  err(s: string): void;
}

type Settings = Record<string, any>;

/** Read a settings file for rewriting. Fails on comments, which a rewrite would lose. */
async function readSettings(file: string): Promise<Settings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch {
    // Reported below.
  }
  throw new Error(`${file} has comments or is not valid JSON; edit "mcp.servers" there by hand`);
}

async function editServers(io: CliIO, project: boolean, edit: (servers: Record<string, McpServerConfig>) => void): Promise<string> {
  const configDir = configHome(io.env);
  const file = project ? join(io.cwd, '.argonaut', 'settings.json') : join(configDir, 'settings.json');
  const before = await readSettings(file);
  const servers = { ...before.mcp?.servers };
  edit(servers);
  const after = { ...before, mcp: { ...before.mcp, servers } };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(after, null, 2) + '\n');
  if (project) await vouchFor(configDir, file, before, after);
  return file;
}

interface AddArgs {
  project: boolean;
  name: string;
  server: McpServerConfig;
}

export function parseAdd(argv: string[]): AddArgs | string {
  let project = false;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let i = 0;
  // Options come first; everything after the name belongs to the server's command.
  for (; i < argv.length && argv[i]!.startsWith('-'); i++) {
    const flag = argv[i]!;
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '--project') {
      project = true;
      continue;
    }
    const isEnv = flag === '-e' || flag === '--env';
    if (!isEnv && flag !== '-H' && flag !== '--header') return `unknown option: ${flag}`;
    const value = argv[++i] ?? '';
    const split = value.indexOf(isEnv ? '=' : ':');
    if (split <= 0) return `${flag} needs ${isEnv ? 'KEY=VALUE' : 'NAME:VALUE'}`;
    (isEnv ? env : headers)[value.slice(0, split).trim()] = value.slice(split + 1).trim();
  }
  const [name, ...rest] = argv.slice(i);
  const [target, ...args] = rest[0] === '--' ? rest.slice(1) : rest;
  if (!name || !target) return 'needs a name and a command or URL';
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return 'a name may have letters, digits, - and _';

  const server: McpServerConfig = {};
  if (/^https?:\/\//.test(target)) {
    if (args.length > 0) return 'a URL takes no arguments';
    server.url = target;
    if (Object.keys(headers).length > 0) server.headers = headers;
  } else {
    server.command = target;
    if (args.length > 0) server.args = args;
    if (Object.keys(env).length > 0) server.env = env;
  }
  return { project, name, server };
}

export async function mcpMain(argv: string[], io: CliIO): Promise<number> {
  const [command = 'list', ...rest] = argv;
  if (command === 'add') {
    const parsed = parseAdd(rest);
    if (typeof parsed === 'string') {
      io.err(`mcp add: ${parsed}\n\n${USAGE}`);
      return 2;
    }
    const file = await editServers(io, parsed.project, (servers) => {
      servers[parsed.name] = parsed.server;
    });
    io.out(`added ${parsed.name} to ${file}\n`);
    return check(io, { [parsed.name]: parsed.server });
  }
  if (command === 'remove') {
    const name = rest.find((a) => !a.startsWith('-'));
    if (!name) {
      io.err(USAGE);
      return 2;
    }
    let found = false;
    const file = await editServers(io, rest.includes('--project'), (servers) => {
      found = name in servers;
      delete servers[name];
    });
    if (found) io.out(`removed ${name} from ${file}\n`);
    else io.err(`mcp remove: no server named ${name} in ${file}\n`);
    return found ? 0 : 1;
  }
  if (command === 'list' || command === 'test') {
    const loaded = await loadConfig({ cwd: io.cwd, env: io.env, enforceTrust: true });
    for (const u of loaded.untrusted ?? []) io.err(`ignoring unapproved settings in ${u.path}; review them with \`argonaut trust\`\n`);
    let servers = loaded.config.mcp?.servers ?? {};
    const only = command === 'test' ? rest[0] : undefined;
    if (only !== undefined) {
      if (!servers[only]) {
        io.err(`mcp test: no server named ${only}\n`);
        return 1;
      }
      servers = { [only]: servers[only]! };
    }
    if (Object.keys(servers).length === 0) {
      io.out('No MCP servers. Add one with: argonaut mcp add <name> <command or URL>\n');
      return 0;
    }
    if (command === 'test') return check(io, servers as Record<string, McpServerConfig>);
    for (const [name, s] of Object.entries(servers)) {
      io.out(`${name}${s.enabled === false ? ' (off)' : ''}: ${s.url ?? [s.command, ...(s.args ?? [])].join(' ')}\n`);
    }
    return 0;
  }
  io.err(USAGE);
  return command === 'help' ? 0 : 2;
}

/** Connect once and show what each server offers. */
async function check(io: CliIO, servers: Record<string, McpServerConfig>): Promise<number> {
  const mcp = new McpManager(servers, io.cwd, io.env).start();
  await mcp.ready();
  const status = mcp.status();
  mcp.close();
  for (const s of status) {
    if (s.state === 'ready') io.out(`${s.name}: connected, ${s.tools.length} tools${s.tools.length ? ` (${s.tools.join(', ')})` : ''}\n`);
    else io.err(`${s.name}: ${s.error ?? s.state}\n`);
  }
  return status.every((s) => s.state === 'ready' || s.state === 'off') ? 0 : 1;
}
