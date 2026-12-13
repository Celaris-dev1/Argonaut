/**
 * goal — persistent `/goal` state for long-running autonomous work.
 *
 * A goal is a single objective the agent keeps working toward across turns
 * (and across sessions): it lives in `<cwd>/.argonaut/goal.json`, carries a
 * checklist of success criteria, an iteration cap, an optional token budget,
 * an optional verify command that gates completion, and a progress log.
 *
 * Design notes:
 * - Everything here is pure and testable. The `*Goal` updaters never mutate
 *   their input; they return a new `GoalState` with `updatedAt` bumped.
 *   The only impure functions are `loadGoal` / `saveGoal` / `clearGoal` /
 *   `detectVerifyCommand`, and they use synchronous fs on purpose: goal
 *   state is tiny and read/written at turn boundaries, not in a hot loop.
 * - Completion is gated: when a `verifyCommand` is set, `completeGoal`
 *   refuses to mark the goal done unless the caller asserts the command
 *   was run and passed (`{ verifyPassed: true }`). `buildGoalPrompt`
 *   instructs the agent to run that gate before claiming success.
 * - Stall detection: `recordFailure` fingerprints each failure (case,
 *   whitespace and digit runs normalized, so "exit 1 at line 42" and
 *   "exit 1 at line 87" count as the same failure). The same fingerprint
 *   `STALL_THRESHOLD` (3) times in a row flips an active goal to `blocked`
 *   instead of letting the loop burn iterations and tokens forever.
 * - Caps are enforced the same way: hitting `maxIterations` (default 25)
 *   or exhausting `tokenBudget` moves an active goal to `blocked` with a
 *   progress entry explaining why. `goalStopReason` is the single check a
 *   loop driver needs before starting another iteration.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArgoError, Codes } from './errors';

/** Directory (relative to cwd) that holds Argonaut project state. */
export const GOAL_DIR = '.argonaut';
/** File name of the persisted goal inside {@link GOAL_DIR}. */
export const GOAL_FILE = 'goal.json';
/** Default cap on autonomous iterations before the goal blocks itself. */
export const DEFAULT_MAX_ITERATIONS = 25;
/** Consecutive identical failures that count as a stall. */
export const STALL_THRESHOLD = 3;
/**
 * package.json scripts considered as a verify gate, in priority order.
 * `test` first: it is the strongest signal that the objective actually works.
 */
export const VERIFY_SCRIPT_PRIORITY = ['test', 'build', 'lint', 'typecheck'] as const;

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'done';

export interface GoalCriterion {
  text: string;
  done: boolean;
}

export type GoalProgressKind = 'info' | 'success' | 'failure' | 'verify';

export interface GoalProgressEntry {
  /** ISO-8601 timestamp of the entry. */
  at: string;
  /** Goal iteration count at the time of the entry. */
  iteration: number;
  kind: GoalProgressKind;
  note: string;
}

