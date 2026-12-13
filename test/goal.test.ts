import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addCriterion,
  addProgress,
  addTokens,
  buildGoalPrompt,
  canContinueGoal,
  clearGoal,
  completeGoal,
  createGoal,
  detectVerifyCommand,
  formatGoalStatus,
  formatTokens,
  goalFilePath,
  goalProgressPercent,
  goalStopReason,
  isStalled,
  loadGoal,
  normalizeFailureSignature,
  normalizeGoal,
  parseGoalCommand,
  pauseGoal,
  pickVerifyScript,
  recordFailure,
  recordIteration,
  recordSuccess,
  resumeGoal,
  saveGoal,
  setCriterionDone,
  updateGoal,
} from '../src/core/goal';
import type { GoalState } from '../src/core/goal';

const NOW = '2026-12-13T12:00:00.000Z';
const LATER = '2026-12-13T13:00:00.000Z';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'argonaut-goal-'));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function writePackageJson(contents: unknown): void {
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(contents), 'utf8');
}

describe('createGoal', () => {
  test('applies defaults: active, 25 max iterations, no budget/verify', () => {
    const goal = createGoal('  ship the thing  ', { now: NOW });
    expect(goal.objective).toBe('ship the thing');
    expect(goal.status).toBe('active');
    expect(goal.criteria).toEqual([]);
    expect(goal.iterations).toBe(0);
    expect(goal.maxIterations).toBe(25);
    expect(goal.tokenBudget).toBeNull();
    expect(goal.tokensUsed).toBe(0);
    expect(goal.verifyCommand).toBeNull();
    expect(goal.progress).toEqual([]);
    expect(goal.lastFailure).toBeNull();
    expect(goal.failureStreak).toBe(0);
    expect(goal.createdAt).toBe(NOW);
    expect(goal.updatedAt).toBe(NOW);
  });

  test('accepts criteria, caps, budget and verify command', () => {
    const goal = createGoal('fix tests', {
      criteria: ['tests pass', { text: 'lint clean', done: true }, '  '],
      maxIterations: 10,
      tokenBudget: 500_000,
      verifyCommand: ' bun run test ',
      now: NOW,
    });
    expect(goal.criteria).toEqual([
      { text: 'tests pass', done: false },
      { text: 'lint clean', done: true },
    ]);
    expect(goal.maxIterations).toBe(10);
    expect(goal.tokenBudget).toBe(500_000);
    expect(goal.verifyCommand).toBe('bun run test');
  });

  test('rejects empty objective and invalid caps', () => {
    expect(() => createGoal('   ')).toThrow();
    expect(() => createGoal('x', { maxIterations: 0 })).toThrow();
    expect(() => createGoal('x', { tokenBudget: -5 })).toThrow();
  });
});

describe('persistence (.argonaut/goal.json)', () => {
  test('save/load round-trips and creates .argonaut', () => {
    const goal = createGoal('persist me', { criteria: ['a'], verifyCommand: 'bun run test', now: NOW });
    const path = saveGoal(cwd, goal);
    expect(path).toBe(join(cwd, '.argonaut', 'goal.json'));
    expect(goalFilePath(cwd)).toBe(path);
    expect(existsSync(path)).toBe(true);
    expect(loadGoal(cwd)).toEqual(goal);
    // No temp file left behind.
    expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
  });

  test('loadGoal returns null when missing or corrupt', () => {
    expect(loadGoal(cwd)).toBeNull();
    mkdirSync(join(cwd, '.argonaut'), { recursive: true });
    writeFileSync(goalFilePath(cwd), 'not json {', 'utf8');
    expect(loadGoal(cwd)).toBeNull();
    writeFileSync(goalFilePath(cwd), JSON.stringify({ nope: true }), 'utf8');
    expect(loadGoal(cwd)).toBeNull();
  });

  test('clearGoal removes the file and reports whether it existed', () => {
    expect(clearGoal(cwd)).toBe(false);
    saveGoal(cwd, createGoal('x', { now: NOW }));
    expect(clearGoal(cwd)).toBe(true);
    expect(loadGoal(cwd)).toBeNull();
    expect(clearGoal(cwd)).toBe(false);
  });

  test('saved JSON is the plain goal state', () => {
    saveGoal(cwd, createGoal('plain', { now: NOW }));
    const parsed = JSON.parse(readFileSync(goalFilePath(cwd), 'utf8')) as GoalState;
    expect(parsed.objective).toBe('plain');
    expect(parsed.version).toBe(1);
    expect(parsed.maxIterations).toBe(25);
  });
});

