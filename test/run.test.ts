import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { headlessMain, type HeadlessDepsOverride } from '../src/cli/run';
import { ArgoError, Codes } from '../src/core/errors';
import type { CliArgs } from '../src/cli/args';

/* ------------------------------------------------------------------ */
/* stub world                                                          */
/* ------------------------------------------------------------------ */

interface Harness {
  deps: HeadlessDepsOverride;
  out: string[];
  err: string[];
  calls: {
    loadConfig: any[];
    loadInstructions: number;
    loadSkills: number;
    loadCommands: number;
    runLoop: any[];
    created: any[];
    final: any[];
    attached: any[];
    schemas: any[];
    interrupts: number;
    closed: number;
  };
  stdin: string;
  piped: boolean;
}

function makeHarness(over: Partial<HeadlessDepsOverride> = {}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Harness['calls'] = {
    loadConfig: [],
    loadInstructions: 0,
    loadSkills: 0,
    loadCommands: 0,
    runLoop: [],
    created: [],
    final: [],
    attached: [],
    schemas: [],
    interrupts: 0,
    closed: 0,
  };

  const h: Harness = { deps: {}, out, err, calls, stdin: '', piped: false };

  const store = {
    create: async (meta: any) => {
      calls.created.push(meta);
      return { ...meta, createdAt: 1, updatedAt: 1 };
    },
    fork: async (id: string) => ({ id: 'ses_fork', projectDir: '/tmp', title: 'f', agent: 'build', model: 'm', createdAt: 1, updatedAt: 1, archived: false, forkOf: id }),
    appendMessage: async () => {},
  };

  const writer = {
    attach: (bus: any, sid: string) => calls.attached.push([bus, sid]),
    final: (r: any) => calls.final.push(r),
  };

  const tools = {
    schemas: (a?: string[], d?: string[]) => {
      calls.schemas.push([a, d]);
      return [];
    },
  };

  const steering = {
    interrupt: () => {
      calls.interrupts += 1;
    },
  };

  h.deps = {
    cwd: () => '/work',
    env: {},
    stdout: (c) => out.push(c),
    stderr: (c) => err.push(c),
    stdinIsPiped: () => h.piped,
    readStdin: async (max: number) => {
      if (Buffer.byteLength(h.stdin) > max) {
        throw new ArgoError(Codes.ConfigInvalid, `stdin payload exceeds ${max} bytes (10 MiB limit)`);
      }
      return h.stdin;
    },

    loadConfig: async (opts: any) => {
      calls.loadConfig.push(opts);
      return { config: { model: 'fake/one' }, layers: [], invalidKeys: [] };
    },
    resolvePaths: () => ({ data: '/d', config: '/c', cache: '/ca', log: '/l', db: '/d/db.sqlite' }),
    ensureDirs: async () => {},

    openDb: () => ({ close: () => (calls.closed += 1) }),
    createSessionStore: () => store,
    createSnapshotStore: () => ({}),
    createPermissionEngine: () => ({}),
    createPrompter: () => ({ ask: async () => 'once' }),
    createToolRegistry: () => tools,
    createAgentRegistry: () => ({ resolve: (n: string) => ({ name: n }), list: () => [] }),
    createSteering: () => steering,
    createBudget: () => ({}),
    createOutputWriter: () => writer,

    loadInstructions: async () => {
      calls.loadInstructions += 1;
      return ['INSTR'];
    },
    loadSkills: async () => {
      calls.loadSkills += 1;
      return [];
    },
    loadCommands: async () => {
      calls.loadCommands += 1;
      return [];
    },

    runLoop: async (opts: any) => {
      calls.runLoop.push(opts);
      return {
        lastMessageId: 'msg_1',
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        costUsd: 0.01,
        permissionDenials: [],
        stopReason: 'end',
        result: 'done',
      };
    },
    resolveChain: async (model: string) => [{ spec: model }],

    bus: { emit: () => {}, on: () => () => {} },
    newId: (p: string) => `${p}1`,
    resolveSession: async () => null,
    ...over,
  };

  return h;
}

function args(over: Partial<CliArgs['flags']> = {}, prompt = 'hello'): CliArgs {
  return { prompt, flags: { ...over } };
}

/* ------------------------------------------------------------------ */
/* tests                                                               */
/* ------------------------------------------------------------------ */