export interface GoalState {
  version: 1;
  objective: string;
  criteria: GoalCriterion[];
  status: GoalStatus;
  /** Iterations completed so far. */
  iterations: number;
  maxIterations: number;
  /** Token ceiling for the whole goal, or `null` for no budget. */
  tokenBudget: number | null;
  tokensUsed: number;
  /** Shell command that must pass before the goal may be marked done. */
  verifyCommand: string | null;
  progress: GoalProgressEntry[];
  /** Normalized fingerprint of the most recent failure, if any. */
  lastFailure: string | null;
  /** How many times {@link lastFailure} has occurred in a row. */
  failureStreak: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateGoalOptions {
  /** Criterion texts (or ready-made criteria). Empties are dropped. */
  criteria?: ReadonlyArray<string | GoalCriterion>;
  maxIterations?: number;
  /** `null`/omitted means no token budget. */
  tokenBudget?: number | null;
  verifyCommand?: string | null;
  /** Injectable clock for tests; defaults to now. */
  now?: Date | string;
}

/** Fields `updateGoal` may patch. Everything else is managed by updaters. */
export interface GoalPatch {
  objective?: string;
  criteria?: ReadonlyArray<string | GoalCriterion>;
  status?: GoalStatus;
  iterations?: number;
  maxIterations?: number;
  tokenBudget?: number | null;
  tokensUsed?: number;
  verifyCommand?: string | null;
}

export interface RecordIterationOptions {
  /** Tokens spent during this iteration (added to `tokensUsed`). */
  tokens?: number;
  /** Optional progress note for this iteration. */
  note?: string;
  now?: Date | string;
}

/**
 * Result of parsing a `/goal …` invocation.
 * `create` carries any `--verify` / `--max` / `--budget` / `--criteria`
 * flags that were present; absent flags are simply omitted.
 */
export type GoalCommand =
  | { kind: 'status' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'clear' }
  | {
      kind: 'create';
      objective: string;
      criteria?: string[];
      maxIterations?: number;
      tokenBudget?: number;
      verifyCommand?: string;
    };

// ---------------------------------------------------------------------------
// Validation / normalization helpers
// ---------------------------------------------------------------------------

const STATUSES: ReadonlySet<string> = new Set(['active', 'paused', 'blocked', 'done']);
const PROGRESS_KINDS: ReadonlySet<string> = new Set(['info', 'success', 'failure', 'verify']);

function invalid(message: string): ArgoError {
  return new ArgoError(Codes.ConfigInvalid, `invalid goal: ${message}`);
}

function iso(now?: Date | string): string {
  if (now === undefined) return new Date().toISOString();
  return now instanceof Date ? now.toISOString() : now;
}

function requireObjective(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid('objective must be a non-empty string');
  }
  return value.trim();
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw invalid(`${field} must be a positive number, got ${String(value)}`);
  }
  return Math.floor(value);
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalid(`${field} must be a non-negative number, got ${String(value)}`);
  }
  return Math.floor(value);
}

function optionalBudget(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  return requirePositiveInt(value, 'tokenBudget');
}

function optionalCommand(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('verifyCommand must be a string or null');
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeCriteria(
  input: ReadonlyArray<string | GoalCriterion> | undefined,
): GoalCriterion[] {
  if (!input) return [];
  const out: GoalCriterion[] = [];
  for (const item of input) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push({ text, done: false });
    } else if (item && typeof item.text === 'string' && item.text.trim()) {
      out.push({ text: item.text.trim(), done: item.done === true });
    }
  }
  return out;
}

/** Deep-enough copy: arrays and their entries are cloned, scalars shared. */
function cloneGoal(goal: GoalState): GoalState {
  return {
    ...goal,
    criteria: goal.criteria.map((c) => ({ ...c })),
    progress: goal.progress.map((p) => ({ ...p })),
  };
}

function pushProgress(
  goal: GoalState,
  note: string,
  kind: GoalProgressKind,
  now?: Date | string,
): void {
  goal.progress.push({ at: iso(now), iteration: goal.iterations, kind, note });
}

/**
 * Flip an active goal to `blocked` when a hard cap is reached, logging why.
 * Mutates the (already cloned) goal it is given.
 */
function applyCaps(goal: GoalState, now?: Date | string): void {
  if (goal.status !== 'active') return;
  if (goal.iterations >= goal.maxIterations) {
    goal.status = 'blocked';
    pushProgress(goal, `Reached max iterations (${goal.maxIterations}); goal blocked.`, 'info', now);
  } else if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) {
    goal.status = 'blocked';
    pushProgress(
      goal,
      `Token budget exhausted (${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)}); goal blocked.`,
      'info',
      now,
    );
  }
}

// ---------------------------------------------------------------------------
// Create / load / save / clear
// ---------------------------------------------------------------------------

/** Absolute path of the persisted goal file for a working directory. */
export function goalFilePath(cwd: string): string {
  return join(cwd, GOAL_DIR, GOAL_FILE);
}

