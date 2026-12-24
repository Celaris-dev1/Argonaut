/**
 * cli-help — `--help` / `--version` rendering (module: cli-help).
 *
 * Pure string building: no I/O, no color, deterministic output so tests can
 * assert on exact lines. `renderHelp()` with no argument prints the top-level
 * usage plus a one-line summary of every subcommand; `renderHelp(cmd)` prints
 * the full flag table for that subcommand (contract §8).
 *
 * The dispatcher (src/cli.ts) wires this in as:
 *   argonaut --help | -h          -> renderHelp()
 *   argonaut <cmd> --help         -> renderHelp(cmd)
 *   argonaut --version | -V       -> renderVersion()
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ */
/* version                                                             */
/* ------------------------------------------------------------------ */

let cachedVersion: string | undefined;

/**
 * Read the package version from package.json. Resolved relative to this module
 * so it works regardless of the caller's cwd. Falls back to "0.0.0-dev" if the
 * file is unreadable (e.g. bundled single-file builds).
 */
export function getVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkgPath = join(import.meta.dir, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : '0.0.0-dev';
  } catch {
    cachedVersion = '0.0.0-dev';
  }
  return cachedVersion;
}

/** `argonaut --version` output. */
export function renderVersion(): string {
  return `argonaut ${getVersion()}`;
}

/* ------------------------------------------------------------------ */
/* flag table (contract §8)                                            */
/* ------------------------------------------------------------------ */

interface FlagDoc {
  flags: string;
  arg?: string;
  desc: string;
}

/** Flags shared by every command that can start a session. */
const COMMON_FLAGS: FlagDoc[] = [
  { flags: '--model, -m', arg: '<spec>', desc: 'model to use, e.g. anthropic/claude-sonnet-4' },
  { flags: '--fallback-model', arg: '<spec>', desc: 'model to fall back to when the primary is unavailable' },
  { flags: '--agent', arg: '<name>', desc: 'agent persona to run as' },
  { flags: '--mode, --permission-mode', arg: '<mode>', desc: 'permission mode: ask | accept-edits | plan | dont-ask | yolo' },
  { flags: '--allowed-tools', arg: '<list>', desc: 'comma-separated tools the agent may use (repeatable)' },
  { flags: '--disallowed-tools', arg: '<list>', desc: 'comma-separated tools to deny (repeatable)' },
  { flags: '--tools', arg: '<list>', desc: 'exact tool set to expose (repeatable)' },
  { flags: '--add-dir', arg: '<dir>', desc: 'additional working directory (repeatable)' },
  { flags: '--settings', arg: '<file>', desc: 'path to a settings JSON file' },
  { flags: '--max-turns', arg: '<n>', desc: 'stop after n agent turns' },
  { flags: '--max-budget-usd', arg: '<n>', desc: 'stop after n dollars of spend' },
  { flags: '--effort', arg: '<level>', desc: 'reasoning effort: low | medium | high | max' },
  { flags: '--system-prompt', arg: '<text>', desc: 'replace the default system prompt' },
  { flags: '--system-prompt-file', arg: '<file>', desc: 'read the system prompt from a file' },
  { flags: '--append-system-prompt', arg: '<text>', desc: 'append text to the default system prompt' },
  { flags: '--append-system-prompt-file', arg: '<file>', desc: 'append file contents to the system prompt' },
  { flags: '--bare', desc: 'minimal prompt: no instructions, skills, or rules' },
  { flags: '--verbose, -v', desc: 'chatty logging to stderr' },
  { flags: '--debug', arg: '[filters]', desc: 'enable debug output, optionally filtered (e.g. --debug=api,http)' },
];

/** Session-selection flags. */
const SESSION_FLAGS: FlagDoc[] = [
  { flags: '--continue, -c', desc: 'continue the most recent session' },
  { flags: '--resume, -r', arg: '<id>', desc: 'resume a specific session id' },
  { flags: '--fork-session', arg: '<id>', desc: 'fork a session into a new one and run there' },
  { flags: '--session-id', arg: '<id>', desc: 'use a specific session id' },
  { flags: '--name', arg: '<name>', desc: 'name the session' },
  { flags: '--no-session-persistence', desc: 'do not write the session to disk' },
];

/** Output-shaping flags for the headless runner. */
const OUTPUT_FLAGS: FlagDoc[] = [
  { flags: '--output-format', arg: '<fmt>', desc: 'text | json | stream-json' },
  { flags: '--input-format', arg: '<fmt>', desc: 'stream-json (read prompts from stdin)' },
  { flags: '--include-partial-messages', desc: 'emit partial streaming deltas in stream-json' },
  { flags: '--json-schema', arg: '<schema>', desc: 'constrain the final reply to a JSON schema' },
];

