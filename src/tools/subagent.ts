/**
 * subagent tools — delegate work to a child session that runs its own agent loop.
 *
 *  - `subagent` starts a child session (new transcript, `parentId` set to the caller)
 *    and waits for its final answer, or with `background: true` returns right away.
 *  - `send_message` continues a child session that the caller started.
 *
 * Limits, all per process:
 *  - nesting depth: a session may be at most 3 levels below the root;
 *  - concurrency: at most 20 children run at once per parent session. Excess calls
 *    fail immediately rather than queue, so unrelated sessions never wait on them.
 *
 * A child works under its parent's permission mode, asks the user through the same
 * prompts, shares its skills, and spends from its budget. An answer from a background
 * child reaches the parent as a message once it is ready; the parent's turn waits for it.
 */
import type { SessionMeta, ToolOutput } from '../core/types.ts';
import type { Tool, ToolCtx } from './interface.ts';
import { ToolRegistry } from './interface.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { AgentRegistry } from '../core/agents.ts';
import { loadInstructions } from '../core/instructions.ts';
import { runLoop } from '../core/loop.ts';
import type { LoopResult } from '../core/loop.ts';
import { SteeringQueue } from '../core/steering.ts';
import { TurnBudget } from '../core/budget.ts';
import { newId } from '../lib/id.ts';
import { registry } from '../providers/interface.ts';
import type { Prompter } from '../permissions/prompt.ts';
import { baseTools } from './catalog.ts';

export const MAX_SUBAGENT_DEPTH = 3;
export const MAX_CONCURRENT_SUBAGENTS = 20;

/** Active child runs per parent session id. */
const activeByParent = new Map<string, number>();
/** Child session ids with a run in flight. */
const inFlight = new Set<string>();

export interface SubagentInput {
  agent: string;
  description: string;
  prompt: string;
  model?: string;
  background?: boolean;
}

export interface SendMessageInput {
  id: string;
  text: string;
}

/**
 * The tool set for a session: the base tools plus the subagent tools. Children get
 * the same set, so they can delegate in turn up to the depth limit. Defined here,
 * not in a separate module, because it needs the subagent tools themselves.
 */
export function createBuiltinTools(): ToolRegistry {
  const tools = new ToolRegistry();
  for (const tool of baseTools) tools.add(tool);
  tools.add(subagentTool);
  tools.add(sendMessageTool);
  return tools;
}

/** Without a user to ask, a child may read but not change anything. */
const readOnlyPrompter = (tools: ToolRegistry): Prompter => ({
  ask: async (req) => (tools.get(req.action)?.isReadOnly === true ? 'once' : 'reject'),
});

/** Run the child's loop to completion using the parent's shared services. */
async function runChild(ctx: ToolCtx, child: SessionMeta): Promise<LoopResult> {
  const agents = new AgentRegistry(ctx.config, ctx.cwd);
  const agent = agents.resolve(child.agent);
  const chain = registry.fallbackChain(child.model, []);
  const bundle = await loadInstructions({ cwd: ctx.cwd, config: ctx.config });
  const tools = ctx.tools ?? createBuiltinTools();

  // Let the user see what the child is doing under the call that started it.
  const off = ctx.bus.on('tool.start', (e) => {
    if (e.sessionId === child.id) ctx.emitProgress?.(`${e.name} ${describe(e.input)}`.trim());
  });
  const result = await runLoop({
    session: child,
    agent,
    chain,
    store: ctx.sessions,
    tools,
    permissions: ctx.permissions,
    prompter: ctx.prompter ?? readOnlyPrompter(tools),
    snapshot: ctx.snapshot,
    snapshots: false, // The parent took one before starting the child.
    mode: ctx.mode,
    cfg: ctx.config,
    bus: ctx.bus,
    steering: new SteeringQueue(),
    budget: new TurnBudget({ maxBudgetUsd: ctx.budgetLeftUsd }),
    instructions: bundle.text ? [bundle.text] : [],
    skills: ctx.skills ?? [],
    signal: ctx.signal,
    askUser: ctx.askUser,
  }).finally(off);
  if (result.usage) ctx.charge?.(result.usage, result.costUsd ?? 0);
  return result;
}

/** The one argument that tells the most about a call. */
function describe(input: Record<string, unknown>): string {
  const value = input.path ?? input.command ?? input.pattern ?? input.query ?? input.url ?? input.description;
  return typeof value === 'string' ? value.split('\n')[0]!.slice(0, 100) : '';
}

/** Number of ancestors above `sessionId` (0 for a root session). */
async function depthOf(ctx: ToolCtx, sessionId: string): Promise<number> {
  let depth = 0;
  let current = await ctx.sessions.get(sessionId);
  while (current?.parentId !== undefined && depth <= MAX_SUBAGENT_DEPTH + 1) {
    depth += 1;
    current = await ctx.sessions.get(current.parentId);
  }
  return depth;
}