/** Create a fresh active goal. Pure: nothing is written to disk. */
export function createGoal(objective: string, options: CreateGoalOptions = {}): GoalState {
  const at = iso(options.now);
  return {
    version: 1,
    objective: requireObjective(objective),
    criteria: normalizeCriteria(options.criteria),
    status: 'active',
    iterations: 0,
    maxIterations:
      options.maxIterations === undefined
        ? DEFAULT_MAX_ITERATIONS
        : requirePositiveInt(options.maxIterations, 'maxIterations'),
    tokenBudget: optionalBudget(options.tokenBudget),
    tokensUsed: 0,
    verifyCommand: optionalCommand(options.verifyCommand),
    progress: [],
    lastFailure: null,
    failureStreak: 0,
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * Coerce unknown parsed JSON into a `GoalState`, filling defaults for
 * missing fields (forward/backward compatibility). Returns `null` when the
 * value cannot be a goal at all (not an object, no usable objective).
 */
export function normalizeGoal(raw: unknown): GoalState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.objective !== 'string' || r.objective.trim() === '') return null;

  const nonNeg = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : fallback;
  const posOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
  const strOr = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value !== '' ? value : fallback;

  const progress: GoalProgressEntry[] = [];
  if (Array.isArray(r.progress)) {
    for (const entry of r.progress) {
      if (entry === null || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.note !== 'string') continue;
      progress.push({
        at: strOr(e.at, new Date(0).toISOString()),
        iteration: nonNeg(e.iteration, 0),
        kind:
          typeof e.kind === 'string' && PROGRESS_KINDS.has(e.kind)
            ? (e.kind as GoalProgressKind)
            : 'info',
        note: e.note,
      });
    }
  }

  const createdAt = strOr(r.createdAt, new Date(0).toISOString());
  return {
    version: 1,
    objective: r.objective.trim(),
    criteria: normalizeCriteria(
      Array.isArray(r.criteria) ? (r.criteria as Array<string | GoalCriterion>) : undefined,
    ),
    status:
      typeof r.status === 'string' && STATUSES.has(r.status)
        ? (r.status as GoalStatus)
        : 'active',
    iterations: nonNeg(r.iterations, 0),
    maxIterations: posOrNull(r.maxIterations) ?? DEFAULT_MAX_ITERATIONS,
    tokenBudget: posOrNull(r.tokenBudget),
    tokensUsed: nonNeg(r.tokensUsed, 0),
    verifyCommand:
      typeof r.verifyCommand === 'string' && r.verifyCommand.trim() !== ''
        ? r.verifyCommand.trim()
        : null,
    progress,
    lastFailure: typeof r.lastFailure === 'string' && r.lastFailure !== '' ? r.lastFailure : null,
    failureStreak: nonNeg(r.failureStreak, 0),
    createdAt,
    updatedAt: strOr(r.updatedAt, createdAt),
  };
}

/**
 * Load the persisted goal for `cwd`. Returns `null` when no goal file
 * exists or its contents are unreadable/corrupt — a broken goal file must
 * never crash the agent; the user can simply set a new goal.
 */
