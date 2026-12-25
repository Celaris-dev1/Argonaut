/**
 * shell-mode tests — offline, deterministic.
 *
 * The wave-1 shell tool is exercised through a stub `Tool` in most cases (so
 * tests never spawn a real process) plus one integration test that runs the
 * real `shellTool` against `echo`/`false`/`pwd` — all offline-safe.
 */

import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import { ArgoError, Codes } from '../src/core/errors';
import { EventBus } from '../src/core/event-bus';
import type { Message, ToolOutput } from '../src/core/types';
import { PermissionEngine } from '../src/permissions/engine';
import type { Tool, ToolCtx } from '../src/tools/interface';
import { shellTool } from '../src/tools/shell';
import {
  ShellMode,
  buildShellToolCtx,
  extractCommand,
  formatContextMessage,
  isShellCommand,
  resolveWorkdir,
  type ShellModeHost,
  type SnapshotLike,
  type SessionsLike,
} from '../src/tui/input/shellmode';

/* ------------------------------------------------------------------ */
/* Stubs                                                              */
/* ------------------------------------------------------------------ */

function fakeSnapshot(): SnapshotLike {
  return {
    create: async () => ({ id: 'snap_x', sessionId: 's', createdAt: 0, messageId: 'm' }),
    restore: async () => [],
    list: () => [],
  };
}

function fakeSessions(): SessionsLike & { messages: Message[] } {
  const messages: Message[] = [];
  return {
    messages,
    appendMessage: async (m: Message) => {
      messages.push(m);
    },
  };
}

interface StubCall {
  input: { command: string; description?: string };
  ctx: ToolCtx;
}

/** A shell tool stand-in with scripted outputs / throws. */
function stubShell(script: Array<ToolOutput | Error>): { tool: Tool<any>; calls: StubCall[] } {
  const calls: StubCall[] = [];
  let i = 0;
  const tool: Tool<any> = {
    name: 'shell',
    description: 'stub',
    schema: { type: 'object' },
    async execute(input: any, ctx: ToolCtx): Promise<ToolOutput> {
      calls.push({ input, ctx });
      const step = script[Math.min(i, script.length - 1)] as ToolOutput | Error;
      i += 1;
      if (step instanceof Error) throw step;
      return step;
    },
  };
  return { tool, calls };
}

function makeHost(overrides?: Partial<ShellModeHost>): {
  host: ShellModeHost;
  sessions: ReturnType<typeof fakeSessions>;
  appended: Message[];
  printed: string[];
} {
  const sessions = fakeSessions();
  const appended: Message[] = [];
  const printed: string[] = [];
  const host: ShellModeHost = {
    cwd: '/tmp/argo-test',
    sessionId: 'ses_test',
    permissions: new PermissionEngine({ config: {}, layers: [], invalidKeys: [] }, '/tmp/argo-test'),
    config: { config: {}, layers: [], invalidKeys: [] } as ShellModeHost['config'],
    bus: new EventBus(),
    snapshot: fakeSnapshot(),
    sessions,
    appendContext: (m) => appended.push(m),
    print: (t) => printed.push(t),
    ...overrides,
  };
  return { host, sessions, appended, printed };
}

/* ------------------------------------------------------------------ */
/* Parsing                                                            */
/* ------------------------------------------------------------------ */

describe('shell-mode parsing', () => {
  test('detects bang submissions', () => {
    expect(isShellCommand('!ls')).toBe(true);
    expect(isShellCommand('! ls')).toBe(true);
    expect(isShellCommand('!!ls')).toBe(true);
    expect(isShellCommand('!')).toBe(true);
    expect(isShellCommand('ls')).toBe(false);
    expect(isShellCommand('')).toBe(false);
    expect(isShellCommand(' !ls')).toBe(false); // must start at position 0
  });

  test('extracts the command line', () => {
    expect(extractCommand('!ls -la')).toBe('ls -la');
    expect(extractCommand('!  git status  ')).toBe('git status');
    expect(extractCommand('!!echo hi')).toBe('echo hi');
    expect(extractCommand('!')).toBe('');
    expect(extractCommand('plain')).toBe('');
  });
});