describe('headlessMain — happy path', () => {
  test('runs the loop and returns 0', async () => {
    const h = makeHarness();
    const code = await headlessMain(args(), h.deps);

    expect(code).toBe(0);
    expect(h.calls.runLoop).toHaveLength(1);
    expect(h.calls.final).toHaveLength(1);
    expect(h.calls.final[0].result).toBe('done');
    expect(h.calls.final[0].session_id).toBe('ses_1');
    expect(h.calls.closed).toBe(1);
  });

  test('creates a session with the resolved model and agent', async () => {
    const h = makeHarness();
    await headlessMain(args({ agent: 'plan' }), h.deps);

    expect(h.calls.created).toHaveLength(1);
    expect(h.calls.created[0].model).toBe('fake/one');
    expect(h.calls.created[0].agent).toBe('plan');
    expect(h.calls.created[0].projectDir).toBe(resolve('/work'));
  });

  test('passes the prompt through to the loop as a user message', async () => {
    const h = makeHarness();
    await headlessMain(args({}, 'fix the bug'), h.deps);

    const opts = h.calls.runLoop[0];
    expect(opts.chain).toEqual([{ spec: 'fake/one' }]);
    expect(opts.effort).toBeUndefined();
  });

  test('attaches the output writer to the bus for the session', async () => {
    const h = makeHarness();
    await headlessMain(args(), h.deps);
    expect(h.calls.attached).toHaveLength(1);
    expect(h.calls.attached[0][1]).toBe('ses_1');
  });
});

describe('headlessMain — prompt sourcing', () => {
  test('reads the prompt from piped stdin', async () => {
    const h = makeHarness();
    h.piped = true;
    h.stdin = '  from stdin  ';

    const code = await headlessMain({ flags: {} }, h.deps);
    expect(code).toBe(0);
    expect(h.calls.runLoop).toHaveLength(1);
  });

  test('argv prompt wins over stdin', async () => {
    const h = makeHarness();
    h.piped = true;
    h.stdin = 'stdin text';
    await headlessMain(args({}, 'argv text'), h.deps);
    expect(h.calls.runLoop).toHaveLength(1);
  });

  test('rejects an empty prompt with exit 2', async () => {
    const h = makeHarness();
    const code = await headlessMain({ flags: {} }, h.deps);
    expect(code).toBe(2);
    expect(h.err.join('')).toContain('no prompt');
  });

  test('rejects stdin over 10 MiB with exit 2', async () => {
    const h = makeHarness();
    h.piped = true;
    h.stdin = 'x'.repeat(10 * 1024 * 1024 + 1);
    const code = await headlessMain({ flags: {} }, h.deps);
    expect(code).toBe(2);
    expect(h.err.join('')).toContain('10 MiB');
  });
});

