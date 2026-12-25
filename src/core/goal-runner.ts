/**
 * goal-runner — keeps working on a goal, turn after turn, until its check passes.
 *
 * The model's word is not enough: after each turn the goal's verify command runs here.
 * A failure goes back to the model as the start of the next turn. The run ends when the
 * check passes, the user interrupts, a limit is reached, or the same failure repeats.
 */
import {
  buildGoalPrompt,
  completeGoal,
  goalStopReason,
  loadGoal,
  pauseGoal,
  recordFailure,
  recordIteration,
  saveGoal,
} from './goal.ts';
import { runProcess } from '../lib/process.ts';
import { shellSpec } from '../tools/shell.ts';

const VERIFY_TIMEOUT_MS = 10 * 60_000;
const FAILURE_CHARS = 4_000;

export interface GoalRun {
  cwd: string;
  /** Run one turn with this prompt; resolves when it has ended. */
  submit(prompt: string): Promise<void>;
  /** Tokens the session has used so far. */
  tokens(): number;
  /** Whether the user interrupted the turn that just ended. */
  interrupted(): boolean;
  say(text: string): void;
}

export async function runGoal(run: GoalRun): Promise<void> {
  let lastFailure = '';
  for (;;) {
    let goal = loadGoal(run.cwd);
    if (!goal) return;
    const stop = goalStopReason(goal);
    if (stop !== null) return run.say(`Goal stopped: ${stop}`);

    const failure = lastFailure ? `\n\nThe check failed after your last turn:\n${lastFailure}` : '';
    const before = run.tokens();
    await run.submit(buildGoalPrompt(goal) + failure);

    // The user may have changed the goal meanwhile.
    goal = loadGoal(run.cwd);
    if (!goal || goal.status !== 'active') return;
    if (run.interrupted()) {
      saveGoal(run.cwd, pauseGoal(goal));
      return run.say('Goal paused. /goal resume continues it.');
    }

    goal = recordIteration(goal, { tokens: Math.max(0, run.tokens() - before) });
    if (goal.verifyCommand === null) {
      saveGoal(run.cwd, goal);
      return run.say('This goal has no check to run, so it is up to you: /goal continues it, /goal clear ends it.');
    }

    run.say(`Checking: ${goal.verifyCommand}`);
    const shell = shellSpec();
    const check = await runProcess({
      file: shell.file,
      args: [...shell.args, goal.verifyCommand],
      cwd: run.cwd,
      env: { ...process.env, CI: '1' },
      timeoutMs: VERIFY_TIMEOUT_MS,
      maxBytes: 256 * 1024,
    });
    if (check.exitCode === 0) {
      saveGoal(run.cwd, completeGoal(goal, { verifyPassed: true }));
      return run.say('Goal done: the check passes.');
    }
    const output = `${check.stdout}\n${check.stderr}`.trim();
    lastFailure = check.timedOut ? `timed out after ${VERIFY_TIMEOUT_MS / 60_000} minutes` : output.slice(-FAILURE_CHARS) || `exit code ${check.exitCode}`;
    saveGoal(run.cwd, recordFailure(goal, lastFailure));
  }
}