export function loadGoal(cwd: string): GoalState | null {
  try {
    const text = readFileSync(goalFilePath(cwd), 'utf8');
    return normalizeGoal(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * Persist `goal` to `<cwd>/.argonaut/goal.json` (creating the directory),
 * via a temp file + rename so a crash mid-write cannot corrupt the state.
 * The goal is written exactly as given; use the updaters to bump
 * `updatedAt`. Returns the file path written.
 */
export function saveGoal(cwd: string, goal: GoalState): string {
  const path = goalFilePath(cwd);
  mkdirSync(join(cwd, GOAL_DIR), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(goal, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}

/** Delete the persisted goal. Returns whether a goal file existed. */
export function clearGoal(cwd: string): boolean {
  const path = goalFilePath(cwd);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Pure updaters (input goal is never mutated)
// ---------------------------------------------------------------------------

/** Apply a validated patch, returning a new goal with `updatedAt` bumped. */
export function updateGoal(goal: GoalState, patch: GoalPatch, now?: Date | string): GoalState {
  const next = cloneGoal(goal);
  if (patch.objective !== undefined) next.objective = requireObjective(patch.objective);
  if (patch.criteria !== undefined) next.criteria = normalizeCriteria(patch.criteria);
  if (patch.status !== undefined) {
    if (!STATUSES.has(patch.status)) throw invalid(`unknown status: ${String(patch.status)}`);
    next.status = patch.status;
  }
  if (patch.iterations !== undefined) {
    next.iterations = requireNonNegativeInt(patch.iterations, 'iterations');
  }
  if (patch.maxIterations !== undefined) {
    next.maxIterations = requirePositiveInt(patch.maxIterations, 'maxIterations');
  }
  if (patch.tokenBudget !== undefined) next.tokenBudget = optionalBudget(patch.tokenBudget);
  if (patch.tokensUsed !== undefined) {
    next.tokensUsed = requireNonNegativeInt(patch.tokensUsed, 'tokensUsed');
  }
  if (patch.verifyCommand !== undefined) next.verifyCommand = optionalCommand(patch.verifyCommand);
  next.updatedAt = iso(now);
  return next;
}

/** Pause an active/blocked goal. A done goal is returned unchanged. */
export function pauseGoal(goal: GoalState, now?: Date | string): GoalState {
  if (goal.status === 'done' || goal.status === 'paused') return cloneGoal(goal);
  const next = cloneGoal(goal);
  next.status = 'paused';
  pushProgress(next, 'Goal paused.', 'info', now);
  next.updatedAt = iso(now);
  return next;
}

/**
 * Resume a paused/blocked goal. Resuming also clears the failure streak:
 * a human intervening (or explicitly asking to continue) earns a fresh
 * chance before stall detection blocks the goal again.
 */
export function resumeGoal(goal: GoalState, now?: Date | string): GoalState {
  if (goal.status === 'done' || goal.status === 'active') return cloneGoal(goal);
  const next = cloneGoal(goal);
  next.status = 'active';
  next.lastFailure = null;
  next.failureStreak = 0;
  pushProgress(next, 'Goal resumed.', 'info', now);
  next.updatedAt = iso(now);
  return next;
}

/**
 * Mark the goal done and check off every criterion.
 *
 * Verify gate: if the goal has a `verifyCommand`, the caller must pass
 * `{ verifyPassed: true }` — i.e. assert the command was actually run and
 * exited successfully — otherwise this throws. Works from any status
 * (including `blocked`, e.g. finishing exactly on the last iteration);
 * completing an already-done goal is a no-op.
 */
export function completeGoal(
  goal: GoalState,
  options: { verifyPassed?: boolean; note?: string; now?: Date | string } = {},
): GoalState {
  if (goal.status === 'done') return cloneGoal(goal);
  if (goal.verifyCommand !== null && options.verifyPassed !== true) {
    throw invalid(
      `verify gate: run \`${goal.verifyCommand}\` and pass { verifyPassed: true } before marking the goal done`,
    );
  }
  const next = cloneGoal(goal);
  next.status = 'done';
  next.criteria = next.criteria.map((c) => ({ ...c, done: true }));
  next.lastFailure = null;
  next.failureStreak = 0;
  pushProgress(
    next,
    options.note ??
      (goal.verifyCommand
        ? `Goal complete; verify command passed: ${goal.verifyCommand}`
        : 'Goal complete.'),
    'verify',
    options.now,
  );
  next.updatedAt = iso(options.now);
  return next;
}

/** Append a criterion (no-op if the exact text is already present). */
export function addCriterion(goal: GoalState, text: string, now?: Date | string): GoalState {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) throw invalid('criterion text must be a non-empty string');
  const next = cloneGoal(goal);
  if (!next.criteria.some((c) => c.text === trimmed)) {
    next.criteria.push({ text: trimmed, done: false });
  }
  next.updatedAt = iso(now);
  return next;
}

/**
 * Check/uncheck a criterion by index or exact text.
 * Throws when no such criterion exists, so typos surface instead of
 * silently doing nothing.
 */
export function setCriterionDone(
  goal: GoalState,
  indexOrText: number | string,
  done = true,
  now?: Date | string,
): GoalState {
  const next = cloneGoal(goal);
  const index =
    typeof indexOrText === 'number'
      ? indexOrText
      : next.criteria.findIndex((c) => c.text === indexOrText.trim());
  const criterion = next.criteria[index];
  if (!criterion) throw invalid(`no criterion matching ${JSON.stringify(indexOrText)}`);
  criterion.done = done;
  next.updatedAt = iso(now);
  return next;
}

/** Append a progress-log entry. */
export function addProgress(
  goal: GoalState,
  note: string,
  kind: GoalProgressKind = 'info',
  now?: Date | string,
): GoalState {
  if (typeof note !== 'string' || note.trim() === '') {
    throw invalid('progress note must be a non-empty string');
  }
  const next = cloneGoal(goal);
  pushProgress(next, note.trim(), kind, now);
  next.updatedAt = iso(now);
  return next;
}

/**
 * Record one finished iteration: bumps the counter, adds any tokens spent,
 * optionally logs a note, and blocks the goal if a cap was just reached.
 */
export function recordIteration(
  goal: GoalState,
  options: RecordIterationOptions = {},
): GoalState {
  const next = cloneGoal(goal);
  next.iterations += 1;
  if (options.tokens !== undefined) {
    next.tokensUsed += requireNonNegativeInt(options.tokens, 'tokens');
  }
  if (options.note) pushProgress(next, options.note, 'info', options.now);
  applyCaps(next, options.now);
  next.updatedAt = iso(options.now);
  return next;
}

/** Add spent tokens outside an iteration boundary; may block on budget. */
export function addTokens(goal: GoalState, tokens: number, now?: Date | string): GoalState {
  const next = cloneGoal(goal);
  next.tokensUsed += requireNonNegativeInt(tokens, 'tokens');
  applyCaps(next, now);
  next.updatedAt = iso(now);
  return next;
}

/**
 * Fingerprint a failure for stall detection: lowercased, whitespace
 * collapsed, digit runs replaced with `#` (line numbers, ports, counts and
 * durations change between runs of the *same* failure), truncated.
 */
export function normalizeFailureSignature(failure: string): string {
  return failure
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** True when the same failure has repeated enough to count as a stall. */
export function isStalled(goal: GoalState): boolean {
  return goal.failureStreak >= STALL_THRESHOLD;
}

/**
 * Record a failed attempt. Repeating the same failure fingerprint
 * `STALL_THRESHOLD` times in a row blocks an active goal (stall detection);
 * a different failure resets the streak to 1.
 */
export function recordFailure(goal: GoalState, failure: string, now?: Date | string): GoalState {
  if (typeof failure !== 'string' || failure.trim() === '') {
    throw invalid('failure description must be a non-empty string');
  }
  const next = cloneGoal(goal);
  const signature = normalizeFailureSignature(failure);
  next.failureStreak = signature === next.lastFailure ? next.failureStreak + 1 : 1;
  next.lastFailure = signature;
  pushProgress(next, `Failure (${next.failureStreak}/${STALL_THRESHOLD}): ${failure.trim()}`, 'failure', now);
  if (isStalled(next) && next.status === 'active') {
    next.status = 'blocked';
    pushProgress(
      next,
      `Stalled: same failure ${next.failureStreak} times in a row; goal blocked.`,
      'failure',
      now,
    );
  }
  next.updatedAt = iso(now);
  return next;
}

/** Record progress that breaks a failure streak (clears stall tracking). */
export function recordSuccess(goal: GoalState, note?: string, now?: Date | string): GoalState {
  const next = cloneGoal(goal);
  next.lastFailure = null;
  next.failureStreak = 0;
  if (note) pushProgress(next, note, 'success', now);
  next.updatedAt = iso(now);
  return next;
}

// ---------------------------------------------------------------------------
// Derived state
// ---------------------------------------------------------------------------

/**
 * Completion percentage (0–100, rounded) from the criteria checklist.
 * With no criteria defined, only a done goal counts as 100%.
 */
export function goalProgressPercent(goal: GoalState): number {
  if (goal.criteria.length === 0) return goal.status === 'done' ? 100 : 0;
  const done = goal.criteria.filter((c) => c.done).length;
  return Math.round((done / goal.criteria.length) * 100);
}

/**
 * Why the loop must not start another iteration, or `null` if it may.
 * This is the one check a driver needs at the top of each iteration.
 */
export function goalStopReason(goal: GoalState): string | null {
  if (goal.status === 'done') return 'goal is done';
  if (goal.status === 'paused') return 'goal is paused';
  if (isStalled(goal)) {
    return `stalled: same failure ${goal.failureStreak} times in a row`;
  }
  if (goal.status === 'blocked') return 'goal is blocked';
  if (goal.iterations >= goal.maxIterations) {
    return `max iterations reached (${goal.iterations}/${goal.maxIterations})`;
  }
  if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) {
    return `token budget exhausted (${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)})`;
  }
  return null;
}

/** Convenience boolean form of {@link goalStopReason}. */
export function canContinueGoal(goal: GoalState): boolean {
  return goalStopReason(goal) === null;
}

/** Compact token count: `950`, `12.3k`, `1.5M`. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0';
  if (tokens < 1_000) return String(Math.floor(tokens));
  if (tokens < 1_000_000) return `${trimZero(tokens / 1_000)}k`;
  return `${trimZero(tokens / 1_000_000)}M`;
}

function trimZero(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

// ---------------------------------------------------------------------------
// /goal command parsing
// ---------------------------------------------------------------------------

/** Split a command string into tokens, honoring single/double quotes. */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: string | null = null;
  let hasCurrent = false;
  for (const ch of input) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasCurrent = true;
    } else if (/\s/.test(ch)) {
      if (hasCurrent || current !== '') tokens.push(current);
      current = '';
      hasCurrent = false;
    } else {
      current += ch;
      hasCurrent = true;
    }
  }
  if (hasCurrent || current !== '') tokens.push(current);
  return tokens;
}

/** Parse `500000`, `500k`, `2m`, `1.5m` style token budgets. */
function parseTokenAmount(raw: string, flag: string): number {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(raw.trim());
  if (!match) throw invalid(`${flag} expects a token amount like 500000, 500k or 2m, got "${raw}"`);
  const base = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  const value = Math.floor(base * (suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : 1));
  if (value < 1) throw invalid(`${flag} must be at least 1 token`);
  return value;
}

const GOAL_VERBS: Record<string, GoalCommand> = {
  status: { kind: 'status' },
  pause: { kind: 'pause' },
  resume: { kind: 'resume' },
  clear: { kind: 'clear' },
};

/**
 * Parse the arguments of a `/goal` invocation.
 *
 * - No arguments → `status` (bare `/goal` shows the current goal).
 * - A lone verb — `status`, `pause`, `resume`, `clear` → that command.
 *   A verb followed by more words is treated as an objective, so
 *   `/goal clear the cache` creates a goal instead of deleting one.
 * - Anything else → `create` with the remaining text as the objective.
 *   Flags may appear anywhere and are stripped from the objective:
 *   `--verify <cmd>` / `--verify=<cmd>` (quote multi-word commands),
 *   `--max <n>` / `--max-iterations <n>`, `--budget <amount>` /
 *   `--tokens <amount>` (`500k`, `2m` suffixes ok), and repeatable
 *   `--criteria "a; b; c"` (semicolon-separated). Unknown `--flags` are
 *   left in the objective text. A leading `/goal` token is ignored, so
 *   both `parseGoalCommand('pause')` and `parseGoalCommand('/goal pause')`
 *   work; an argv array is accepted too.
 *
 * Throws `ArgoError` (`config.invalid`) on a malformed flag value.
 */
export function parseGoalCommand(args: string | readonly string[]): GoalCommand {
  const tokens = (typeof args === 'string' ? tokenize(args) : [...args])
    .map((t) => t.trim())
    .filter((t) => t !== '');
  if (tokens[0]?.toLowerCase() === '/goal') tokens.shift();
  if (tokens.length === 0) return { kind: 'status' };

  const only = tokens.length === 1 ? tokens[0]?.toLowerCase() : undefined;
  if (only !== undefined && GOAL_VERBS[only]) return { ...GOAL_VERBS[only] };

  const command: Extract<GoalCommand, { kind: 'create' }> = { kind: 'create', objective: '' };
  const objectiveParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const eq = token.indexOf('=');
    const flag = (eq === -1 ? token : token.slice(0, eq)).toLowerCase();
    const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined && inlineValue !== '') return inlineValue;
      const next = tokens[++i];
      if (next === undefined) throw invalid(`${flag} expects a value`);
      return next;
    };

    switch (flag) {
      case '--verify':
        command.verifyCommand = takeValue();
        break;
      case '--max':
      case '--max-iterations': {
        const raw = takeValue();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) {
          throw invalid(`${flag} expects a positive integer, got "${raw}"`);
        }
        command.maxIterations = value;
        break;
      }
      case '--budget':
      case '--tokens':
        command.tokenBudget = parseTokenAmount(takeValue(), flag);
        break;
      case '--criteria': {
        const items = takeValue()
          .split(';')
          .map((s) => s.trim())
          .filter((s) => s !== '');
        command.criteria = [...(command.criteria ?? []), ...items];
        break;
      }
      default:
        objectiveParts.push(token);
    }
  }

  command.objective = objectiveParts.join(' ').trim();
  // Flags but no objective (e.g. `/goal --max 5`) reads as "show status"
  // rather than creating an empty goal.
  if (command.objective === '') return { kind: 'status' };
  return command;
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

