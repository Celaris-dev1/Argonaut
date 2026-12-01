/**
 * tool-plan — `plan_enter` / `plan_exit` (§2).
 *
 * Entering plan mode flips the session's permission mode to `plan`, which the
 * permission layer (`permissions/modes.ts#modeEffect`) interprets as
 * "read-only tools allow, everything else deny". Exiting restores the mode the
 * session was in before planning started.
 *
 * The plan text itself is kept on the session: it lives in the process-wide
 * `planStore` (keyed by session id) and, when the session store grows a
 * `setPlan` hook, is mirrored there as well.
 *
 * NOTE: this module intentionally has *no runtime imports* so it can be
 * exercised in isolation while sibling modules are still being written. Only
 * type-level imports are used (erased at transpile time).
 */

import type { PermissionMode, ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

/** Error shape compatible with `core/errors#ArgoError` (`.code` is what callers read). */
class PlanToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArgoError';
    this.code = code;
  }
}

const CODE_TOOL_FAILED = 'tool.failed';
const CODE_ABORT = 'abort';

export interface PlanState {
  sessionId: string;
  /** Latest plan text authored by the model. */
  plan: string;
  /** Permission mode currently in force for the session. */
  mode: PermissionMode;
  /** Mode to restore when the plan is exited. */
  previousMode: PermissionMode;
  /** Epoch ms of the first `plan_enter` for this planning episode. */
  enteredAt: number;
  /** Epoch ms of the most recent plan update. */
  updatedAt: number;
}

function normalizeMode(mode: PermissionMode | undefined | null, fallback: PermissionMode): PermissionMode {
  if (mode === 'ask' || mode === 'accept-edits' || mode === 'plan' || mode === 'dont-ask' || mode === 'yolo') {
    return mode;
  }
  return fallback;
}

/**
 * Per-session plan bookkeeping. Deliberately tiny and synchronous so the agent
 * loop can consult it without awaiting anything.
 */
export class PlanStore {
  private readonly states = new Map<string, PlanState>();

  /** Enter (or update) plan mode for a session. */
  enter(sessionId: string, plan: string, previousMode: PermissionMode = 'ask', now: number = Date.now()): PlanState {
    const existing = this.states.get(sessionId);
    const prev = existing
      ? normalizeMode(existing.previousMode, 'ask')
      : normalizeMode(previousMode, 'ask');
    const state: PlanState = {
      sessionId,
      plan,
      mode: 'plan',
      previousMode: prev === 'plan' ? 'ask' : prev,
      enteredAt: existing ? existing.enteredAt : now,
      updatedAt: now,
    };
    this.states.set(sessionId, state);
    return { ...state };
  }

  /** Leave plan mode, restoring the previously active mode. */
  exit(sessionId: string, plan: string, fallbackMode: PermissionMode = 'ask', now: number = Date.now()): PlanState {
    const existing = this.states.get(sessionId);
    const restored = normalizeMode(existing ? existing.previousMode : fallbackMode, 'ask');
    const state: PlanState = {
      sessionId,
      plan,
      mode: restored === 'plan' ? 'ask' : restored,
      previousMode: restored === 'plan' ? 'ask' : restored,
      enteredAt: existing ? existing.enteredAt : now,
      updatedAt: now,
    };
    this.states.set(sessionId, state);
    return { ...state };
  }

  get(sessionId: string): PlanState | undefined {
    const s = this.states.get(sessionId);
    return s ? { ...s } : undefined;
  }

  plan(sessionId: string): string | undefined {
    return this.states.get(sessionId)?.plan;
  }

  /** Current permission mode for the session, if the plan tool has ever run. */
  mode(sessionId: string): PermissionMode | undefined {
    return this.states.get(sessionId)?.mode;
  }

  isPlanning(sessionId: string): boolean {
    return this.states.get(sessionId)?.mode === 'plan';
  }

  clear(sessionId: string): void {
    this.states.delete(sessionId);
  }

  list(): PlanState[] {
    return [...this.states.values()].map((s) => ({ ...s }));
  }
}

/** Process-wide plan registry shared with the agent loop / permission layer. */
export const planStore = new PlanStore();