describe('normalizeGoal', () => {
  test('fills defaults for a minimal/legacy object', () => {
    const goal = normalizeGoal({ objective: 'legacy' });
    expect(goal).not.toBeNull();
    expect(goal?.status).toBe('active');
    expect(goal?.maxIterations).toBe(25);
    expect(goal?.criteria).toEqual([]);
    expect(goal?.tokenBudget).toBeNull();
  });

  test('sanitizes bad field values instead of trusting them', () => {
    const goal = normalizeGoal({
      objective: 'x',
      status: 'exploded',
      iterations: -3,
      maxIterations: 0,
      tokenBudget: 'lots',
      criteria: ['ok', { text: 'done one', done: true }, 42, ''],
      progress: [{ note: 'hi', kind: 'weird' }, { nope: 1 }],
    });
    expect(goal?.status).toBe('active');
    expect(goal?.iterations).toBe(0);
    expect(goal?.maxIterations).toBe(25);
    expect(goal?.tokenBudget).toBeNull();
    expect(goal?.criteria).toEqual([
      { text: 'ok', done: false },
      { text: 'done one', done: true },
    ]);
    expect(goal?.progress).toHaveLength(1);
    expect(goal?.progress[0]?.kind).toBe('info');
  });

  test('rejects non-goals', () => {
    expect(normalizeGoal(null)).toBeNull();
    expect(normalizeGoal('goal')).toBeNull();
    expect(normalizeGoal([])).toBeNull();
    expect(normalizeGoal({ objective: '  ' })).toBeNull();
  });
});

describe('updateGoal and lifecycle', () => {
  test('updateGoal patches without mutating the input', () => {
    const goal = createGoal('before', { criteria: ['a'], now: NOW });
    const next = updateGoal(goal, { objective: 'after', tokenBudget: 1000, status: 'paused' }, LATER);
    expect(next.objective).toBe('after');
    expect(next.tokenBudget).toBe(1000);
    expect(next.status).toBe('paused');
    expect(next.updatedAt).toBe(LATER);
    expect(goal.objective).toBe('before');
    expect(goal.status).toBe('active');
    expect(goal.updatedAt).toBe(NOW);
  });

  test('pause/resume round-trip; done is terminal for both', () => {
    const goal = createGoal('x', { now: NOW });
    const paused = pauseGoal(goal, LATER);
    expect(paused.status).toBe('paused');
    expect(paused.progress.at(-1)?.note).toBe('Goal paused.');
    const resumed = resumeGoal(paused, LATER);
    expect(resumed.status).toBe('active');
    const done = completeGoal(goal, { now: LATER });
    expect(pauseGoal(done).status).toBe('done');
    expect(resumeGoal(done).status).toBe('done');
  });

  test('completeGoal checks off criteria and logs completion', () => {
    const goal = createGoal('x', { criteria: ['a', 'b'], now: NOW });
    const done = completeGoal(goal, { now: LATER });
    expect(done.status).toBe('done');
    expect(done.criteria.every((c) => c.done)).toBe(true);
    expect(goalProgressPercent(done)).toBe(100);
    expect(completeGoal(done)).toEqual(done); // idempotent
  });

  test('verify gate: completeGoal refuses without verifyPassed', () => {
    const goal = createGoal('x', { verifyCommand: 'bun run test', now: NOW });
    expect(() => completeGoal(goal)).toThrow(/verify gate/);
    expect(() => completeGoal(goal, { verifyPassed: false })).toThrow(/verify gate/);
    const done = completeGoal(goal, { verifyPassed: true, now: LATER });
    expect(done.status).toBe('done');
    expect(done.progress.at(-1)?.note).toContain('bun run test');
  });
});

describe('criteria and progress', () => {
  test('addCriterion dedupes; setCriterionDone works by index and text', () => {
    let goal = createGoal('x', { criteria: ['a'], now: NOW });
    goal = addCriterion(goal, 'b', LATER);
    goal = addCriterion(goal, 'b', LATER);
    expect(goal.criteria.map((c) => c.text)).toEqual(['a', 'b']);
    goal = setCriterionDone(goal, 0, true, LATER);
    goal = setCriterionDone(goal, 'b', true, LATER);
    expect(goalProgressPercent(goal)).toBe(100);
    goal = setCriterionDone(goal, 'b', false, LATER);
    expect(goalProgressPercent(goal)).toBe(50);
    expect(() => setCriterionDone(goal, 'missing')).toThrow();
    expect(() => setCriterionDone(goal, 99)).toThrow();
  });

  test('addProgress appends with iteration stamp', () => {
    let goal = createGoal('x', { now: NOW });
    goal = recordIteration(goal, { now: LATER });
    goal = addProgress(goal, 'halfway', 'info', LATER);
    expect(goal.progress.at(-1)).toEqual({
      at: LATER,
      iteration: 1,
      kind: 'info',
      note: 'halfway',
    });
  });

  test('percent with no criteria is 0 until done', () => {
    const goal = createGoal('x', { now: NOW });
    expect(goalProgressPercent(goal)).toBe(0);
    expect(goalProgressPercent(completeGoal(goal))).toBe(100);
  });
});

