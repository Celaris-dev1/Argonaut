import { describe, expect, test } from 'bun:test';
import { parseArgs } from '../src/cli/args';

/* ------------------------------------------------------------------ */
/* basics                                                              */
/* ------------------------------------------------------------------ */

describe('parseArgs — basics', () => {
  test('empty argv yields empty flags', () => {
    const a = parseArgs([]);
    expect(a.command).toBeUndefined();
    expect(a.prompt).toBeUndefined();
    expect(a.flags).toEqual({});
  });

  test('bare positional becomes the prompt', () => {
    const a = parseArgs(['fix the bug']);
    expect(a.prompt).toBe('fix the bug');
    expect(a.command).toBeUndefined();
  });

  test('multiple positionals join with spaces', () => {
    const a = parseArgs(['fix', 'the', 'bug']);
    expect(a.prompt).toBe('fix the bug');
  });

  test('run subcommand with prompt', () => {
    const a = parseArgs(['run', 'fix the bug']);
    expect(a.command).toBe('run');
    expect(a.prompt).toBe('fix the bug');
  });

  test('-p with positional prompt', () => {
    const a = parseArgs(['-p', 'fix the bug']);
    expect(a.flags.print).toBe(true);
    expect(a.prompt).toBe('fix the bug');
  });

  test('--print is equivalent to -p', () => {
    const a = parseArgs(['--print', 'hello']);
    expect(a.flags.print).toBe(true);
    expect(a.prompt).toBe('hello');
  });

  test('-- terminator stops flag parsing', () => {
    const a = parseArgs(['--', '--not-a-flag', 'text']);
    expect(a.prompt).toBe('--not-a-flag text');
    expect(a.flags).toEqual({});
  });
});

/* ------------------------------------------------------------------ */
/* model / agent / mode                                                */
/* ------------------------------------------------------------------ */

describe('parseArgs — model, agent, mode', () => {
  test('--model with space-separated value', () => {
    const a = parseArgs(['-p', 'hi', '--model', 'anthropic/claude-sonnet-4']);
    expect(a.flags.model).toBe('anthropic/claude-sonnet-4');
  });

  test('--model=value', () => {
    const a = parseArgs(['--model=openai/gpt-5', '-p', 'hi']);
    expect(a.flags.model).toBe('openai/gpt-5');
  });

  test('-m short flag', () => {
    const a = parseArgs(['-m', 'fake/one', '-p', 'hi']);
    expect(a.flags.model).toBe('fake/one');
  });

  test('-m=value attached form', () => {
    expect(parseArgs(['-m=fake/one']).flags.model).toBe('fake/one');
  });

  test('--agent', () => {
    const a = parseArgs(['--agent', 'plan', '-p', 'hi']);
    expect(a.flags.agent).toBe('plan');
  });

  test('--mode accepts every permission mode', () => {
    for (const mode of ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'] as const) {
      expect(parseArgs(['--mode', mode]).flags.mode).toBe(mode);
    }
  });

  test('--permission-mode is an alias for --mode', () => {
    expect(parseArgs(['--permission-mode', 'yolo']).flags.mode).toBe('yolo');
  });

  test('--mode rejects unknown values', () => {
    expect(() => parseArgs(['--mode', 'turbo'])).toThrow(/expects one of/);
  });

  test('--effort accepts effort levels', () => {
    expect(parseArgs(['--effort', 'high']).flags.effort).toBe('high');
    expect(() => parseArgs(['--effort', 'extreme'])).toThrow(/expects one of/);
  });
});

/* ------------------------------------------------------------------ */
/* array flags                                                         */
/* ------------------------------------------------------------------ */

describe('parseArgs — array flags', () => {
  test('--allowed-tools comma separated', () => {
    const a = parseArgs(['--allowed-tools', 'read,write,edit']);
    expect(a.flags.allowedTools).toEqual(['read', 'write', 'edit']);
  });

  test('--allowed-tools repeated accumulates', () => {
    const a = parseArgs(['--allowed-tools', 'read', '--allowed-tools', 'write']);
    expect(a.flags.allowedTools).toEqual(['read', 'write']);
  });

  test('camelCase spelling works', () => {
    const a = parseArgs(['--allowedTools', 'read']);
    expect(a.flags.allowedTools).toEqual(['read']);
  });

  test('--disallowed-tools', () => {
    const a = parseArgs(['--disallowed-tools', 'shell,bash']);
    expect(a.flags.disallowedTools).toEqual(['shell', 'bash']);
  });

  test('--tools', () => {
    const a = parseArgs(['--tools', 'read,glob']);
    expect(a.flags.tools).toEqual(['read', 'glob']);
  });

  test('--add-dir repeated', () => {
    const a = parseArgs(['--add-dir', 'lib', '--add-dir', 'packages/core']);
    expect(a.flags.addDir).toEqual(['lib', 'packages/core']);
  });

  test('array flag with = form', () => {
    const a = parseArgs(['--allowed-tools=read,write']);
    expect(a.flags.allowedTools).toEqual(['read', 'write']);
  });

  test('empty array entries are dropped', () => {
    const a = parseArgs(['--allowed-tools', 'read,,write,']);
    expect(a.flags.allowedTools).toEqual(['read', 'write']);
  });
});

