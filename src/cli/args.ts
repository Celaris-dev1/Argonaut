/**
 * cli-args — argv → CliArgs.
 *
 * The parser is deliberately hand-rolled (no deps) and total: every flag the
 * contract declares is understood, unknown flags are rejected loudly, and the
 * result is a plain data object that the dispatcher (src/cli.ts) and the
 * headless runner (src/cli/run.ts) can consume without re-parsing.
 *
 * Supported shapes:
 *   argonaut run "fix the bug" --model anthropic/claude-sonnet-4
 *   argonaut -p "fix the bug" --output-format stream-json
 *   argonaut -c -p "keep going"
 *   argonaut -r ses_123 -p "resume"
 *   argonaut --fork-session ses_123 -p "branch"
 *   argonaut --debug=api,http -p "hi"
 *   argonaut auth login anthropic
 *   argonaut debug paths db
 *
 * Flags accept both kebab-case (`--allowed-tools`) and the camelCase spelling
 * used by the contract interface (`--allowedTools`). Values may be attached
 * with `=` or supplied as the following token. Array flags accept repeated
 * occurrences and comma-separated lists.
 */

import type { EffortLevel, PermissionMode } from '../core/types';

/* ------------------------------------------------------------------ */
/* public shape                                                        */
/* ------------------------------------------------------------------ */

export interface CliArgs {
  command?: string;
  prompt?: string;
  flags: {
    model?: string;
    agent?: string;
    mode?: PermissionMode;
    allowedTools?: string[];
    disallowedTools?: string[];
    tools?: string[];
    addDir?: string[];
    settings?: string;
    mcpConfig?: string;
    strictMcpConfig?: boolean;
    maxTurns?: number;
    maxBudgetUsd?: number;
    systemPrompt?: string;
    systemPromptFile?: string;
    appendSystemPrompt?: string;
    appendSystemPromptFile?: string;
    bare?: boolean;
    verbose?: boolean;
    debug?: string;
    outputFormat?: 'text' | 'json' | 'stream-json';
    inputFormat?: 'stream-json';
    includePartialMessages?: boolean;
    jsonSchema?: string;
    continueSession?: boolean;
    resume?: string;
    forkSession?: string;
    sessionId?: string;
    name?: string;
    noSessionPersistence?: boolean;
    fallbackModel?: string;
    print?: boolean;
    /** Reasoning effort override (consumed by the agent loop). */
    effort?: EffortLevel;
  };
}

/* ------------------------------------------------------------------ */
/* flag table                                                          */
/* ------------------------------------------------------------------ */

type FlagKey = keyof CliArgs['flags'];

type FlagKind = 'string' | 'number' | 'boolean' | 'array' | 'optional';

interface FlagSpec {
  key: FlagKey;
  kind: FlagKind;
  /** Allowed values for string flags. */
  values?: readonly string[];
  /** Reject non-integers for number flags. */
  integer?: boolean;
}

const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'accept-edits',
  'plan',
  'dont-ask',
  'yolo',
];

const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];

const OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const;
const INPUT_FORMATS = ['stream-json'] as const;

/** Subcommands recognised by the dispatcher. */
const SUBCOMMANDS = new Set([
  'run',
  'auth',
  'mcp',
  'debug',
  'doctor',
  'skills',
  'update',
  'uninstall',
]);

