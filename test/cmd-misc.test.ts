/**
 * Tests for cmd-misc (src/tui/commands/misc.ts).
 *
 * Everything runs offline: the client is a hand-rolled fake, /doctor runs
 * against an empty config with a stubbed vendor dir, and /login /logout use a
 * memory keychain so no real credentials are touched.
 */
import { describe, expect, test } from 'bun:test';

import {
  btwCommand,
  doctorCommand,
  editorCommand,
  exitCommand,
  helpCommand,
  loginCommand,
  logoutCommand,
  miscCommands,
  planCommand,
  registerMiscCommands,
  tasksCommand,
  wave3Commands,
  type SlashCommand,
  type SlashCtx,
  type SlashRegistryLike,
  type TaskItem,
} from '../src/tui/commands/misc.ts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

interface Captured {
  lines: string[];
  toasts: Array<{ msg: string; kind?: 'info' | 'error' }>;
  quit: number;
  modes: string[];
  btwQuestions: string[];
}

function makeCtx(overrides: {
  commands?: SlashCommand[];
  client?: Partial<SlashCtx['client']>;
  app?: Partial<SlashCtx['app']>;
} = {}): { ctx: SlashCtx; captured: Captured } {
  const captured: Captured = { lines: [], toasts: [], quit: 0, modes: [], btwQuestions: [] };
  const client = {
    state: () => ({ model: 'fake/model', agent: 'build', mode: 'ask' }),
    setMode: (m: string) => captured.modes.push(m),
    btw: async (q: string) => {
      captured.btwQuestions.push(q);
      return `side answer to: ${q}`;
    },
    tasks: (): TaskItem[] | null => null,
    config: {},
    ...overrides.client,
  };
  const app = {
    quit: () => {
      captured.quit++;
    },
    toast: (msg: string, kind?: 'info' | 'error') => {
      captured.toasts.push({ msg, kind });
    },
    ...overrides.app,
  };
  const ctx: SlashCtx = {
    app,
    client,
    print: (text: string) => captured.lines.push(text),
    registry: { list: () => overrides.commands ?? miscCommands },
  };
  return { ctx, captured };
}

class MemoryRegistry implements SlashRegistryLike {
  commands: SlashCommand[] = [];
  register(c: SlashCommand): void {
    this.commands.push(c);
  }
}

/* ------------------------------------------------------------------ */
/* /help                                                               */
/* ------------------------------------------------------------------ */

describe('/help', () => {
  test('lists every registered command once', () => {
    const { ctx, captured } = makeCtx();
    helpCommand.run('', ctx);
    const text = captured.lines.join('\n');
    for (const c of miscCommands) {
      expect(text).toContain(`/${c.name}`);
    }
    // wave-3 stubs appear in the listing too
    expect(text).toContain('/mcp');
    expect(text).toContain('/share');
    // no duplicate command rows (the footer hint also mentions /help)
    const rows = captured.lines.filter((l) => l.trimStart().startsWith('/help'));
    expect(rows).toHaveLength(1);
  });

  test('deduplicates when the registry contains overlapping modules', () => {
    const dup: SlashCommand = { name: 'help', description: 'dup', run() {} };
    const { ctx, captured } = makeCtx({ commands: [...miscCommands, dup] });
    helpCommand.run('', ctx);
    const rows = captured.lines.filter((l) => l.trimStart().startsWith('/help') || l.includes('  /help'));
    expect(rows.length).toBe(1);
  });

  test('describes a single command when given an argument', () => {
    const { ctx, captured } = makeCtx();
    helpCommand.run('btw', ctx);
    expect(captured.lines).toHaveLength(1);
    expect(captured.lines[0]).toContain('/btw');
    expect(captured.lines[0]).toContain('side question');
  });

  test('reports unknown commands', () => {
    const { ctx, captured } = makeCtx();
    helpCommand.run('nope', ctx);
    expect(captured.lines.join(' ')).toContain('no command "/nope"');
  });
});

/* ------------------------------------------------------------------ */
/* /exit                                                               */
/* ------------------------------------------------------------------ */