/* ------------------------------------------------------------------ */
/* numbers                                                             */
/* ------------------------------------------------------------------ */

describe('parseArgs — numeric flags', () => {
  test('--max-turns parses integer', () => {
    expect(parseArgs(['--max-turns', '12']).flags.maxTurns).toBe(12);
  });

  test('--max-turns rejects non-integers', () => {
    expect(() => parseArgs(['--max-turns', '1.5'])).toThrow(/integer/);
  });

  test('--max-budget-usd parses float', () => {
    expect(parseArgs(['--max-budget-usd', '2.50']).flags.maxBudgetUsd).toBe(2.5);
  });

  test('numeric flag rejects junk', () => {
    expect(() => parseArgs(['--max-turns', 'lots'])).toThrow(/expects a number/);
  });

  test('camelCase numeric spellings', () => {
    const a = parseArgs(['--maxTurns', '3', '--maxBudgetUsd', '1.25']);
    expect(a.flags.maxTurns).toBe(3);
    expect(a.flags.maxBudgetUsd).toBe(1.25);
  });

  test('empty numeric value is rejected, not coerced to 0', () => {
    expect(() => parseArgs(['--max-turns='])).toThrow(/expects a number/);
    expect(() => parseArgs(['--max-budget-usd='])).toThrow(/expects a number/);
    expect(() => parseArgs(['--max-turns', ' '])).toThrow(/expects a number/);
  });

  test('hex and binary literals are rejected', () => {
    expect(() => parseArgs(['--max-turns', '0x10'])).toThrow(/expects a number/);
    expect(() => parseArgs(['--max-turns', '0b11'])).toThrow(/expects a number/);
  });

  test('scientific notation is accepted', () => {
    expect(parseArgs(['--max-turns', '1e3']).flags.maxTurns).toBe(1000);
  });

  test('surrounding whitespace is trimmed', () => {
    expect(parseArgs(['--max-turns', ' 5 ']).flags.maxTurns).toBe(5);
  });
});

/* ------------------------------------------------------------------ */
/* booleans                                                            */
/* ------------------------------------------------------------------ */

describe('parseArgs — boolean flags', () => {
  test('--bare', () => {
    expect(parseArgs(['--bare']).flags.bare).toBe(true);
  });

  test('--verbose and -v', () => {
    expect(parseArgs(['--verbose']).flags.verbose).toBe(true);
    expect(parseArgs(['-v']).flags.verbose).toBe(true);
  });

  test('--include-partial-messages', () => {
    expect(parseArgs(['--include-partial-messages']).flags.includePartialMessages).toBe(true);
  });

  test('--strict-mcp-config', () => {
    expect(parseArgs(['--strict-mcp-config']).flags.strictMcpConfig).toBe(true);
  });

  test('--no-session-persistence', () => {
    expect(parseArgs(['--no-session-persistence']).flags.noSessionPersistence).toBe(true);
  });

  test('--bare=false disables', () => {
    expect(parseArgs(['--bare=false']).flags.bare).toBe(false);
  });

  test('boolean flag rejects junk inline value', () => {
    expect(() => parseArgs(['--bare=maybe'])).toThrow(/expects true or false/);
  });
});

/* ------------------------------------------------------------------ */
/* sessions                                                            */
/* ------------------------------------------------------------------ */