/** Start a run for `child` with `prompt` as its next user message, tracking the limits. */
async function startRun(ctx: ToolCtx, child: SessionMeta, prompt: string, parentId: string): Promise<LoopResult> {
  // Claim the slot synchronously, before any await, so the limit is exact.
  activeByParent.set(parentId, (activeByParent.get(parentId) ?? 0) + 1);
  inFlight.add(child.id);
  try {
    await ctx.sessions.appendMessage({
      id: newId('msg_'),
      sessionId: child.id,
      role: 'user',
      parts: [{ type: 'text', text: prompt }],
      createdAt: Date.now(),
    });
    return await runChild(ctx, child);
  } finally {
    inFlight.delete(child.id);
    const left = (activeByParent.get(parentId) ?? 1) - 1;
    if (left <= 0) activeByParent.delete(parentId);
    else activeByParent.set(parentId, left);
  }
}

function formatOutput(sessionId: string, result: LoopResult): ToolOutput {
  // Say so when the child stopped early, so its answer is not taken as complete.
  const early = result.stopReason === 'end' ? '' : `stopped early: ${result.stopReason}\n`;
  return { text: `session: ${sessionId}\n${early}${result.result ?? ''}`.trimEnd() };
}

function checkConcurrency(parentId: string): void {
  if ((activeByParent.get(parentId) ?? 0) >= MAX_CONCURRENT_SUBAGENTS) {
    throw new ArgoError(
      Codes.ToolFailed,
      `too many concurrent subagents for this session (limit ${MAX_CONCURRENT_SUBAGENTS})`,
    );
  }
}

export const subagentTool: Tool<SubagentInput> = {
  name: 'subagent',
  description:
    'Delegate a self-contained task to a subagent that runs in its own session with its own transcript. ' +
    'Returns the subagent\'s final answer and its session id, which send_message can continue. ' +
    'Call it several times in one step to run subagents in parallel. ' +
    'With background set to true you can keep working; the answer is sent to you later. ' +
    'It takes as long as the task does and starts without what you know, so use it for large or parallel work, or when the user asks. ' +
    'Check your own changes yourself.',
  schema: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'Agent to run: "explore" to find things in the code, "general" for any task, "review" to check changes, or a custom agent.' },
      description: { type: 'string', description: 'Short label for the task (3-6 words).' },
      prompt: { type: 'string', description: 'Complete instructions for the subagent.' },
      model: { type: 'string', description: 'Optional model spec; defaults to the agent or config model.' },
      background: { type: 'boolean', description: 'Start without waiting for the answer.' },
    },
    required: ['agent', 'description', 'prompt'],
  },
  isReadOnly: false,
  concurrencySafe: true,

  async execute(input, ctx) {
    const parent = await ctx.sessions.get(ctx.sessionId);
    if (!parent) throw new ArgoError(Codes.ToolFailed, `parent session not found: ${ctx.sessionId}`);
    if ((await depthOf(ctx, ctx.sessionId)) >= MAX_SUBAGENT_DEPTH) {
      throw new ArgoError(Codes.ToolFailed, `subagent depth limit reached (${MAX_SUBAGENT_DEPTH})`);
    }
    checkConcurrency(ctx.sessionId);

    const resolved = new AgentRegistry(ctx.config, ctx.cwd).resolve(input.agent);
    // Explicit model, then the agent's own, then the model this session runs on.
    const model = input.model ?? resolved.model ?? parent.model;
    if (!model) throw new ArgoError(Codes.ConfigInvalid, 'no model configured for the subagent');

    const child = await ctx.sessions.create({
      id: newId('ses_'),
      projectDir: ctx.cwd,
      title: input.description.slice(0, 60),
      parentId: ctx.sessionId,
      agent: resolved.name,
      model,
      archived: false,
    });

    if (input.background === true) {
      const work = startRun(ctx, child, input.prompt, ctx.sessionId).then(
        (result) => `${input.description}\n${formatOutput(child.id, result).text}`,
        (err: unknown) => `${input.description}\nsession: ${child.id}\nfailed: ${err instanceof Error ? err.message : String(err)}`,
      );
      ctx.background?.(work);
      return { text: `session: ${child.id}\nstarted in background; its answer will be sent to you when it is ready` };
    }

    const result = await startRun(ctx, child, input.prompt, ctx.sessionId);
    return formatOutput(child.id, result);
  },
};

export const sendMessageTool: Tool<SendMessageInput> = {
  name: 'send_message',
  description:
    'Continue a subagent session that this session started: sends text as its next user message, ' +
    'waits for its answer and returns it.',
  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Session id returned by subagent.' },
      text: { type: 'string', description: 'The follow-up message.' },
    },
    required: ['id', 'text'],
  },
  isReadOnly: false,
  concurrencySafe: true,

  async execute(input, ctx) {
    const child = await ctx.sessions.get(input.id);
    if (!child || child.parentId !== ctx.sessionId) {
      throw new ArgoError(Codes.ToolFailed, `no subagent session ${input.id} started by this session`);
    }
    if (inFlight.has(child.id)) {
      throw new ArgoError(Codes.ToolFailed, `subagent ${input.id} is still running`);
    }
    checkConcurrency(ctx.sessionId);
    const result = await startRun(ctx, child, input.text, ctx.sessionId);
    return formatOutput(child.id, result);
  },
};