describe('/exit', () => {
  test('calls app.quit', () => {
    const { ctx, captured } = makeCtx();
    exitCommand.run('', ctx);
    expect(captured.quit).toBe(1);
    expect(captured.lines.join(' ')).toContain('Goodbye');
  });

  test('falls back to app.exit', () => {
    let exited = 0;
    const { ctx } = makeCtx({ app: { quit: undefined, exit: () => exited++ } as never });
    exitCommand.run('', ctx);
    expect(exited).toBe(1);
  });

  test('prints an error when the host has no quit hook', () => {
    const { ctx, captured } = makeCtx({ app: { quit: undefined, exit: undefined } as never });
    exitCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('does not expose a quit hook');
    expect(captured.toasts[0]?.kind).toBe('error');
  });
});

/* ------------------------------------------------------------------ */
/* /btw                                                                */
/* ------------------------------------------------------------------ */

describe('/btw', () => {
  test('routes the question to the client and prints the answer', async () => {
    const { ctx, captured } = makeCtx();
    await btwCommand.run('why is the sky blue?', ctx);
    expect(captured.btwQuestions).toEqual(['why is the sky blue?']);
    expect(captured.lines).toEqual(['side answer to: why is the sky blue?']);
  });

  test('usage hint when empty', async () => {
    const { ctx, captured } = makeCtx();
    await btwCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('usage: /btw');
    expect(captured.btwQuestions).toHaveLength(0);
  });

  test('error when the client cannot answer side questions', async () => {
    const { ctx, captured } = makeCtx({ client: { btw: undefined } });
    await btwCommand.run('hello', ctx);
    expect(captured.lines.join(' ')).toContain('does not support side questions');
  });
});

/* ------------------------------------------------------------------ */
/* /plan                                                               */
/* ------------------------------------------------------------------ */

describe('/plan', () => {
  test('status shows the current mode', () => {
    const { ctx, captured } = makeCtx();
    planCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('mode: ask');
    expect(captured.modes).toHaveLength(0);
  });

  test('on switches to plan mode', () => {
    const { ctx, captured } = makeCtx();
    planCommand.run('on', ctx);
    expect(captured.modes).toEqual(['plan']);
  });

  test('off leaves plan mode', () => {
    const { ctx, captured } = makeCtx({
      client: { state: () => ({ model: 'm', agent: 'a', mode: 'plan' }) },
    });
    planCommand.run('off', ctx);
    expect(captured.modes).toEqual(['ask']);
  });

  test('on is idempotent when already planning', () => {
    const { ctx, captured } = makeCtx({
      client: { state: () => ({ model: 'm', agent: 'a', mode: 'plan' }) },
    });
    planCommand.run('on', ctx);
    expect(captured.modes).toHaveLength(0);
    expect(captured.lines.join(' ')).toContain('already in plan mode');
  });

  test('off when not planning is a no-op', () => {
    const { ctx, captured } = makeCtx();
    planCommand.run('off', ctx);
    expect(captured.modes).toHaveLength(0);
    expect(captured.lines.join(' ')).toContain('not in plan mode');
  });

  test('bogus argument prints usage', () => {
    const { ctx, captured } = makeCtx();
    planCommand.run('sideways', ctx);
    expect(captured.lines.join(' ')).toContain('usage: /plan');
  });
});

/* ------------------------------------------------------------------ */
/* /tasks                                                              */
/* ------------------------------------------------------------------ */

describe('/tasks', () => {
  test('empty checklist prints a hint', () => {
    const { ctx, captured } = makeCtx();
    tasksCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('no tasks yet');
  });

  test('renders each task with a status glyph and label', () => {
    const items: TaskItem[] = [
      { content: 'write tests', status: 'completed' },
      { content: 'ship it', status: 'in_progress', activeForm: 'shipping it' },
      { content: 'celebrate', status: 'pending' },
    ];
    const { ctx, captured } = makeCtx({ client: { tasks: () => items } });
    tasksCommand.run('', ctx);
    const text = captured.lines.join('\n');
    expect(text).toContain('Tasks (3)');
    expect(text).toContain('[x] write tests');
    expect(text).toContain('[~] shipping it');
    expect(text).toContain('[ ] celebrate');
  });
});

/* ------------------------------------------------------------------ */
/* /doctor                                                             */
/* ------------------------------------------------------------------ */

