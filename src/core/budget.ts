/**
 * budget — turn counting and spend accounting for the agent loop (§1).
 *
 * The loop calls `beforeTurn()` at the top of every iteration and `afterTurn(cost)`
 * once the model call (and its tool batch) has been accounted for. Both hooks are
 * the single place where `--max-turns` and `--max-budget-usd` are enforced, so the
 * headless runner can map the thrown `ArgoError` codes onto exit codes without
 * duplicating policy.
 *
 * `cost` is a regular `CostTracker` so the loop can price individual model calls
 * (`cost.add(usage, model)` returns the USD amount) and hand that amount straight
 * back to `afterTurn`. The tracker is constructed with the same USD limit, which
 * means a caller that prefers to feed usage directly into the tracker still gets
 * the budget enforced at the same boundary.
 */

import { ArgoError, Codes } from './errors';
import { CostTracker } from './cost';

/** Hard limits for a single loop run. Omitted fields mean "unlimited". */
export interface Limits {
  maxTurns?: number;
  maxBudgetUsd?: number;
}

/** Guard against float dust when summing USD amounts. */
const PRECISION = 1e10;

function round(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}

function validateMaxTurns(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ArgoError(Codes.ConfigInvalid, `invalid maxTurns: ${String(value)}`);
  }
  return Math.floor(value);
}

function validateCost(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ArgoError(Codes.ConfigInvalid, `invalid turn cost: ${String(value)}`);
  }
  return value;
}

/**
 * Tracks how many turns have started and how much money has been spent, throwing
 * `Codes.TurnLimit` / `Codes.BudgetExceeded` as soon as a limit is crossed.
 */
export class TurnBudget {
  /** Number of turns started so far (incremented by `beforeTurn`). */
  turns = 0;

  /** Per-call cost accounting, sharing the same USD limit. */
  readonly cost: CostTracker;

  private readonly maxTurns?: number;
  private readonly maxBudgetUsd?: number;
  private spent = 0;

  constructor(limits: Limits = {}) {
    if (limits === null || typeof limits !== 'object') {
      throw new ArgoError(Codes.ConfigInvalid, 'invalid budget limits: expected an object');
    }
    this.maxTurns = validateMaxTurns(limits.maxTurns);
    this.maxBudgetUsd = limits.maxBudgetUsd;
    this.cost = new CostTracker(this.maxBudgetUsd);
  }

  /** USD spent so far, as reported to `afterTurn`. */
  get spentUsd(): number {
    return this.spent;
  }

  /** The configured USD ceiling, if any. */
  get budgetLimit(): number | undefined {
    return this.maxBudgetUsd;
  }

  /** The configured turn ceiling, if any. */
  get turnLimit(): number | undefined {
    return this.maxTurns;
  }

  /**
   * Begin a turn. Increments the turn counter and throws `Codes.TurnLimit` when the
   * ceiling has been reached. Also re-checks the budget so a caller that fed usage
   * directly into `cost` cannot slip past the limit.
   */
  beforeTurn(): void {
    this.turns += 1;
    if (this.maxTurns !== undefined && this.turns > this.maxTurns) {
      throw new ArgoError(
        Codes.TurnLimit,
        `turn limit exceeded: ${this.turns} of ${this.maxTurns}`,
      );
    }
    this.cost.check();
  }

  /**
   * Finish a turn, recording the USD cost of the model call(s) it contained.
   * Throws `Codes.BudgetExceeded` when the running total passes the ceiling and
   * `Codes.TurnLimit` if the turn counter is already past its ceiling.
   */
  afterTurn(c: number): void {
    const cost = validateCost(c);
    this.spent = round(this.spent + cost);
    this.cost.check();
    if (this.maxBudgetUsd !== undefined && this.spent > this.maxBudgetUsd) {
      throw new ArgoError(
        Codes.BudgetExceeded,
        `budget exceeded: spent $${this.spent.toFixed(6)} of $${this.maxBudgetUsd.toFixed(6)}`,
      );
    }
    if (this.maxTurns !== undefined && this.turns > this.maxTurns) {
      throw new ArgoError(
        Codes.TurnLimit,
        `turn limit exceeded: ${this.turns} of ${this.maxTurns}`,
      );
    }
  }
}
