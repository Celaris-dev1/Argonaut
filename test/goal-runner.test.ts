/** A goal is done when its check passes, not when the model says so. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGoal } from '../src/core/goal-runner.ts';
import { createGoal, loadGoal, saveGoal } from '../src/core/goal.ts';

let cwd: string;
let said: string[];
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'argo-goal-'));
  said = [];
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

async function pursue(turn: (n: number, prompt: string) => unknown, interrupted = () => false): Promise<number> {
  let turns = 0;
  await runGoal({ cwd, submit: async (p) => void (await turn(++turns, p)), tokens: () => turns * 100, interrupted, say: (t) => said.push(t) });
  return turns;
}

test('goes on until the check passes, and tells the model why it failed', async () => {
  saveGoal(cwd, createGoal('make it', { verifyCommand: 'test -f done.txt || { echo still missing; exit 1; }' }));
  const prompts: string[] = [];
  const turns = await pursue(async (n, prompt) => {
    prompts.push(prompt);
    if (n === 2) await writeFile(join(cwd, 'done.txt'), '');
  });
  expect(turns).toBe(2);
  expect(prompts[1]).toContain('still missing');
  expect(loadGoal(cwd)!.status).toBe('done');
});

test('gives up when the same failure repeats', async () => {
  saveGoal(cwd, createGoal('make it', { verifyCommand: 'echo no; exit 1' }));
  expect(await pursue(() => undefined)).toBe(3);
  expect(loadGoal(cwd)!.status).toBe('blocked');
  expect(said.at(-1)).toContain('stalled');
});

test('an interrupt pauses it', async () => {
  saveGoal(cwd, createGoal('make it', { verifyCommand: 'true' }));
  expect(await pursue(() => undefined, () => true)).toBe(1);
  expect(loadGoal(cwd)!.status).toBe('paused');
});

test('the iteration limit holds', async () => {
  saveGoal(cwd, createGoal('make it', { verifyCommand: 'date +%N | tr 0-9 a-j; exit 1', maxIterations: 2 }));
  expect(await pursue(() => undefined)).toBe(2);
});

test('the token budget holds', async () => {
  saveGoal(cwd, createGoal('make it', { verifyCommand: 'date +%N | tr 0-9 a-j; exit 1', tokenBudget: 250 }));
  expect(await pursue(() => undefined)).toBe(3);
  expect(loadGoal(cwd)!.tokensUsed).toBe(300);
});