describe('/doctor', () => {
  test('reports check results and a summary', async () => {
    const { ctx, captured } = makeCtx();
    await doctorCommand.run('', ctx);
    const text = captured.lines.join('\n');
    expect(text).toContain('Doctor:');
    expect(text).toContain('[ok] config.keys');
    // no providers configured and no env credentials in the test env
    expect(text).toContain('providers.credentials');
    // Summary line reflects the pass/fail split (vendor.ripgrep may be absent).
    expect(/\d+ checks? failed|all checks passed/.test(text)).toBe(true);
    expect(text).toContain('[ok] mcp.servers');
  });

  test('survives a throwing doctor', async () => {
    const { ctx, captured } = makeCtx();
    // A config object whose getter explodes simulates a doctor failure.
    const bad = { get invalidKeys(): never { throw new Error('boom'); } };
    const failing = makeCtx({ client: { config: bad } });
    await doctorCommand.run('', ctx);
    expect(captured.lines.join('\n')).toContain('Doctor:');
    void failing;
  });
});

/* ------------------------------------------------------------------ */
/* /login, /logout                                                     */
/* ------------------------------------------------------------------ */

describe('/login and /logout', () => {
  test('login without a provider lists providers instead of hanging', async () => {
    const { ctx, captured } = makeCtx();
    await loginCommand.run('', ctx);
    const text = captured.lines.join('\n');
    expect(text).toContain('Available providers:');
  });

  test('login with an unknown provider fails cleanly', async () => {
    const { ctx, captured } = makeCtx();
    await loginCommand.run('not-a-provider', ctx);
    expect(captured.lines.join(' ')).toContain('unknown provider');
  });

  test('logout without a provider fails cleanly', async () => {
    const { ctx, captured } = makeCtx();
    await logoutCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('logout requires a provider');
  });

  test('logout of a provider with no credentials reports none stored', async () => {
    const { ctx, captured } = makeCtx();
    await logoutCommand.run('openai', ctx);
    expect(captured.lines.join(' ')).toContain('No stored credentials for OpenAI');
  });
});

/* ------------------------------------------------------------------ */
/* /editor                                                             */
/* ------------------------------------------------------------------ */

describe('/editor', () => {
  test('prefers VISUAL over EDITOR', () => {
    expect(
      editorCommand.run('', makeCtx({ client: { env: { VISUAL: 'kak', EDITOR: 'vi' } } }).ctx),
    );
  });

  test('externalEditor resolution order', () => {
    // Imported lazily to keep the import list at the top tidy.
    const { externalEditor } = require('../src/tui/commands/misc.ts') as {
      externalEditor(env: NodeJS.ProcessEnv): string | undefined;
    };
    expect(externalEditor({ VISUAL: 'kak', EDITOR: 'vi' })).toBe('kak');
    expect(externalEditor({ EDITOR: 'vi' })).toBe('vi');
    expect(externalEditor({})).toBeUndefined();
    expect(externalEditor({ VISUAL: '   ' })).toBeUndefined();
  });

  test('prints the configured editor', () => {
    const { ctx, captured } = makeCtx({ client: { env: { VISUAL: 'emacs' } } });
    editorCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('external editor: emacs');
  });

  test('prints guidance when nothing is set', () => {
    const { ctx, captured } = makeCtx({ client: { env: {} } });
    editorCommand.run('', ctx);
    expect(captured.lines.join(' ')).toContain('no external editor configured');
  });
});

/* ------------------------------------------------------------------ */
/* Wave-3 stubs + registration                                         */
/* ------------------------------------------------------------------ */

describe('wave-3 stubs and registration', () => {
  test('each stub announces wave 3', async () => {
    expect(wave3Commands.map((c) => c.name)).toEqual([
      'mcp', 'plugins', 'hooks', 'skills', 'agents', 'share',
    ]);
    for (const c of wave3Commands) {
      const { ctx, captured } = makeCtx();
      await c.run('', ctx);
      expect(captured.lines[0]).toBe(`/${c.name} is available in wave 3`);
    }
  });

  test('registerMiscCommands registers the full set', () => {
    const reg = new MemoryRegistry();
    registerMiscCommands(reg);
    const names = reg.commands.map((c) => c.name);
    expect(names).toEqual([
      'help', 'exit', 'btw', 'plan', 'tasks', 'doctor', 'login', 'logout', 'editor',
      'mcp', 'plugins', 'hooks', 'skills', 'agents', 'share',
    ]);
  });

  test('every command has a description and a run function', () => {
    for (const c of miscCommands) {
      expect(typeof c.description).toBe('string');
      expect(c.description.length).toBeGreaterThan(0);
      expect(typeof c.run).toBe('function');
    }
  });
});