describe('iterations, tokens and caps', () => {
  test('recordIteration counts iterations and tokens', () => {
    let goal = createGoal('x', { now: NOW });
    goal = recordIteration(goal, { tokens: 1200, note: 'did a thing', now: LATER });
    goal = recordIteration(goal, { tokens: 800, now: LATER });
    expect(goal.iterations).toBe(2);
    expect(goal.tokensUsed).toBe(2000);
    expect(goal.progress[0]?.note).toBe('did a thing');
    expect(canContinueGoal(goal)).toBe(true);
    expect(goalStopReason(goal)).toBeNull();
  });

  test('hitting maxIterations blocks the goal', () => {
    let goal = createGoal('x', { maxIterations: 2, now: NOW });
    goal = recordIteration(goal, { now: LATER });
    expect(goal.status).toBe('active');
    goal = recordIteration(goal, { now: LATER });
    expect(goal.status).toBe('blocked');
    expect(goal.progress.at(-1)?.note).toContain('max iterations');
    expect(goalStopReason(goal)).toContain('blocked');
    // Completing from blocked still works (finished on the last iteration).
    expect(completeGoal(goal).status).toBe('done');
  });

  test('exhausting the token budget blocks the goal', () => {
    let goal = createGoal('x', { tokenBudget: 1000, now: NOW });
    goal = addTokens(goal, 600, LATER);
    expect(goal.status).toBe('active');
    goal = recordIteration(goal, { tokens: 500, now: LATER });
    expect(goal.tokensUsed).toBe(1100);
    expect(goal.status).toBe('blocked');
    expect(goal.progress.at(-1)?.note).toContain('Token budget exhausted');
  });

  test('goalStopReason covers paused/done', () => {
    const goal = createGoal('x', { now: NOW });
    expect(goalStopReason(pauseGoal(goal))).toBe('goal is paused');
    expect(goalStopReason(completeGoal(goal))).toBe('goal is done');
    expect(canContinueGoal(pauseGoal(goal))).toBe(false);
  });
});

describe('stall detection', () => {
  test('same failure 3x blocks; digits/case do not reset the streak', () => {
    let goal = createGoal('x', { now: NOW });
    goal = recordFailure(goal, 'Tests failed: exit 1 at line 42', LATER);
    expect(goal.failureStreak).toBe(1);
    expect(goal.status).toBe('active');
    goal = recordFailure(goal, 'tests failed: exit 1 at line 87', LATER);
    expect(goal.failureStreak).toBe(2);
    expect(isStalled(goal)).toBe(false);
    goal = recordFailure(goal, 'TESTS FAILED: exit 2 at line 3', LATER);
    expect(goal.failureStreak).toBe(3);
    expect(isStalled(goal)).toBe(true);
    expect(goal.status).toBe('blocked');
    expect(goalStopReason(goal)).toContain('stalled');
    expect(goal.progress.at(-1)?.note).toContain('Stalled');
  });

  test('a different failure or a success resets the streak', () => {
    let goal = createGoal('x', { now: NOW });
    goal = recordFailure(goal, 'boom A', LATER);
    goal = recordFailure(goal, 'boom A', LATER);
    goal = recordFailure(goal, 'different boom', LATER);
    expect(goal.failureStreak).toBe(1);
    goal = recordSuccess(goal, 'fixed it', LATER);
    expect(goal.failureStreak).toBe(0);
    expect(goal.lastFailure).toBeNull();
    expect(goal.progress.at(-1)?.kind).toBe('success');
  });

  test('resuming a stalled goal clears the streak', () => {
    let goal = createGoal('x', { now: NOW });
    for (let i = 0; i < 3; i++) goal = recordFailure(goal, 'same', LATER);
    expect(goal.status).toBe('blocked');
    goal = resumeGoal(goal, LATER);
    expect(goal.status).toBe('active');
    expect(goal.failureStreak).toBe(0);
    expect(canContinueGoal(goal)).toBe(true);
  });

  test('normalizeFailureSignature collapses noise', () => {
    expect(normalizeFailureSignature('  Error   500 on port 8080 ')).toBe('error # on port #');
  });
});