describe('headlessMain — config and flags', () => {
  test('requires a model when another provider is configured', async () => {
    const h = makeHarness({
      loadConfig: async () => ({
        config: { providers: { anthropic: { apiKey: 'k' } } },
        layers: [],
        invalidKeys: [],
      }),
    });
    const code = await headlessMain(args(), h.deps);
    expect(code).toBe(2);
    expect(h.err.join('')).toContain('no model');
  });

  test('uses the free anon Qwen default when no other provider is configured', async () => {
    const home = await mkdtemp(join(tmpdir(), 'argonaut-run-'));
    try {
      const h = makeHarness({
        env: { HOME: home, ARGO_HOME: join(home, 'argo') },
        loadConfig: async () => ({ config: {}, layers: [], invalidKeys: [] }),
      });
      await headlessMain(args(), h.deps);
      expect(h.calls.created[0].model).toBe('argo/qwen4-35b-a3b-abliterated');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test('--model overrides config', async () => {
    const h = makeHarness();
    await headlessMain(args({ model: 'other/two' }), h.deps);
    expect(h.calls.created[0].model).toBe('other/two');
  });

  test('forwards --settings to the config loader', async () => {
    const h = makeHarness();
    await headlessMain(args({ settings: '/s.json' }), h.deps);
    expect(h.calls.loadConfig[0].cliSettings).toBe('/s.json');
  });

  test('--bare skips instructions, skills and commands', async () => {
    const h = makeHarness();
    await headlessMain(args({ bare: true }), h.deps);
    expect(h.calls.loadInstructions).toBe(0);
    expect(h.calls.loadSkills).toBe(0);
    expect(h.calls.loadCommands).toBe(0);
  });

  test('non-bare loads instructions, skills and commands', async () => {
    const h = makeHarness();
    await headlessMain(args(), h.deps);
    expect(h.calls.loadInstructions).toBe(1);
    expect(h.calls.loadSkills).toBe(1);
    expect(h.calls.loadCommands).toBe(1);
    expect(h.calls.runLoop[0].instructions).toEqual(['INSTR']);
  });

  test('--bare sends no instructions to the loop', async () => {
    const h = makeHarness();
    await headlessMain(args({ bare: true }), h.deps);
    expect(h.calls.runLoop[0].instructions).toEqual([]);
    expect(h.calls.runLoop[0].skills).toEqual([]);
  });

  test('--add-dir is resolved and stored on the config', async () => {
    const h = makeHarness();
    await headlessMain(args({ addDir: ['lib', '/abs/dir'] }), h.deps);
    const cfg = h.calls.runLoop[0].cfg.config;
    expect(cfg.experimental.addDirs).toEqual([resolve('/work/lib'), resolve('/abs/dir')]);
  });

  test('--mode is forwarded to the prompter and loop', async () => {
    const h = makeHarness();
    let seen: string | undefined;
    h.deps.createPrompter = (m: any) => {
      seen = m;
      return { ask: async () => 'once' };
    };
    await headlessMain(args({ mode: 'yolo' }), h.deps);
    expect(seen).toBe('yolo');
  });

  test('allowed and disallowed tools reach the registry and loop', async () => {
    const h = makeHarness();
    await headlessMain(args({ allowedTools: ['read'], disallowedTools: ['shell'] }), h.deps);
    expect(h.calls.schemas[0]).toEqual([['read'], ['shell']]);
    expect(h.calls.runLoop[0].allowedTools).toEqual(['read']);
    expect(h.calls.runLoop[0].disallowedTools).toEqual(['shell']);
  });

  test('--tools takes precedence over --allowed-tools', async () => {
    const h = makeHarness();
    await headlessMain(args({ tools: ['grep'], allowedTools: ['read'] }), h.deps);
    expect(h.calls.schemas[0][0]).toEqual(['grep']);
  });

  test('--no-session-persistence uses an in-memory db', async () => {
    const h = makeHarness();
    let dbPath: string | undefined;
    h.deps.openDb = (p: string) => {
      dbPath = p;
      return { close: () => {} };
    };
    await headlessMain(args({ noSessionPersistence: true }), h.deps);
    expect(dbPath).toBe(':memory:');
  });

  test('budget limits are forwarded', async () => {
    const h = makeHarness();
    let limits: any;
    h.deps.createBudget = (l: any) => {
      limits = l;
      return {};
    };
    await headlessMain(args({ maxTurns: 4, maxBudgetUsd: 2.5 }), h.deps);
    expect(limits).toEqual({ maxTurns: 4, maxBudgetUsd: 2.5 });
  });
});

describe('headlessMain — system prompt variants', () => {
  test('inline system prompt and append lead the instruction list', async () => {
    const h = makeHarness();
    await headlessMain(args({ systemPrompt: 'SYS', appendSystemPrompt: 'APP' }), h.deps);
    expect(h.calls.runLoop[0].instructions).toEqual(['SYS', 'APP', 'INSTR']);
  });

  test('system prompt file replaces the inline prompt but keeps the append', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'argo-run-'));
    try {
      const file = join(dir, 'sys.md');
      await writeFile(file, 'FROM FILE', 'utf8');
      const h = makeHarness();
      await headlessMain(args({ systemPrompt: 'IGNORED', systemPromptFile: file, appendSystemPrompt: 'APP' }), h.deps);
      expect(h.calls.runLoop[0].instructions).toEqual(['IGNORED', 'APP', 'INSTR']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('system prompt file is read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'argo-run-'));
    try {
      const file = join(dir, 'sys.md');
      await writeFile(file, 'FROM FILE', 'utf8');
      const h = makeHarness();
      const code = await headlessMain(args({ systemPromptFile: file }), h.deps);
      expect(code).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('missing system prompt file exits 2', async () => {
    const h = makeHarness();
    const code = await headlessMain(args({ systemPromptFile: '/nope/missing.md' }), h.deps);
    expect(code).toBe(2);
    expect(h.err.join('')).toContain('system prompt file');
  });
});

describe('headlessMain — sessions', () => {
  test('--resume with no match exits 2', async () => {
    const h = makeHarness();
    const code = await headlessMain(args({ resume: 'ses_x' }), h.deps);
    expect(code).toBe(2);
    expect(h.err.join('')).toContain('no session matching');
  });

  test('--resume reuses the found session', async () => {
    const h = makeHarness({
      resolveSession: async () => ({
        id: 'ses_old',
        projectDir: '/work',
        title: 't',
        agent: 'build',
        model: 'fake/one',
        createdAt: 1,
        updatedAt: 1,
        archived: false,
      }),
    });
    const code = await headlessMain(args({ resume: 'ses_old' }), h.deps);
    expect(code).toBe(0);
    expect(h.calls.created).toHaveLength(0);
    expect(h.calls.final[0].session_id).toBe('ses_old');
  });

  test('--fork-session forks the found session', async () => {
    const h = makeHarness({
      resolveSession: async () => ({
        id: 'ses_old',
        projectDir: '/work',
        title: 't',
        agent: 'build',
        model: 'fake/one',
        createdAt: 1,
        updatedAt: 1,
        archived: false,
      }),
    });
    const code = await headlessMain(args({ forkSession: 'ses_old' }), h.deps);
    expect(code).toBe(0);
    expect(h.calls.final[0].session_id).toBe('ses_fork');
  });

  test('--session-id is honoured', async () => {
    const h = makeHarness();
    await headlessMain(args({ sessionId: 'ses_fixed' }), h.deps);
    expect(h.calls.created[0].id).toBe('ses_fixed');
  });
});

describe('headlessMain — exit codes', () => {
  const cases: Array<[string, unknown, number]> = [
    ['config invalid', new ArgoError(Codes.ConfigInvalid, 'bad'), 2],
    ['budget exceeded', new ArgoError(Codes.BudgetExceeded, 'broke'), 3],
    ['turn limit', new ArgoError(Codes.TurnLimit, 'too many'), 3],
    ['abort', new ArgoError(Codes.Abort, 'stopped'), 143],
    ['provider http', new ArgoError(Codes.ProviderHttp, 'boom'), 1],
    ['plain error', new Error('boom'), 1],
  ];

  for (const [name, thrown, expected] of cases) {
    test(`${name} maps to ${expected}`, async () => {
      const h = makeHarness({
        runLoop: async () => {
          throw thrown;
        },
      });
      const code = await headlessMain(args(), h.deps);
      expect(code).toBe(expected);
      expect(h.err.join('')).toContain('argonaut:');
    });
  }

  test('stop reasons map to exit codes', async () => {
    const reasons: Array<[string, number]> = [
      ['end', 0],
      ['step_cap', 0],
      ['interrupt', 143],
      ['budget', 3],
      ['turn_limit', 3],
      ['error', 1],
    ];
    for (const [stopReason, expected] of reasons) {
      const h = makeHarness({
        runLoop: async () => ({
          lastMessageId: 'msg_1',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          costUsd: 0,
          permissionDenials: [],
          stopReason,
          result: '',
        }),
      });
      expect(await headlessMain(args(), h.deps)).toBe(expected);
    }
  });

  test('db is closed even when the loop throws', async () => {
    const h = makeHarness({
      runLoop: async () => {
        throw new Error('nope');
      },
    });
    await headlessMain(args(), h.deps);
    expect(h.calls.closed).toBe(1);
  });
});

describe('headlessMain — json schema', () => {
  test('applies a schema file to the tool registry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'argo-run-'));
    try {
      const file = join(dir, 'schema.json');
      await writeFile(file, JSON.stringify({ type: 'object' }), 'utf8');
      const h = makeHarness();
      let applied: any;
      h.deps.applyJsonSchema = (s: any) => {
        applied = s;
      };
      const code = await headlessMain(args({ jsonSchema: file }), h.deps);
      expect(code).toBe(0);
      expect(applied).toEqual({ type: 'object' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('invalid schema json exits 2', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'argo-run-'));
    try {
      const file = join(dir, 'schema.json');
      await writeFile(file, '{not json', 'utf8');
      const h = makeHarness();
      const code = await headlessMain(args({ jsonSchema: file }), h.deps);
      expect(code).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
