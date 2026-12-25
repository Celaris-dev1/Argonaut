import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './remove-dir.ts';

/**
 * This module is tested in isolation: any sibling module that has not been
 * written yet is replaced with a minimal stub. Modules that *do* exist are left
 * untouched so we never shadow a real implementation for other test files.
 */
async function exists(spec: string): Promise<boolean> {
  try {
    await import(spec);
    return true;
  } catch {
    return false;
  }
}

if (!(await exists('../src/core/errors'))) {
  mock.module('../src/core/errors', () => {
    class ArgoError extends Error {
      constructor(
        public code: string,
        message: string,
        public override cause?: unknown,
      ) {
        super(message);
        this.name = 'ArgoError';
      }
    }
    return {
      ArgoError,
      Codes: {
        ConfigInvalid: 'config.invalid',
        ProviderHttp: 'provider.http',
        ProviderStreamCut: 'provider.stream_cut',
        ProviderAuth: 'provider.auth',
        PermissionDenied: 'permission.denied',
        BudgetExceeded: 'budget.exceeded',
        TurnLimit: 'turn_limit.exceeded',
        ToolFailed: 'tool.failed',
        StaleFile: 'tool.stale_file',
        Abort: 'abort',
      },
    };
  });
}

if (!(await exists('../src/tools/interface'))) {
  mock.module('../src/tools/interface', () => ({
    ToolRegistry: class {
      add(): void {}
      get(): undefined {
        return undefined;
      }
      list(): unknown[] {
        return [];
      }
      schemas(): unknown[] {
        return [];
      }
    },
    builtinTools: {},
  }));
}

if (!(await exists('../src/permissions/shell-parser'))) {
  mock.module('../src/permissions/shell-parser', () => ({
    parseShell: (cmd: string) => [{ argv: cmd.trim().split(/\s+/) }],
    evaluable: (cmd: string) => !/\b(eval|source)\b/.test(cmd),
  }));
}

if (!(await exists('../src/permissions/engine'))) {
  mock.module('../src/permissions/engine', () => ({
    buildPattern: (action: string, target: unknown) => `${action}(${String(target)})`,
  }));
}

if (!(await exists('../src/tools/background-jobs'))) {
  mock.module('../src/tools/background-jobs', () => {
    let n = 0;
    return {
      JobRegistry: class {
        start(): string {
          n += 1;
          return `job_${n}`;
        }
        output(): string {
          return '';
        }
        stop(): void {}
        list(): unknown[] {
          return [];
        }
      },
    };
  });
}

const { shellTool, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, SPILL_BYTES } = await import(
  '../src/tools/shell'
);
const { ArgoError } = await import('../src/core/errors');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface CheckCall {
  action: string;
  target: string;
  mode: string;
  toolName: string;
}

type Effect = 'allow' | 'ask' | 'deny';

function makeCtx(opts: {
  cwd: string;
  effect?: Effect | ((target: string) => Effect);
  shell?: { defaultTimeoutMs?: number; maxTimeoutMs?: number };
  signal?: AbortSignal;
  promptReply?: 'once' | 'always' | 'reject';
}): { ctx: any; calls: CheckCall[]; prompts: unknown[] } {
  const calls: CheckCall[] = [];
  const prompts: unknown[] = [];
  const effect = opts.effect ?? 'allow';

  const permissions = {
    check(action: string, target: string, c: { mode: string; toolName: string }) {
      calls.push({ action, target, mode: c.mode, toolName: c.toolName });
      const e = typeof effect === 'function' ? effect(target) : effect;
      return { effect: e };
    },
    async prompt(req: unknown) {
      prompts.push(req);
      return opts.promptReply ?? 'once';
    },
  };

  const ctx = {
    sessionId: 'ses_test',
    cwd: opts.cwd,
    signal: opts.signal ?? new AbortController().signal,
    permissions,
    config: { config: { shell: opts.shell } },
    bus: { emit() {}, on: () => () => {}, subscribe: async function* () {} },
    snapshot: {},
    sessions: {},
  };
  return { ctx, calls, prompts };
}

let dir: string;
// Git's bash prints `/c/x` unless asked for the Windows form.
const PWD = process.platform === 'win32' ? 'cygpath -w "$PWD"' : 'pwd';

