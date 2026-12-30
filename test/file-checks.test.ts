/** Hooks, formatters and language servers: the programs that run around the model's work. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatFile } from '../src/core/format.ts';
import { Hooks } from '../src/core/hooks.ts';
import { diagnose, stopServers } from '../src/core/lsp.ts';

let dir: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'argo-checks-')));
});
afterAll(async () => {
  await stopServers();
  await rm(dir, { recursive: true, force: true });
});

describe('hooks', () => {
  const hooks = (command: string, matcher?: string, timeout?: number) =>
    new Hooks({ PreToolUse: [{ matcher, hooks: [{ type: 'command', command, timeout }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] }, dir, 's1');
  const call = { tool_name: 'shell', tool_input: { command: 'rm x' } };

  test('get the event on stdin; exit code 2 blocks with the reason', async () => {
    const result = await hooks('grep -q "rm x" && echo "not that" >&2 && exit 2').run('PreToolUse', call);
    expect(result.block).toBe('not that');
  });

  test('can answer in JSON', async () => {
    const deny = `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no"}}'`;
    expect((await hooks(deny).run('PreToolUse', call)).block).toBe('no');
    expect((await hooks('echo remember this').run('UserPromptSubmit')).context).toEqual(['remember this']);
  });

  test('match by our tool names and by the ones used in Claude Code', async () => {
    for (const [matcher, blocks] of [['shell', true], ['Bash', true], ['Edit|Bash', true], ['Edit', false], ['', true]] as const) {
      expect([matcher, (await hooks('exit 2', matcher).run('PreToolUse', call)).block !== undefined]).toEqual([matcher, blocks]);
    }
  });

  test('a broken or slow hook is reported and does not stop the work', async () => {
    const broken = await hooks('echo oops >&2; exit 1').run('PreToolUse', call);
    expect(broken.block).toBeUndefined();
    expect(broken.problems[0]).toContain('oops');
    expect((await hooks('sleep 5', '*', 0.1).run('PreToolUse', call)).problems[0]).toContain('timed out');
  });
});

describe('formatters', () => {
  test('run on the extensions they are for, and report a failure', async () => {
    const file = join(dir, 'a.up');
    await writeFile(file, 'text');
    const cfg = { upper: { extensions: ['.up'], command: ['sh', '-c', 'tr a-z A-Z < "$0" > "$0.tmp" && mv "$0.tmp" "$0"', '$FILE'] } };
    expect(await formatFile(file, cfg)).toEqual({ by: 'upper' });
    expect(await readFile(file, 'utf8')).toBe('TEXT');
    expect(await formatFile(join(dir, 'a.other'), cfg)).toEqual({});
    expect((await formatFile(file, { bad: { extensions: ['.up'], command: ['sh', '-c', 'echo syntax >&2; exit 1'] } })).problem).toContain('syntax');
  });
});

describe('language servers', () => {
  test('report errors, but not warnings, and see later changes', async () => {
    const lsp = { test: { extensions: ['.txt'], command: [process.execPath, resolve(import.meta.dir, '../fixtures/servers/lsp.ts')] } };
    const file = join(dir, 'code.txt');
    await writeFile(file, 'fine\nhas BUG here\nWARN only\n');
    expect(await diagnose(file, dir, lsp)).toBe(`${file}:2:5 found BUG here`);
    await writeFile(file, 'fine\n');
    expect(await diagnose(file, dir, lsp)).toBe('');
  });

  test('a server that does not work costs nothing', async () => {
    const file = join(dir, 'x.zzz');
    await writeFile(file, 'BUG');
    expect(await diagnose(file, dir, { broken: { extensions: ['.zzz'], command: ['sh', '-c', 'exit 1'] } })).toBe('');
  });
});