/**
 * Human-readable goal status: objective, status, iteration and token
 * usage, criteria checklist with completion %, verify command, stall
 * warning, and the most recent progress entries.
 */
export function formatGoalStatus(goal: GoalState | null | undefined): string {
  if (!goal) return 'No goal set. Start one with /goal <objective>.';

  const doneCount = goal.criteria.filter((c) => c.done).length;
  const percent = goalProgressPercent(goal);
  const tokens =
    goal.tokenBudget !== null
      ? `${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)} tokens (${Math.min(
          100,
          Math.round((goal.tokensUsed / goal.tokenBudget) * 100),
        )}%)`
      : `${formatTokens(goal.tokensUsed)} tokens`;

  const lines: string[] = [
    `Goal: ${goal.objective}`,
    `Status: ${goal.status} · Iteration ${goal.iterations}/${goal.maxIterations} · ` +
      `Criteria ${doneCount}/${goal.criteria.length} (${percent}%) · ${tokens}`,
  ];
  if (goal.verifyCommand) lines.push(`Verify: ${goal.verifyCommand}`);
  if (isStalled(goal)) {
    lines.push(
      `Stalled: same failure ${goal.failureStreak} times in a row` +
        (goal.lastFailure ? ` — ${goal.lastFailure}` : ''),
    );
  } else if (goal.failureStreak > 0 && goal.lastFailure) {
    lines.push(`Last failure (${goal.failureStreak}/${STALL_THRESHOLD}): ${goal.lastFailure}`);
  }

  if (goal.criteria.length > 0) {
    lines.push('Criteria:');
    for (const criterion of goal.criteria) {
      lines.push(`  [${criterion.done ? 'x' : ' '}] ${criterion.text}`);
    }
  } else {
    lines.push('Criteria: none defined yet');
  }

  const recent = goal.progress.slice(-3);
  if (recent.length > 0) {
    lines.push('Recent progress:');
    for (const entry of recent) {
      lines.push(`  - [iteration ${entry.iteration}] ${entry.note}`);
    }
  }
  return lines.join('\n');
}