/* ------------------------------------------------------------------ */
/* Formatting                                                         */
/* ------------------------------------------------------------------ */

describe('shell-mode context formatting', () => {
  test('includes the command and output', () => {
    const text = formatContextMessage('echo hi', {
      command: 'echo hi',
      output: 'hi\n',
      truncated: false,
      durationMs: 5,
    });
    expect(text).toContain('[shell] $ echo hi');
    expect(text).toContain('hi');
  });

  test('marks empty output explicitly', () => {
    const text = formatContextMessage('true', {
      command: 'true',
      output: '',
      truncated: false,
      durationMs: 1,
    });
    expect(text).toContain('[no output]');
  });

  test('reports errors with their code', () => {
    const text = formatContextMessage('rm -rf /', {
      command: 'rm -rf /',
      output: '',
      truncated: false,
      durationMs: 1,
      error: { code: Codes.PermissionDenied, message: 'permission denied' },
    });
    expect(text).toContain('[error:permission.denied] permission denied');
  });

  test('notes spilled output files', () => {
    const text = formatContextMessage('cat big.log', {
      command: 'cat big.log',
      output: 'head…',
      truncated: true,
      spilledToFile: '/tmp/argo-test/.argonaut/shell-output/shell_x.log',
      durationMs: 2,
    });
    expect(text).toContain('[output truncated; full output at /tmp/argo-test/.argonaut/shell-output/shell_x.log]');
  });
});

/* ------------------------------------------------------------------ */
/* ShellMode behaviour                                                */
/* ------------------------------------------------------------------ */