function configuredMode(ctx: ToolCtx): PermissionMode {
  const cfg = (ctx as unknown as { config?: { config?: { mode?: PermissionMode; permissions?: { mode?: PermissionMode } } } })
    .config;
  return normalizeMode(cfg?.config?.mode ?? cfg?.config?.permissions?.mode, 'ask');
}

function assertNotAborted(ctx: ToolCtx): void {
  if (ctx.signal?.aborted) {
    throw new PlanToolError(CODE_ABORT, 'plan tool aborted');
  }
}

function readPlan(input: unknown): string {
  const plan = (input as { plan?: unknown } | null | undefined)?.plan;
  if (typeof plan !== 'string' || plan.trim().length === 0) {
    throw new PlanToolError(CODE_TOOL_FAILED, 'plan_enter/plan_exit require a non-empty `plan` string');
  }
  return plan;
}

function emitPlanEvent(ctx: ToolCtx, name: string, payload: Record<string, unknown>): void {
  const bus = ctx.bus as unknown as { emit?: (n: string, p: unknown) => void } | undefined;
  if (!bus || typeof bus.emit !== 'function') return;
  try {
    bus.emit(name, payload);
  } catch {
    /* event delivery must never break the tool */
  }
}

async function mirrorPlanToSession(ctx: ToolCtx, plan: string): Promise<void> {
  const sessions = ctx.sessions as unknown as { setPlan?: (id: string, plan: string) => Promise<void> } | undefined;
  if (!sessions || typeof sessions.setPlan !== 'function') return;
  try {
    await sessions.setPlan(ctx.sessionId, plan);
  } catch {
    /* best effort: the in-memory planStore remains the source of truth */
  }
}

const PLAN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    plan: {
      type: 'string',
      description: 'The full, up-to-date plan text. Replaces any previously stored plan for this session.',
    },
  },
  required: ['plan'],
  additionalProperties: false,
};

export const planEnterTool: Tool<{ plan: string }> = {
  name: 'plan_enter',
  description:
    'Switch the session into plan mode and record the plan. In plan mode only read-only tools may run, so the plan can be researched and refined before any file is modified.',
  schema: PLAN_SCHEMA,
  isReadOnly: true,
  concurrencySafe: false,
  async execute(input, ctx): Promise<ToolOutput> {
    assertNotAborted(ctx);
    const plan = readPlan(input);
    const previous = planStore.get(ctx.sessionId)?.previousMode ?? configuredMode(ctx);
    const state = planStore.enter(ctx.sessionId, plan, previous);
    await mirrorPlanToSession(ctx, plan);
    emitPlanEvent(ctx, 'plan.enter', {
      sessionId: ctx.sessionId,
      plan,
      mode: state.mode,
      previousMode: state.previousMode,
    });
    return {
      text:
        `Plan mode enabled (permission mode: plan). Only read-only tools are available until plan_exit.\n\n` +
        `Plan:\n${plan}`,
    };
  },
};

export const planExitTool: Tool<{ plan: string }> = {
  name: 'plan_exit',
  description:
    'Leave plan mode, restoring the previous permission mode, and record the final plan. Call this once the plan is complete and implementation should begin.',
  schema: PLAN_SCHEMA,
  isReadOnly: true,
  concurrencySafe: false,
  async execute(input, ctx): Promise<ToolOutput> {
    assertNotAborted(ctx);
    const plan = readPlan(input);
    if (!planStore.isPlanning(ctx.sessionId)) {
      throw new PlanToolError(CODE_TOOL_FAILED, 'plan_exit called but the session is not in plan mode');
    }
    const state = planStore.exit(ctx.sessionId, plan, configuredMode(ctx));
    await mirrorPlanToSession(ctx, plan);
    emitPlanEvent(ctx, 'plan.exit', {
      sessionId: ctx.sessionId,
      plan,
      mode: state.mode,
      previousMode: state.previousMode,
    });
    return {
      text: `Plan mode disabled (permission mode: ${state.mode}). Implementation may proceed.\n\nFinal plan:\n${plan}`,
    };
  },
};

export const planTools: Tool[] = [planEnterTool, planExitTool];