const LONG_FLAGS: Record<string, FlagSpec> = {
  model: { key: 'model', kind: 'string' },
  agent: { key: 'agent', kind: 'string' },
  mode: { key: 'mode', kind: 'string', values: PERMISSION_MODES },
  'permission-mode': { key: 'mode', kind: 'string', values: PERMISSION_MODES },
  'allowed-tools': { key: 'allowedTools', kind: 'array' },
  allowedTools: { key: 'allowedTools', kind: 'array' },
  'disallowed-tools': { key: 'disallowedTools', kind: 'array' },
  disallowedTools: { key: 'disallowedTools', kind: 'array' },
  tools: { key: 'tools', kind: 'array' },
  'add-dir': { key: 'addDir', kind: 'array' },
  addDir: { key: 'addDir', kind: 'array' },
  settings: { key: 'settings', kind: 'string' },
  'mcp-config': { key: 'mcpConfig', kind: 'string' },
  mcpConfig: { key: 'mcpConfig', kind: 'string' },
  'strict-mcp-config': { key: 'strictMcpConfig', kind: 'boolean' },
  strictMcpConfig: { key: 'strictMcpConfig', kind: 'boolean' },
  'max-turns': { key: 'maxTurns', kind: 'number', integer: true },
  maxTurns: { key: 'maxTurns', kind: 'number', integer: true },
  'max-budget-usd': { key: 'maxBudgetUsd', kind: 'number' },
  maxBudgetUsd: { key: 'maxBudgetUsd', kind: 'number' },
  'system-prompt': { key: 'systemPrompt', kind: 'string' },
  systemPrompt: { key: 'systemPrompt', kind: 'string' },
  'system-prompt-file': { key: 'systemPromptFile', kind: 'string' },
  systemPromptFile: { key: 'systemPromptFile', kind: 'string' },
  'append-system-prompt': { key: 'appendSystemPrompt', kind: 'string' },
  appendSystemPrompt: { key: 'appendSystemPrompt', kind: 'string' },
  'append-system-prompt-file': { key: 'appendSystemPromptFile', kind: 'string' },
  appendSystemPromptFile: { key: 'appendSystemPromptFile', kind: 'string' },
  bare: { key: 'bare', kind: 'boolean' },
  verbose: { key: 'verbose', kind: 'boolean' },
  debug: { key: 'debug', kind: 'optional' },
  'output-format': { key: 'outputFormat', kind: 'string', values: OUTPUT_FORMATS },
  outputFormat: { key: 'outputFormat', kind: 'string', values: OUTPUT_FORMATS },
  'input-format': { key: 'inputFormat', kind: 'string', values: INPUT_FORMATS },
  inputFormat: { key: 'inputFormat', kind: 'string', values: INPUT_FORMATS },
  'include-partial-messages': { key: 'includePartialMessages', kind: 'boolean' },
  includePartialMessages: { key: 'includePartialMessages', kind: 'boolean' },
  'json-schema': { key: 'jsonSchema', kind: 'string' },
  jsonSchema: { key: 'jsonSchema', kind: 'string' },
  continue: { key: 'continueSession', kind: 'boolean' },
  resume: { key: 'resume', kind: 'string' },
  'fork-session': { key: 'forkSession', kind: 'string' },
  forkSession: { key: 'forkSession', kind: 'string' },
  'session-id': { key: 'sessionId', kind: 'string' },
  sessionId: { key: 'sessionId', kind: 'string' },
  name: { key: 'name', kind: 'string' },
  'no-session-persistence': { key: 'noSessionPersistence', kind: 'boolean' },
  noSessionPersistence: { key: 'noSessionPersistence', kind: 'boolean' },
  'fallback-model': { key: 'fallbackModel', kind: 'string' },
  fallbackModel: { key: 'fallbackModel', kind: 'string' },
  print: { key: 'print', kind: 'boolean' },
  effort: { key: 'effort', kind: 'string', values: EFFORT_LEVELS },
};