describe('parseGoalCommand', () => {
  test('bare /goal and lone verbs', () => {
    expect(parseGoalCommand('')).toEqual({ kind: 'status' });
    expect(parseGoalCommand('/goal')).toEqual({ kind: 'status' });
    expect(parseGoalCommand('status')).toEqual({ kind: 'status' });
    expect(parseGoalCommand('pause')).toEqual({ kind: 'pause' });
    expect(parseGoalCommand('/goal resume')).toEqual({ kind: 'resume' });
    expect(parseGoalCommand(['clear'])).toEqual({ kind: 'clear' });
    expect(parseGoalCommand('PAUSE')).toEqual({ kind: 'pause' });
  });

  test('a verb with more words is an objective, not a command', () => {
    expect(parseGoalCommand('clear the cache')).toEqual({
      kind: 'create',
      objective: 'clear the cache',
    });
    expect(parseGoalCommand('pause the video player')).toEqual({
      kind: 'create',
      objective: 'pause the video player',
    });
  });

  test('plain objective, string and argv forms', () => {
    expect(parseGoalCommand('make all tests pass')).toEqual({
      kind: 'create',
      objective: 'make all tests pass',
    });
    expect(parseGoalCommand(['make', 'all', 'tests', 'pass'])).toEqual({
      kind: 'create',
      objective: 'make all tests pass',
    });
  });

  test('flags: verify, max, budget suffixes, criteria', () => {
    const cmd = parseGoalCommand(
      'fix the build --verify "bun run test" --max 10 --budget 500k --criteria "tests pass; lint clean"',
    );
    expect(cmd).toEqual({
      kind: 'create',
      objective: 'fix the build',
      verifyCommand: 'bun run test',
      maxIterations: 10,
      tokenBudget: 500_000,
      criteria: ['tests pass', 'lint clean'],
    });
    expect(parseGoalCommand('--verify="bun test" --tokens 2m ship it')).toEqual({
      kind: 'create',
      objective: 'ship it',
      verifyCommand: 'bun test',
      tokenBudget: 2_000_000,
    });
    expect(parseGoalCommand('ship it --max-iterations=5 --budget 100000')).toEqual({
      kind: 'create',
      objective: 'ship it',
      maxIterations: 5,
      tokenBudget: 100_000,
    });
  });

  test('unknown flags stay in the objective; flags-only shows status', () => {
    expect(parseGoalCommand('add --verbose flag support')).toEqual({
      kind: 'create',
      objective: 'add --verbose flag support',
    });
    expect(parseGoalCommand('--max 5')).toEqual({ kind: 'status' });
  });

  test('malformed flag values throw', () => {
    expect(() => parseGoalCommand('x --max nope')).toThrow();
    expect(() => parseGoalCommand('x --max 0')).toThrow();
    expect(() => parseGoalCommand('x --budget lots')).toThrow();
    expect(() => parseGoalCommand('x --verify')).toThrow();
  });
});

describe('formatGoalStatus', () => {
  test('no goal', () => {
    expect(formatGoalStatus(null)).toContain('No goal set');
    expect(formatGoalStatus(undefined)).toContain('/goal <objective>');
  });

  test('checklist, percent, iterations, tokens, verify, progress', () => {
    let goal = createGoal('ship it', {
      criteria: ['tests pass', 'docs updated'],
      tokenBudget: 500_000,
      verifyCommand: 'bun run test',
      now: NOW,
    });
    goal = setCriterionDone(goal, 'tests pass', true, LATER);
    goal = recordIteration(goal, { tokens: 12_300, note: 'first pass done', now: LATER });
    const text = formatGoalStatus(goal);
    expect(text).toContain('Goal: ship it');
    expect(text).toContain('Status: active');
    expect(text).toContain('Iteration 1/25');
    expect(text).toContain('Criteria 1/2 (50%)');
    expect(text).toContain('12.3k/500k tokens (2%)');
    expect(text).toContain('Verify: bun run test');
    expect(text).toContain('[x] tests pass');
    expect(text).toContain('[ ] docs updated');
    expect(text).toContain('first pass done');
  });

  test('stall warning is surfaced', () => {
    let goal = createGoal('x', { now: NOW });
    for (let i = 0; i < 3; i++) goal = recordFailure(goal, 'kaboom', LATER);
    expect(formatGoalStatus(goal)).toContain('Stalled: same failure 3 times');
  });
});