describe('ShellMode', () => {
  test('non-bang input is not handled', () => {
    const { host } = makeHost();
    const { tool } = stubShell([{ text: 'ok' }]);
    const sm = new ShellMode(host, tool);
    expect(sm.handles('hello')).toBe(false);
    expect(sm.handles('!ls')).toBe(true);
  });

  test('runs the command through the shell tool with a proper ctx', async () => {
    const { host } = makeHost();
    const { tool, calls } = stubShell([{ text: 'file1\nfile2' }]);
    const sm = new ShellMode(host, tool);

    const result = await sm.run('!ls');

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('file1\nfile2');
    expect(calls.length).toBe(1);
    expect(calls[0]!.input.command).toBe('ls');
    expect(calls[0]!.input.description).toContain('ls');
    expect(calls[0]!.ctx.sessionId).toBe('ses_test');
    expect(calls[0]!.ctx.cwd).toBe('/tmp/argo-test');
    expect(calls[0]!.ctx.permissions).toBe(host.permissions);
    expect(calls[0]!.ctx.config).toBe(host.config);
    expect(calls[0]!.ctx.bus).toBe(host.bus);
  });

  test('appends the output as a context message', async () => {
    const { host, sessions, appended } = makeHost();
    const { tool } = stubShell([{ text: 'hello world' }]);
    const sm = new ShellMode(host, tool);

    const result = await sm.run('!echo hello world');

    expect(appended.length).toBe(1);
    expect(sessions.messages.length).toBe(1);
    const msg = appended[0]!;
    expect(msg.role).toBe('user');
    expect(msg.sessionId).toBe('ses_test');
    expect(msg.parts[0]).toEqual({
      type: 'text',
      text: expect.stringContaining('[shell] $ echo hello world'),
    });
    expect((msg.parts[0] as { text: string }).text).toContain('hello world');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('permission denial is reported, not thrown, and still appends context', async () => {
    const { host, appended } = makeHost();
    const { tool } = stubShell([
      new ArgoError(Codes.PermissionDenied, 'permission denied for shell(rm *)'),
    ]);
    const sm = new ShellMode(host, tool);

    const result = await sm.run('!rm -rf build');

    expect(result.error).toBeDefined();
    expect(result.error!.code).toBe(Codes.PermissionDenied);
    expect(appended.length).toBe(1);
    const text = (appended[0]!.parts[0] as { text: string }).text;
    expect(text).toContain('[error:permission.denied]');
    expect(text).toContain('permission denied');
  });

  test('empty command is a soft error', async () => {
    const { host, appended, printed } = makeHost();
    const { tool, calls } = stubShell([{ text: 'never' }]);
    const sm = new ShellMode(host, tool);

    const result = await sm.run('!');

    expect(calls.length).toBe(0);
    expect(result.error).toBeDefined();
    expect(appended.length).toBe(1);
    expect(printed.some((p) => p.includes('empty command'))).toBe(true);
  });

  test('keeps a session command history', async () => {
    const { host } = makeHost();
    const { tool } = stubShell([{ text: 'a' }, { text: 'b' }]);
    const sm = new ShellMode(host, tool);

    await sm.run('!echo a');
    await sm.run('!echo b');

    expect(sm.commands()).toEqual(['echo a', 'echo b']);
  });

  test('prints the command line before running', async () => {
    const { host, printed } = makeHost();
    const { tool } = stubShell([{ text: '' }]);
    const sm = new ShellMode(host, tool);

    await sm.run('!git status');
    expect(printed[0]).toBe('$ git status');
  });

  test('requires a shell tool', () => {
    const { host } = makeHost();
    expect(() => new ShellMode(host as never)).toThrow();
  });

  test('survives a failing session store', async () => {
    const { host, appended } = makeHost({
      sessions: { appendMessage: async () => { throw new Error('disk full'); } },
    });
    const { tool } = stubShell([{ text: 'out' }]);
    const sm = new ShellMode(host, tool);

    const result = await sm.run('!echo out');
    expect(result.output).toBe('out');
    expect(appended.length).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Real shell tool integration (offline commands only)                */
/* ------------------------------------------------------------------ */

describe('shell-mode with the real shell tool', () => {
  test('captures stdout and exit status', async () => {
    const { host, appended } = makeHost({ cwd: process.cwd() });
    const sm = new ShellMode(host, shellTool as unknown as Tool<any>);

    const result = await sm.run('!echo argonaut-shell-mode');

    expect(result.error).toBeUndefined();
    expect(result.output).toContain('argonaut-shell-mode');
    const text = (appended[0]!.parts[0] as { text: string }).text;
    expect(text).toContain('argonaut-shell-mode');
  });

  test('reports non-zero exit codes', async () => {
    const { host } = makeHost({ cwd: process.cwd() });
    const sm = new ShellMode(host, shellTool as unknown as Tool<any>);

    const result = await sm.run('!false');
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('[exit code: 1]');
  });

  test('permission engine can deny a command before it runs', async () => {
    const engine = new PermissionEngine(
      {
        config: {
          permissions: {
            rules: [{ action: 'shell', pattern: 'shell(rm *)', effect: 'deny' }],
          },
        },
        layers: [],
        invalidKeys: [],
      },
      process.cwd(),
    );
    const { host, appended } = makeHost({ cwd: process.cwd(), permissions: engine });
    const sm = new ShellMode(host, shellTool as unknown as Tool<any>);

    const result = await sm.run('!rm -rf /tmp/argo-never');
    expect(result.error?.code).toBe(Codes.PermissionDenied);
    expect(appended.length).toBe(1);
  });

  test('permission engine allows an explicitly permitted command', async () => {
    const engine = new PermissionEngine(
      {
        config: {
          permissions: {
            rules: [{ action: 'shell', pattern: 'shell(echo *)', effect: 'allow' }],
          },
        },
        layers: [],
        invalidKeys: [],
      },
      process.cwd(),
    );
    const { host } = makeHost({ cwd: process.cwd(), permissions: engine });
    const sm = new ShellMode(host, shellTool as unknown as Tool<any>);

    const result = await sm.run('!echo allowed');
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('allowed');
  });
});

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

describe('shell-mode helpers', () => {
  test('resolveWorkdir', () => {
    expect(resolveWorkdir('/a')).toBe(resolve('/a'));
    expect(resolveWorkdir('/a', 'b')).toBe(resolve('/a/b'));
    expect(resolveWorkdir('/a', '/c')).toBe(resolve('/c'));
  });

  test('buildShellToolCtx defaults the signal', () => {
    const { host } = makeHost();
    const ctx = buildShellToolCtx(host);
    expect(ctx.signal.aborted).toBe(false);
    expect((ctx.snapshot as unknown as SnapshotLike)).toBe(host.snapshot);
  });
});