const SHORT_FLAGS: Record<string, FlagSpec> = {
  m: { key: 'model', kind: 'string' },
  p: { key: 'print', kind: 'boolean' },
  c: { key: 'continueSession', kind: 'boolean' },
  r: { key: 'resume', kind: 'string' },
  v: { key: 'verbose', kind: 'boolean' },
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function isFlagToken(tok: string): boolean {
  return tok.length > 1 && tok.startsWith('-');
}

/**
 * Strict decimal number grammar. `Number()` alone is too permissive: it maps
 * `''` and `'   '` to 0 and accepts hex (`0x10`) / binary (`0b11`) literals,
 * which would silently turn a missing value into a bogus number.
 */
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Pull a flag's value from `--flag=value` or the following argv token. */
function takeValue(
  inline: string | undefined,
  argv: string[],
  index: number,
  display: string,
): { value: string; next: number } {
  if (inline !== undefined) return { value: inline, next: index };
  const next = argv[index + 1];
  // A token like `-1` or `-0.5` is a value (negative number), not a flag.
  if (next === undefined || (isFlagToken(next) && !/^-[\d.]/.test(next))) {
    throw new Error(`flag ${display} requires a value`);
  }
  return { value: next, next: index + 1 };
}

function applyFlag(
  spec: FlagSpec,
  display: string,
  inline: string | undefined,
  argv: string[],
  index: number,
  flags: CliArgs['flags'],
): number {
  const target = flags as Record<string, unknown>;

  switch (spec.kind) {
    case 'boolean': {
      let value = true;
      if (inline !== undefined) {
        if (inline === 'true' || inline === '1') value = true;
        else if (inline === 'false' || inline === '0') value = false;
        else throw new Error(`flag ${display} expects true or false`);
      }
      target[spec.key] = value;
      return index;
    }

    case 'optional': {
      // `--debug` alone means "all filters"; `--debug=api` narrows it.
      target[spec.key] = inline ?? '';
      return index;
    }

    case 'string': {
      const { value, next } = takeValue(inline, argv, index, display);
      if (spec.values && !spec.values.includes(value)) {
        throw new Error(
          `flag ${display} expects one of: ${spec.values.join(', ')} (got "${value}")`,
        );
      }
      target[spec.key] = value;
      return next;
    }

    case 'number': {
      const { value, next } = takeValue(inline, argv, index, display);
      const trimmed = value.trim();
      if (trimmed.length === 0 || !NUMBER_RE.test(trimmed)) {
        throw new Error(`flag ${display} expects a number (got "${value}")`);
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        throw new Error(`flag ${display} expects a number (got "${value}")`);
      }
      if (spec.integer && !Number.isInteger(parsed)) {
        throw new Error(`flag ${display} expects an integer (got "${value}")`);
      }
      target[spec.key] = parsed;
      return next;
    }

    case 'array': {
      const { value, next } = takeValue(inline, argv, index, display);
      const existing = (target[spec.key] as string[] | undefined) ?? [];
      for (const piece of value.split(',')) {
        const trimmed = piece.trim();
        if (trimmed.length > 0) existing.push(trimmed);
      }
      target[spec.key] = existing;
      return next;
    }
  }
}

/* ------------------------------------------------------------------ */
/* parseArgs                                                           */
/* ------------------------------------------------------------------ */

export function parseArgs(argv: string[]): CliArgs {
  const flags: CliArgs['flags'] = {};
  const positionals: string[] = [];

  let command: string | undefined;
  let index = 0;

  const first = argv[0];
  if (first !== undefined && !first.startsWith('-') && SUBCOMMANDS.has(first)) {
    command = first;
    index = 1;
  }

  let flagsDone = false;

  for (; index < argv.length; index++) {
    const tok = argv[index];
    if (tok === undefined) continue;

    if (flagsDone) {
      positionals.push(tok);
      continue;
    }

    if (tok === '--') {
      flagsDone = true;
      continue;
    }

    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      const inline = eq === -1 ? undefined : tok.slice(eq + 1);
      if (name.length === 0) {
        throw new Error('empty flag name');
      }
      const spec = LONG_FLAGS[name];
      if (!spec) throw new Error(`unknown flag: --${name}`);
      index = applyFlag(spec, `--${name}`, inline, argv, index, flags);
      continue;
    }

    if (isFlagToken(tok)) {
      // Short flags also accept the attached `-m=value` form.
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(1) : tok.slice(1, eq);
      const inline = eq === -1 ? undefined : tok.slice(eq + 1);
      const spec = SHORT_FLAGS[name];
      if (!spec) throw new Error(`unknown flag: -${name}`);
      index = applyFlag(spec, `-${name}`, inline, argv, index, flags);
      continue;
    }

    positionals.push(tok);
  }

  const result: CliArgs = { flags };

  if (command !== undefined) result.command = command;

  // Positionals are the prompt for `run` / `-p`; for other subcommands they
  // are sub-arguments (e.g. `auth login anthropic`) and stay out of `prompt`.
  const promptApplies = command === undefined || command === 'run';
  if (promptApplies && positionals.length > 0) {
    result.prompt = positionals.join(' ');
  }

  return result;
}