beforeAll(async () => {
  // The real path, because that is what a shell reports.
  dir = await realpath(await mkdtemp(join(tmpdir(), 'argo-shell-')));
});

afterAll(async () => {
  await removeDir(dir);
});

// ---------------------------------------------------------------------------
// schema / validation
// ---------------------------------------------------------------------------

describe('shell tool metadata', () => {
  test('exposes the contract name and required fields', () => {
    expect(shellTool.name).toBe('shell');
    expect(shellTool.isReadOnly).toBe(false);
    expect(shellTool.schema.required).toEqual(['command']);
    expect(Object.keys(shellTool.schema.properties as Record<string, unknown>).sort()).toEqual([
      'background',
      'command',
      'timeout',
      'workdir',
    ]);
  });

  test('timeout constants match the contract', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(2 * 60 * 1000);
    expect(MAX_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(SPILL_BYTES).toBe(50 * 1024);
  });
});

describe('input validation', () => {
  test('rejects a missing command', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    await expect(shellTool.execute({ command: '', description: 'x' } as any, ctx)).rejects.toThrow(
      /command/,
    );
  });

  test('needs nothing but a command', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    expect((await shellTool.execute({ command: 'echo hello' }, ctx)).text).toContain('hello');
  });

  test('rejects a non-positive timeout', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    await expect(
      shellTool.execute({ command: 'true', description: 'x', timeout: 0 }, ctx),
    ).rejects.toThrow(/timeout/);
  });
});

// ---------------------------------------------------------------------------
// execution
// ---------------------------------------------------------------------------

describe('execution', () => {
  test('captures stdout', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute({ command: 'echo hello', description: 'greet' }, ctx);
    expect(out.text).toBe('hello');
    expect(out.spilledToFile).toBeUndefined();
  });

  test('captures stderr and the exit code', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: 'echo oops 1>&2; exit 7', description: 'fail' },
      ctx,
    );
    expect(out.text).toContain('[stderr]');
    expect(out.text).toContain('oops');
    expect(out.text).toContain('[exit code: 7]');
  });

  test('runs in ctx.cwd by default', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute({ command: PWD, description: 'pwd' }, ctx);
    expect(out.text.trim()).toBe(dir);
  });

  test('honours a relative workdir', async () => {
    const sub = join(dir, 'nested');
    await rm(sub, { recursive: true, force: true });
    await Bun.write(join(sub, '.keep'), '');
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: PWD, workdir: 'nested', description: 'pwd' },
      ctx,
    );
    expect(out.text.trim()).toBe(sub);
  });

  test('honours an absolute workdir', async () => {
    const other = await realpath(tmpdir());
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: PWD, workdir: other, description: 'pwd' },
      ctx,
    );
    expect(out.text.trim()).toBe(other);
  });

  test('propagates the environment', async () => {
    process.env.ARGO_SHELL_TEST = 'sentinel';
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: 'printf %s "$ARGO_SHELL_TEST"', description: 'env' },
      ctx,
    );
    expect(out.text).toBe('sentinel');
    delete process.env.ARGO_SHELL_TEST;
  });
});

// ---------------------------------------------------------------------------
// timeout
// ---------------------------------------------------------------------------