const RUN_FLAGS: FlagDoc[] = [
  { flags: '--print, -p', desc: 'headless mode: run the prompt and exit' },
  ...COMMON_FLAGS,
  ...SESSION_FLAGS,
  ...OUTPUT_FLAGS,
  { flags: '--mcp-config', arg: '<file>', desc: 'load MCP servers from a config file' },
  { flags: '--strict-mcp-config', desc: 'only use the MCP servers from --mcp-config' },
];

const AUTH_FLAGS: FlagDoc[] = [
  { flags: 'login', arg: '[provider]', desc: 'authenticate a provider (anthropic, openai, google, openrouter)' },
  { flags: 'logout', arg: '[provider]', desc: 'remove stored credentials for a provider' },
  { flags: 'list', desc: 'show authentication status for every provider' },
];

const DOCTOR_FLAGS: FlagDoc[] = [
  { flags: '--json', desc: 'emit results as JSON instead of plain text' },
];

const SKILLS_FLAGS: FlagDoc[] = [
  { flags: 'list', arg: '[--json]', desc: 'list discovered skills with descriptions and paths' },
  { flags: 'add', arg: '<source> [--force]', desc: 'install from a folder, .zip/.tar.gz, https URL, or github:owner/repo[/subdir][@ref]' },
  { flags: 'new', arg: '<name> [--user]', desc: 'scaffold a new skill in .argonaut/skills (or the user folder)' },
  { flags: 'remove', arg: '<name>', desc: 'remove an installed skill' },
  { flags: 'path', desc: 'print the drop-in skill directories' },
];

const MCP_FLAGS: FlagDoc[] = [
  { flags: 'serve', desc: 'expose argonaut tools over the MCP stdio transport' },
  { flags: 'list', desc: 'list configured MCP servers' },
  { flags: 'add', arg: '<name> <cmd>', desc: 'register a stdio MCP server' },
  { flags: 'remove', arg: '<name>', desc: 'remove a registered MCP server' },
  { flags: '--config, -c', arg: '<file>', desc: 'MCP config file to operate on' },
];

const DEBUG_FLAGS: FlagDoc[] = [
  { flags: 'paths', arg: '[field]', desc: 'print resolved data/config/cache/log/db paths (or one field)' },
  { flags: 'db', desc: 'inspect the session database' },
];

const SERVICE_FLAGS: FlagDoc[] = [
  { flags: 'install', desc: 'install the background service (daemon)' },
  { flags: 'uninstall', desc: 'remove the background service' },
  { flags: 'status', desc: 'report whether the service is running' },
  { flags: 'start', desc: 'start the background service' },
  { flags: 'stop', desc: 'stop the background service' },
];

/* ------------------------------------------------------------------ */
/* command registry                                                    */
/* ------------------------------------------------------------------ */

export interface CommandHelp {
  name: string;
  summary: string;
  usage: string;
  description: string[];
  flags: FlagDoc[];
}

export const COMMANDS: CommandHelp[] = [
  {
    name: 'login',
    summary: 'optional: Scout Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models + more models',
    usage: 'argonaut login',
    description: [
      'Argonaut is free without login: signed out you get Qwen',
      '(qwen4-35b-a3b-abliterated) 10M tokens/day, GPT-6.1 Sol',
      '5M tokens/day, and Symbiosis v2 / Palamedes / Cerberus free',
      'at 10M tokens/day, per device. Signing in with a free Argo',
      'account unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models, more models, cloud handoff and priority.',
      '`argonaut logout` signs out; the free models keep working.',
    ],
    flags: [],
  },
  {
    name: 'whoami',
    summary: 'show the plan and limits (anon plan when signed out)',
    usage: 'argonaut whoami',
    description: [
      'Prints the current plan and daily limits. Signed out this is',
      'the anonymous plan (Qwen 10M/day, Sol 5M/day,',
      'Symbiosis v2/Palamedes/Cerberus 10M/day), not an error.',
    ],
    flags: [],
  },
  {
    name: 'run',
    summary: 'run a prompt headlessly (also the default with -p)',
    usage: 'argonaut run [prompt] [flags]',
    description: [
      'Runs a single prompt through the agent loop and prints the result.',
      'Without --print the session is still persisted; with -p nothing',
      'interactive is started.',
    ],
    flags: RUN_FLAGS,
  },
  {
    name: 'auth',
    summary: 'manage provider authentication',
    usage: 'argonaut auth <login|logout|list> [provider]',
    description: [
      'Stores and clears provider credentials. `auth list` reports which',
      'providers are authenticated without making network calls.',
    ],
    flags: AUTH_FLAGS,
  },
  {
    name: 'doctor',
    summary: 'diagnose configuration and environment problems',
    usage: 'argonaut doctor [flags]',
    description: [
      'Checks config validity, storage paths, and provider credentials.',
      'Exits 0 when every check passes, 1 otherwise.',
    ],
    flags: DOCTOR_FLAGS,
  },
  {
    name: 'skills',
    summary: 'manage drop-in skills',
    usage: 'argonaut skills <list|add|new|remove|path> [args]',
    description: [
      'A skill is a folder with a SKILL.md. Drop one into a skills folder',
      'and Argonaut discovers it; `skills add` installs a skill or a whole',
      'pack from a folder, archive, URL, or GitHub repo.',
    ],
    flags: SKILLS_FLAGS,
  },
  {
    name: 'mcp',
    summary: 'manage Model Context Protocol servers',
    usage: 'argonaut mcp <serve|list|add|remove> [args] [flags]',
    description: [
      'Configure and serve MCP servers. `mcp serve` speaks the MCP stdio',
      'protocol on stdin/stdout so argonaut tools can be used by other clients.',
    ],
    flags: MCP_FLAGS,
  },
  {
    name: 'debug',
    summary: 'internal diagnostics',
    usage: 'argonaut debug <paths|db> [args]',
    description: [
      'Low-level inspection helpers. `debug paths` prints the resolved',
      'ArgoPaths; `debug paths db` prints just the database path.',
    ],
    flags: DEBUG_FLAGS,
  },
  {
    name: 'service',
    summary: 'control the argonaut background service',
    usage: 'argonaut service <install|uninstall|status|start|stop>',
    description: [
      'Manages the long-lived background process that hosts background',
      'tool jobs and the local server.',
    ],
    flags: SERVICE_FLAGS,
  },
];