describe('parseArgs — session flags', () => {
  test('-c sets continueSession', () => {
    const a = parseArgs(['-c', '-p', 'keep going']);
    expect(a.flags.continueSession).toBe(true);
    expect(a.prompt).toBe('keep going');
  });

  test('--continue is an alias', () => {
    expect(parseArgs(['--continue']).flags.continueSession).toBe(true);
  });

  test('-r takes a session id', () => {
    const a = parseArgs(['-r', 'ses_abc', '-p', 'resume']);
    expect(a.flags.resume).toBe('ses_abc');
    expect(a.prompt).toBe('resume');
  });

  test('-r=id attached form', () => {
    expect(parseArgs(['-r=ses_abc']).flags.resume).toBe('ses_abc');
  });

  test('--resume=id', () => {
    expect(parseArgs(['--resume=ses_abc']).flags.resume).toBe('ses_abc');
  });

  test('--fork-session takes an id', () => {
    const a = parseArgs(['--fork-session', 'ses_abc', '-p', 'branch']);
    expect(a.flags.forkSession).toBe('ses_abc');
    expect(a.prompt).toBe('branch');
  });

  test('--session-id', () => {
    expect(parseArgs(['--session-id', 'ses_new']).flags.sessionId).toBe('ses_new');
  });

  test('--name', () => {
    expect(parseArgs(['--name', 'my session']).flags.name).toBe('my session');
  });

  test('--fallback-model', () => {
    expect(parseArgs(['--fallback-model', 'openai/gpt-5']).flags.fallbackModel).toBe('openai/gpt-5');
  });
});

/* ------------------------------------------------------------------ */
/* output / input formats                                              */
/* ------------------------------------------------------------------ */

describe('parseArgs — formats', () => {
  test('--output-format text|json|stream-json', () => {
    for (const f of ['text', 'json', 'stream-json'] as const) {
      expect(parseArgs(['--output-format', f]).flags.outputFormat).toBe(f);
    }
  });

  test('--output-format rejects unknown', () => {
    expect(() => parseArgs(['--output-format', 'yaml'])).toThrow(/expects one of/);
  });

  test('--input-format stream-json', () => {
    expect(parseArgs(['--input-format', 'stream-json']).flags.inputFormat).toBe('stream-json');
  });

  test('--json-schema', () => {
    expect(parseArgs(['--json-schema', 'schema.json']).flags.jsonSchema).toBe('schema.json');
  });
});

/* ------------------------------------------------------------------ */
/* system prompt flags                                                 */
/* ------------------------------------------------------------------ */

describe('parseArgs — system prompt flags', () => {
  test('--system-prompt', () => {
    expect(parseArgs(['--system-prompt', 'be terse']).flags.systemPrompt).toBe('be terse');
  });

  test('--system-prompt-file', () => {
    expect(parseArgs(['--system-prompt-file', 'sys.md']).flags.systemPromptFile).toBe('sys.md');
  });

  test('--append-system-prompt', () => {
    expect(parseArgs(['--append-system-prompt', 'extra']).flags.appendSystemPrompt).toBe('extra');
  });

  test('--append-system-prompt-file', () => {
    expect(
      parseArgs(['--append-system-prompt-file', 'extra.md']).flags.appendSystemPromptFile,
    ).toBe('extra.md');
  });
});

/* ------------------------------------------------------------------ */
/* settings / mcp / debug                                              */
/* ------------------------------------------------------------------ */

describe('parseArgs — settings, mcp, debug', () => {
  test('--settings', () => {
    expect(parseArgs(['--settings', './s.json']).flags.settings).toBe('./s.json');
  });

  test('--mcp-config', () => {
    expect(parseArgs(['--mcp-config', 'mcp.json']).flags.mcpConfig).toBe('mcp.json');
  });

  test('--debug alone means all filters', () => {
    expect(parseArgs(['--debug']).flags.debug).toBe('');
  });

  test('--debug=filters', () => {
    expect(parseArgs(['--debug=api,http']).flags.debug).toBe('api,http');
  });

  test('--debug does not swallow the following positional', () => {
    const a = parseArgs(['-p', 'hi', '--debug', 'api']);
    expect(a.flags.debug).toBe('');
    expect(a.prompt).toBe('hi api');
  });
});

/* ------------------------------------------------------------------ */
/* subcommands                                                         */
/* ------------------------------------------------------------------ */