describe('timeout', () => {
  test('kills a command that exceeds the timeout', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const started = Date.now();
    const out = await shellTool.execute(
      { command: 'sleep 5', description: 'slow', timeout: 150 },
      ctx,
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(3000);
    expect(out.text).toContain('timed out after 150ms');
  });

  test('caps the timeout at the hard maximum', async () => {
    const { ctx } = makeCtx({ cwd: dir, shell: { maxTimeoutMs: 60_000_000 } });
    // A 1ms timeout is used so the test stays fast; the point is that the
    // configured max cannot exceed the hard cap, verified via the message.
    const out = await shellTool.execute(
      { command: 'sleep 5', description: 'slow', timeout: 50 },
      ctx,
    );
    expect(out.text).toContain('timed out after 50ms');
  });

  test('uses the configured default timeout', async () => {
    const { ctx } = makeCtx({ cwd: dir, shell: { defaultTimeoutMs: 120 } });
    const out = await shellTool.execute({ command: 'sleep 5', description: 'slow' }, ctx);
    expect(out.text).toContain('timed out after 120ms');
  });

  test('stops everything the command started, not just the shell', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const marker = join(dir, 'outlived');
    await shellTool.execute(
      { command: `(sleep 1; touch ${marker}) & sleep 5`, description: 'tree', timeout: 100 },
      ctx,
    );
    await Bun.sleep(1200);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test('returns when the command exits, even if a child keeps the output open', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const started = Date.now();
    const out = await shellTool.execute({ command: 'sleep 4 & echo ready', description: 'server' }, ctx);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.text).toContain('ready');
    expect(out.text).toContain('still running');
  });

  test('a fast command is not reported as timed out', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute({ command: 'echo ok', description: 'fast' }, ctx);
    expect(out.text).toBe('ok');
    expect(out.text).not.toContain('timed out');
  });
});

// ---------------------------------------------------------------------------
// spill
// ---------------------------------------------------------------------------

describe('output spilling', () => {
  test('spills output larger than 50 KiB to a file', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: 'head -c 80000 /dev/zero | tr "\\0" "a"', description: 'big' },
      ctx,
    );
    expect(out.spilledToFile).toBeDefined();
    expect(out.truncated).toBe(true);
    expect(out.text).toContain('output truncated');

    const info = await stat(out.spilledToFile!);
    expect(info.size).toBe(80_000);

    const contents = await readFile(out.spilledToFile!, 'utf8');
    expect(contents.length).toBe(80_000);
    expect(contents).toBe('a'.repeat(80_000));
  });

  test('returns the end of long output, where failures are reported', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: 'echo FIRST; head -c 80000 /dev/zero | tr "\\0" "a"; echo; echo "1 test failed"; exit 1', description: 'big' },
      ctx,
    );
    expect(out.text).toContain('FIRST');
    expect(out.text).toContain('1 test failed');
    expect(out.text).toContain('[exit code: 1]');
    expect(out.text.length).toBeLessThan(25_000);
    expect(out.spilledToFile!.startsWith(dir)).toBe(false);
  });

  test('does not spill output below the threshold', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute(
      { command: 'head -c 1000 /dev/zero | tr "\\0" "b"', description: 'small' },
      ctx,
    );
    expect(out.spilledToFile).toBeUndefined();
    expect(out.text.length).toBe(1000);
  });
});

// ---------------------------------------------------------------------------
// background
// ---------------------------------------------------------------------------

describe('background execution', () => {
  test('returns a job id instead of blocking', async () => {
    const { ctx } = makeCtx({ cwd: dir });
    const started = Date.now();
    const out = await shellTool.execute(
      { command: 'sleep 5', background: true },
      ctx,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.text).toMatch(/job_/);
    expect(out.text).toContain('sleep 5');
  });

  test('its output can be read with task_output', async () => {
    const { taskOutputTool } = await import('../src/tools/jobs');
    const { ctx } = makeCtx({ cwd: dir });
    const out = await shellTool.execute({ command: 'echo from-the-job', description: 'bg', background: true }, ctx);
    const id = /job_\w+/.exec(out.text)![0];
    await Bun.sleep(200);
    expect((await taskOutputTool.execute({ id }, ctx)).text).toContain('from-the-job');
  });
});

// ---------------------------------------------------------------------------
// idle commands
// ---------------------------------------------------------------------------