/** Global flags accepted in any position. */
const GLOBAL_FLAGS: FlagDoc[] = [
  { flags: '--help, -h', desc: 'show help (top-level, or for a subcommand)' },
  { flags: '--version, -V', desc: 'print the argonaut version and exit' },
];

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function renderFlagTable(flags: FlagDoc[], indent: string): string[] {
  const lines: string[] = [];
  // Column width so descriptions align; keeps output stable and greppable.
  const left = flags.map((f) => {
    let s = f.flags;
    if (f.arg) s += ` ${f.arg}`;
    return s;
  });
  const width = Math.max(...left.map((s) => s.length), 0);
  flags.forEach((f, i) => {
    lines.push(`${indent}${left[i]!.padEnd(width)}  ${f.desc}`);
  });
  return lines;
}

/** Render help for one subcommand. Throws on an unknown name. */
export function renderHelp(cmd?: string): string {
  if (cmd === undefined) return renderTopLevel();

  const entry = COMMANDS.find((c) => c.name === cmd);
  if (!entry) {
    throw new Error(
      `unknown command: ${cmd} (known commands: ${COMMANDS.map((c) => c.name).join(', ')})`,
    );
  }

  const lines: string[] = [];
  lines.push(`Usage: ${entry.usage}`);
  lines.push('');
  for (const d of entry.description) lines.push(d);
  lines.push('');
  lines.push('Commands/flags:');
  lines.push(...renderFlagTable(entry.flags, '  '));
  lines.push('');
  lines.push(...renderFlagTable(GLOBAL_FLAGS, '  '));
  lines.push('');
  lines.push(`Run \`argonaut --help\` for the command overview.`);
  return lines.join('\n');
}

function renderTopLevel(): string {
  const lines: string[] = [];
  lines.push(`argonaut ${getVersion()} — a terminal coding agent`);
  lines.push('');
  lines.push('Free with no login: Qwen 10M/day, Sol 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day. `argonaut login` unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models, more models, cloud handoff and priority.');
  lines.push('');
  lines.push('Usage:');
  lines.push('  argonaut [command] [flags]');
  lines.push('  argonaut -p "prompt" [flags]        # headless run');
  lines.push('');
  lines.push('Commands:');
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  for (const c of COMMANDS) {
    lines.push(`  ${c.name.padEnd(width)}  ${c.summary}`);
  }
  lines.push('');
  lines.push('Global flags:');
  lines.push(...renderFlagTable(GLOBAL_FLAGS, '  '));
  lines.push('');
  lines.push(`Run \`argonaut <command> --help\` for details on a command.`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* dispatcher helper                                                   */
/* ------------------------------------------------------------------ */

/**
 * Decide what `--help` / `--version` on the given argv means and render it.
 * Returns null when argv does not request help/version, so the dispatcher can
 * fall through to normal command handling.
 *
 *   ['--help']            -> top-level help
 *   ['run', '--help']     -> run help
 *   ['--version']         -> version banner
 */
export function helpRequest(argv: string[]): string | null {
  const hasHelp = argv.some((a) => a === '--help' || a === '-h');
  const hasVersion = argv.some((a) => a === '--version' || a === '-V');
  if (hasVersion) return renderVersion();
  if (!hasHelp) return null;

  const cmd = argv.find(
    (a) => !a.startsWith('-') && COMMANDS.some((c) => c.name === a),
  );
  return renderHelp(cmd);
}