describe('parseArgs — subcommands', () => {
  test('auth login anthropic', () => {
    const a = parseArgs(['auth', 'login', 'anthropic']);
    expect(a.command).toBe('auth');
    // sub-arguments are not the prompt
    expect(a.prompt).toBeUndefined();
  });

  test('debug paths db', () => {
    const a = parseArgs(['debug', 'paths', 'db']);
    expect(a.command).toBe('debug');
    expect(a.prompt).toBeUndefined();
  });

  test('doctor', () => {
    expect(parseArgs(['doctor']).command).toBe('doctor');
  });

  test('mcp / update / uninstall are recognised', () => {
    for (const cmd of ['mcp', 'update', 'uninstall']) {
      expect(parseArgs([cmd]).command).toBe(cmd);
    }
  });

  test('unknown leading word is a prompt, not a command', () => {
    const a = parseArgs(['explain', 'this']);
    expect(a.command).toBeUndefined();
    expect(a.prompt).toBe('explain this');
  });

  test('subcommand with flags', () => {
    const a = parseArgs(['doctor', '--verbose']);
    expect(a.command).toBe('doctor');
    expect(a.flags.verbose).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* errors                                                              */
/* ------------------------------------------------------------------ */

describe('parseArgs — errors', () => {
  test('unknown long flag throws', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown flag: --nope/);
  });

  test('unknown short flag throws', () => {
    expect(() => parseArgs(['-z'])).toThrow(/unknown flag: -z/);
  });

  test('missing value throws', () => {
    expect(() => parseArgs(['--model'])).toThrow(/requires a value/);
  });

  test('missing value before another flag throws', () => {
    expect(() => parseArgs(['--model', '--bare'])).toThrow(/requires a value/);
  });
});

/* ------------------------------------------------------------------ */
/* golden combined invocations                                         */
/* ------------------------------------------------------------------ */

describe('parseArgs — golden invocations', () => {
  test('full headless invocation', () => {
    const a = parseArgs([
      'run',
      'fix the failing test',
      '--model',
      'fake/one',
      '--agent',
      'build',
      '--mode',
      'accept-edits',
      '--allowed-tools',
      'read,edit,shell',
      '--disallowed-tools',
      'webfetch',
      '--add-dir',
      'src',
      '--max-turns',
      '20',
      '--max-budget-usd',
      '3.5',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--bare',
      '--verbose',
    ]);

    expect(a.command).toBe('run');
    expect(a.prompt).toBe('fix the failing test');
    expect(a.flags).toEqual({
      model: 'fake/one',
      agent: 'build',
      mode: 'accept-edits',
      allowedTools: ['read', 'edit', 'shell'],
      disallowedTools: ['webfetch'],
      addDir: ['src'],
      maxTurns: 20,
      maxBudgetUsd: 3.5,
      outputFormat: 'stream-json',
      includePartialMessages: true,
      bare: true,
      verbose: true,
    });
  });

  test('resume with piped-style prompt', () => {
    const a = parseArgs(['-r', 'ses_42', '-p', 'continue please', '--output-format', 'json']);
    expect(a.flags.resume).toBe('ses_42');
    expect(a.flags.print).toBe(true);
    expect(a.prompt).toBe('continue please');
    expect(a.flags.outputFormat).toBe('json');
  });

  test('fork session with new id and name', () => {
    const a = parseArgs([
      '--fork-session',
      'ses_1',
      '--session-id',
      'ses_2',
      '--name',
      'branch work',
      '-p',
      'go',
    ]);
    expect(a.flags.forkSession).toBe('ses_1');
    expect(a.flags.sessionId).toBe('ses_2');
    expect(a.flags.name).toBe('branch work');
    expect(a.prompt).toBe('go');
  });

  test('flags may precede the subcommand prompt', () => {
    const a = parseArgs(['--model', 'fake/one', 'run', 'do it']);
    // `run` is not the first token, so it is treated as prompt text
    expect(a.command).toBeUndefined();
    expect(a.prompt).toBe('run do it');
    expect(a.flags.model).toBe('fake/one');
  });
});

/* ------------------------------------------------------------------ */
/* negative numeric values                                             */
/* ------------------------------------------------------------------ */

describe('parseArgs — negative numeric values', () => {
  test('negative number as space-separated value is accepted', () => {
    expect(parseArgs(['--max-budget-usd', '-1']).flags.maxBudgetUsd).toBe(-1);
    expect(parseArgs(['--max-turns', '-3']).flags.maxTurns).toBe(-3);
  });

  test('negative decimal as value', () => {
    expect(parseArgs(['--max-budget-usd', '-0.5']).flags.maxBudgetUsd).toBe(-0.5);
  });

  test('negative number via = form', () => {
    expect(parseArgs(['--max-budget-usd=-2.5']).flags.maxBudgetUsd).toBe(-2.5);
  });

  test('a real flag after a value-taking flag still throws', () => {
    expect(() => parseArgs(['--model', '--bare'])).toThrow(/requires a value/);
  });
});