/**
 * The instruction block injected for the agent while a goal is active.
 * It restates the objective and checklist, the iteration/token budget,
 * and — critically — the verify gate: the goal may only be declared done
 * after the verify command has been run and passed.
 */
export function buildGoalPrompt(goal: GoalState): string {
  const percent = goalProgressPercent(goal);
  const lines: string[] = [
    'You are working toward a persistent goal. Keep going until every criterion is met and verified — do not stop after a single step or ask whether to continue.',
    '',
    `Objective: ${goal.objective}`,
    `Status: ${goal.status} · Iteration ${goal.iterations + 1} of at most ${goal.maxIterations} · Criteria ${percent}% complete`,
  ];

  if (goal.tokenBudget !== null) {
    const remaining = Math.max(0, goal.tokenBudget - goal.tokensUsed);
    lines.push(
      `Token budget: ${formatTokens(goal.tokensUsed)} used of ${formatTokens(goal.tokenBudget)} (${formatTokens(remaining)} remaining). Be economical.`,
    );
  }
  if (goal.status !== 'active') {
    lines.push(
      `Note: this goal is currently ${goal.status}. Do not start new work on it unless the user resumes it.`,
    );
  }

  lines.push('');
  if (goal.criteria.length > 0) {
    lines.push('Success criteria:');
    for (const criterion of goal.criteria) {
      lines.push(`  [${criterion.done ? 'x' : ' '}] ${criterion.text}`);
    }
  } else {
    lines.push(
      'Success criteria: none defined yet. Before doing the work, define concrete, checkable criteria for this objective and record them.',
    );
  }

  const recent = goal.progress.slice(-5);
  if (recent.length > 0) {
    lines.push('', 'Progress so far:');
    for (const entry of recent) {
      lines.push(`  - [iteration ${entry.iteration}] ${entry.note}`);
    }
  }
  if (goal.failureStreak > 0 && goal.lastFailure) {
    lines.push(
      '',
      `Warning: the last attempt failed (${goal.failureStreak}/${STALL_THRESHOLD} identical failures): ${goal.lastFailure}`,
      'Change approach — do not repeat the exact same failing action.',
    );
  }

  lines.push('', 'Rules:');
  lines.push('- Work on the next unchecked criterion. Record progress and check off criteria only with real evidence, never on assumption.');
  if (goal.verifyCommand) {
    lines.push(
      `- Verify gate: before declaring the goal done, you MUST run \`${goal.verifyCommand}\` and it must pass. If it fails, fix the cause and re-run it. Never claim the goal is complete without a passing verify run, and report its result.`,
    );
  } else {
    lines.push(
      '- Verify gate: before declaring the goal done, you MUST verify the result by running the project\'s tests/build (or the closest available check) and it must pass. Never claim the goal is complete without that evidence, and report what you ran.',
    );
  }
  lines.push(
    `- If the same failure happens ${STALL_THRESHOLD} times in a row, stop, mark the goal blocked, and report exactly what is failing instead of retrying.`,
    `- You have at most ${goal.maxIterations} iterations total. If you are blocked on something only the user can provide, say so plainly and stop.`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Verify-command detection
// ---------------------------------------------------------------------------

/** npm's placeholder test script — present but verifies nothing. */
const PLACEHOLDER_TEST = /no test specified/i;

/**
 * Pick the best verify script from a package.json `scripts` map, following
 * {@link VERIFY_SCRIPT_PRIORITY}. Pure; returns the script name or `null`.
 */
export function pickVerifyScript(
  scripts: Record<string, unknown> | null | undefined,
): string | null {
  if (!scripts || typeof scripts !== 'object') return null;
  for (const name of VERIFY_SCRIPT_PRIORITY) {
    const command = scripts[name];
    if (typeof command !== 'string' || command.trim() === '') continue;
    if (name === 'test' && PLACEHOLDER_TEST.test(command)) continue;
    return name;
  }
  return null;
}

type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

function detectPackageManager(cwd: string, packageJson: Record<string, unknown>): PackageManager {
  const declared = packageJson.packageManager;
  if (typeof declared === 'string') {
    const name = declared.split('@')[0]?.toLowerCase();
    if (name === 'bun' || name === 'pnpm' || name === 'yarn' || name === 'npm') return name;
  }
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun';
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

/**
 * Detect a verify command for the project at `cwd` from its package.json
 * scripts (`test` > `build` > `lint` > `typecheck`), prefixed with the
 * project's package manager (from the `packageManager` field or lockfile;
 * npm by default). Returns e.g. `"bun run test"`, or `null` when there is
 * no package.json or no usable script.
 */
export function detectVerifyCommand(cwd: string): string | null {
  let packageJson: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    packageJson = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const scripts =
    packageJson.scripts !== null && typeof packageJson.scripts === 'object'
      ? (packageJson.scripts as Record<string, unknown>)
      : null;
  const script = pickVerifyScript(scripts);
  if (!script) return null;
  const pm = detectPackageManager(cwd, packageJson);
  return pm === 'yarn' ? `yarn ${script}` : `${pm} run ${script}`;
}