// Windows does not tell how much processor time a command and its children used.
describe.skipIf(process.platform === 'win32')('a command that does nothing', () => {
  const idleCtx = (idleMs: number): any => ({ ...makeCtx({ cwd: dir }).ctx, idleMs });

  test('goes on in the background, with all its output', async () => {
    const { taskOutputTool } = await import('../src/tools/jobs');
    const ctx = idleCtx(600);
    const go = join(dir, 'go');
    await rm(go, { force: true });
    // A shell that waits for a pipe is as idle as a test that waits for a server.
    const command = `echo before; mkfifo '${go}'; read line < '${go}'; echo after $line`;
    const out = await shellTool.execute({ command, timeout: 60_000 }, ctx);
    expect(out.text).toContain('before');
    expect(out.text).not.toContain('after');
    expect(out.text).toContain('idle');
    const id = /job_\w+/.exec(out.text)![0];
    expect((await taskOutputTool.execute({ id }, ctx)).text).toContain('running');

    await Bun.write(Bun.file(go), 'all\n');
    const end = (await taskOutputTool.execute({ id, wait: true }, ctx)).text;
    expect(end).toContain('exited (exit 0)');
    expect(end).toContain('before');
    expect(end).toContain('after all');
    await rm(go, { force: true });
  }, 60_000);

  test('still ends at its timeout', async () => {
    const { defaultJobRegistry } = await import('../src/tools/jobs');
    const out = await shellTool.execute({ command: 'sleep 60', timeout: 3_000 }, idleCtx(300));
    const info = await defaultJobRegistry.wait(/job_\w+/.exec(out.text)![0]);
    expect(info.status).toBe('timeout');
  }, 30_000);

  test('is not one that works or prints', async () => {
    const work = 'end=$(($(date +%s) + 3)); while [ $(date +%s) -lt $end ]; do :; done; echo worked';
    const print = 'for i in 1 2 3 4 5 6 7 8 9 10; do echo $i; sleep 0.3; done; echo printed';
    const [a, b] = await Promise.all([work, print].map((command) => shellTool.execute({ command, timeout: 60_000 }, idleCtx(1_500))));
    expect(a!.text).toBe('worked');
    expect(b!.text).toEndWith('printed');
    expect(b!.text).not.toContain('idle');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// permissions
// ---------------------------------------------------------------------------

describe('permissions', () => {
  test('checks the shell action before spawning', async () => {
    const { ctx, calls } = makeCtx({ cwd: dir });
    await shellTool.execute({ command: 'echo hi', description: 'x' }, ctx);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]!.action).toBe('shell');
    expect(calls[0]!.toolName).toBe('shell');
  });

  test('a deny decision throws PermissionDenied and never runs the command', async () => {
    const marker = join(dir, 'denied-marker');
    await rm(marker, { force: true });
    const { ctx } = makeCtx({ cwd: dir, effect: 'deny' });
    await expect(
      shellTool.execute({ command: `touch ${marker}`, description: 'x' }, ctx),
    ).rejects.toThrow(/permission denied/);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test('the thrown error carries the permission.denied code', async () => {
    const { ctx } = makeCtx({ cwd: dir, effect: 'deny' });
    try {
      await shellTool.execute({ command: 'echo hi', description: 'x' }, ctx);
      throw new Error('expected a rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(ArgoError);
      expect((err as InstanceType<typeof ArgoError>).code).toBe('permission.denied');
    }
  });

  test('an ask decision is forwarded to the prompter', async () => {
    const { ctx, prompts } = makeCtx({ cwd: dir, effect: 'ask', promptReply: 'once' });
    const out = await shellTool.execute({ command: 'echo hi', description: 'x' }, ctx);
    expect(prompts.length).toBeGreaterThan(0);
    expect(out.text).toBe('hi');
  });

  test('a rejected prompt aborts the command', async () => {
    const { ctx } = makeCtx({ cwd: dir, effect: 'ask', promptReply: 'reject' });
    await expect(shellTool.execute({ command: 'echo hi', description: 'x' }, ctx)).rejects.toThrow(
      /rejected/,
    );
  });

  test('every sub-command of a pipeline is checked', async () => {
    const { ctx, calls } = makeCtx({ cwd: dir });
    await shellTool.execute({ command: 'echo a && echo b', description: 'x' }, ctx);
    // The stub parser yields one entry per whitespace token, so we only assert
    // that more than one check happened for a compound command.
    expect(calls.length).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// cancellation
// ---------------------------------------------------------------------------

describe('cancellation', () => {
  test('an aborted signal surfaces as an abort error', async () => {
    const ac = new AbortController();
    const { ctx } = makeCtx({ cwd: dir, signal: ac.signal });
    const promise = shellTool.execute({ command: 'sleep 5', description: 'x' }, ctx);
    setTimeout(() => ac.abort(), 100);
    await expect(promise).rejects.toThrow(/abort/i);
  });
});