describe('buildGoalPrompt', () => {
  test('includes objective, checklist, budget and the verify gate', () => {
    let goal = createGoal('make tests pass', {
      criteria: ['suite green'],
      tokenBudget: 100_000,
      verifyCommand: 'bun run test',
      now: NOW,
    });
    goal = recordIteration(goal, { tokens: 10_000, note: 'fixed parser', now: LATER });
    const prompt = buildGoalPrompt(goal);
    expect(prompt).toContain('Objective: make tests pass');
    expect(prompt).toContain('[ ] suite green');
    expect(prompt).toContain('Iteration 2 of at most 25');
    expect(prompt).toContain('90k remaining');
    expect(prompt).toContain('Verify gate');
    expect(prompt).toContain('`bun run test`');
    expect(prompt).toContain('must pass');
    expect(prompt).toContain('fixed parser');
    expect(prompt).toContain('same failure happens 3 times');
  });

  test('without a verify command it still demands verification', () => {
    const prompt = buildGoalPrompt(createGoal('x', { now: NOW }));
    expect(prompt).toContain('Verify gate');
    expect(prompt).toContain('none defined yet');
    expect(prompt).toContain('define concrete, checkable criteria');
  });

  test('paused goal prompt says not to start work', () => {
    const prompt = buildGoalPrompt(pauseGoal(createGoal('x', { now: NOW })));
    expect(prompt).toContain('currently paused');
  });
});

describe('detectVerifyCommand', () => {
  test('prefers test over build/lint/typecheck', () => {
    writePackageJson({
      scripts: { build: 'tsc', lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'bun test' },
    });
    expect(detectVerifyCommand(cwd)).toBe('npm run test');
  });

  test('falls back through build, lint, typecheck', () => {
    writePackageJson({ scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit' } });
    expect(detectVerifyCommand(cwd)).toBe('npm run lint');
    writePackageJson({ scripts: { typecheck: 'tsc --noEmit' } });
    expect(detectVerifyCommand(cwd)).toBe('npm run typecheck');
    writePackageJson({ scripts: { build: 'tsc', lint: 'eslint .' } });
    expect(detectVerifyCommand(cwd)).toBe('npm run build');
  });

  test('skips the npm placeholder test script', () => {
    writePackageJson({
      scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'tsc' },
    });
    expect(detectVerifyCommand(cwd)).toBe('npm run build');
    writePackageJson({ scripts: { test: 'echo "Error: no test specified" && exit 1' } });
    expect(detectVerifyCommand(cwd)).toBeNull();
  });

  test('package manager from lockfile and packageManager field', () => {
    writePackageJson({ scripts: { test: 'bun test' } });
    writeFileSync(join(cwd, 'bun.lock'), '', 'utf8');
    expect(detectVerifyCommand(cwd)).toBe('bun run test');

    rmSync(join(cwd, 'bun.lock'));
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), '', 'utf8');
    expect(detectVerifyCommand(cwd)).toBe('pnpm run test');

    rmSync(join(cwd, 'pnpm-lock.yaml'));
    writeFileSync(join(cwd, 'yarn.lock'), '', 'utf8');
    expect(detectVerifyCommand(cwd)).toBe('yarn test');

    writePackageJson({ packageManager: 'bun@1.2.0', scripts: { test: 'bun test' } });
    expect(detectVerifyCommand(cwd)).toBe('bun run test');
  });

  test('null when no package.json, no scripts, or corrupt', () => {
    expect(detectVerifyCommand(cwd)).toBeNull();
    writePackageJson({ name: 'x' });
    expect(detectVerifyCommand(cwd)).toBeNull();
    writePackageJson({ scripts: { start: 'node .' } });
    expect(detectVerifyCommand(cwd)).toBeNull();
    writeFileSync(join(cwd, 'package.json'), '{oops', 'utf8');
    expect(detectVerifyCommand(cwd)).toBeNull();
  });

  test('pickVerifyScript is pure and tolerant', () => {
    expect(pickVerifyScript(null)).toBeNull();
    expect(pickVerifyScript({})).toBeNull();
    expect(pickVerifyScript({ test: '', build: 'tsc' })).toBe('build');
    expect(pickVerifyScript({ test: 42, lint: 'eslint .' })).toBe('lint');
  });
});

describe('formatTokens', () => {
  test('compact formatting', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(12_300)).toBe('12.3k');
    expect(formatTokens(500_000)).toBe('500k');
    expect(formatTokens(1_500_000)).toBe('1.5M');
  });
});
