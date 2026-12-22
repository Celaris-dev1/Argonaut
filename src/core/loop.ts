/**
 * agent-loop — one run of the model/tool cycle for a session.
 *
 * Each step:
 *  1. budget check, then compaction if the transcript is near the window limit;
 *  2. build the prompt context (instructions, transcript window, allowed tools);
 *  3. stream the model through the fallback chain (retries and provider hand-off
 *     are handled by `streamWithFallback`);
 *  4. persist the assistant message and its parts, then charge its cost;
 *  5. with no tool calls, finish (or continue when a queued steering message waits);
 *  6. otherwise check permissions for each call, snapshot once per turn before the
 *     first mutating tool, execute (read-only concurrency-safe tools in parallel),
 *     persist the tool results, drain injected steering messages, and go again.
 *
 * Every tool call in a persisted assistant message is answered by a persisted tool
 * result, even when it was denied, refused, or the run was interrupted, so the
 * transcript stays valid for the next provider request.
 */
import type {
  EffortLevel,
  Message,
  Part,
  PermissionMode,
  ReasoningPart,
  TextPart,
  ToolCallPart,
  ToolOutput,
  ToolResultPart,
  SessionMeta,
  Usage,
} from './types.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { ResolvedAgent } from './agents.ts';
import type { Skill } from './skills.ts';
import type { EventBus } from './event-bus.ts';
import type { SteeringQueue } from './steering.ts';
import type { TurnBudget } from './budget.ts';
import type { SessionStore } from '../storage/sessions.ts';
import type { PermissionEngine, PermissionRequest, PermissionReply } from '../permissions/engine.ts';
import type { Prompter } from '../permissions/prompt.ts';
import type {
  QuestionAnswer,
  QuestionRequest,
  SnapshotLike,
  Tool,
  ToolCtx,
  ToolRegistry,
} from '../tools/interface.ts';
import type { BuiltContext } from './context.ts';
import type { PromptRequest, ResolvedModel, StreamDelta, ToolSchema } from '../providers/interface.ts';
import { ArgoError, Codes } from './errors.ts';
import { buildContext } from './context.ts';
import { maybeCompact } from './compaction.ts';
import { costOf } from './cost.ts';
import { streamWithFallback } from '../providers/fallback.ts';
import { buildPattern } from '../permissions/engine.ts';
import { evaluable, parseShell } from '../permissions/shell-parser.ts';
import { newId } from '../lib/id.ts';

export interface LoopOptions {
  session: SessionMeta;
  agent: ResolvedAgent;
  chain: ResolvedModel[];
  store: SessionStore;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  prompter: Prompter;
  snapshot: SnapshotLike;
  cfg: LoadedConfig;
  bus: EventBus;
  steering: SteeringQueue;
  budget: TurnBudget;
  effort?: EffortLevel;
  allowedTools?: string[];
  disallowedTools?: string[];
  instructions: string[];
  skills: Skill[];
  signal?: AbortSignal;
  /** Permission mode for the engine's defaults. Falls back to config, then `ask`. */
  mode?: PermissionMode;
  /**
   * Answers the `question` tool. Omitted headless: the tool then picks the first
   * option of every question.
   */
  askUser?(q: QuestionRequest): Promise<QuestionAnswer>;
}

export interface LoopResult {
  /** `end`, `step_cap`, `interrupt`, `budget` or `turn_limit`. */
  stopReason: string;
  /** Text of the final assistant message. */
  result?: string;
  usage?: Usage;
  costUsd?: number;
  permissionDenials?: PermissionRequest[];
}

/** Nominal retry schedule of `streamWithFallback`, reported as `nextDelayMs`. */
const RETRY_DELAYS_MS = [1000, 2000, 4000];

/** What the model produced in one step. */
interface ModelTurn {
  messageId: string;
  text: string;
  reasoning: string;
  calls: ToolCallPart[];
  /** Calls whose streamed arguments were not valid JSON object text. */
  invalidCalls: Set<string>;
  usage: Usage;
  servedIndex: number;
  interrupted: boolean;
}

/** A call after the permission phase: runnable, or answered with a refusal. */
interface PlannedCall {
  call: ToolCallPart;
  tool?: Tool;
  refusal?: string;
}

export async function runLoop(opts: LoopOptions): Promise<LoopResult> {
  return new Loop(opts).run();
}

class Loop {
  private readonly signal: AbortSignal;
  private readonly allowedNames: Set<string>;
  private readonly mode: PermissionMode;
  private readonly usage: Usage = emptyUsage();
  private costUsd = 0;
  private readonly denials: PermissionRequest[] = [];
  private snapshotTaken = false;
  private lastUserMessageId = '';
  private lastText = '';

  constructor(private readonly opts: LoopOptions) {
    const signals = [opts.steering.signal];
    if (opts.signal) signals.push(opts.signal);
    this.signal = AbortSignal.any(signals);
    this.allowedNames = new Set(
      opts.tools.schemas(opts.allowedTools, opts.disallowedTools).map((s) => s.name),
    );
    this.mode = opts.mode ?? opts.cfg.config.mode ?? opts.cfg.config.permissions?.mode ?? 'ask';
  }

  async run(): Promise<LoopResult> {
    const history = await this.opts.store.getMessages(this.opts.session.id);
    this.lastUserMessageId = history.filter((m) => m.role === 'user').at(-1)?.id ?? '';

    try {
      return await this.drive();
    } catch (err) {
      if (isAbortError(err) || this.signal.aborted) return this.result('interrupt');
      const stop = budgetStopReason(err);
      if (stop) return this.result(stop);
      throw err;
    }
  }

  private async drive(): Promise<LoopResult> {
    const { opts } = this;
    const sessionId = opts.session.id;
    const steps = opts.agent.steps;

    for (let step = 0; ; step++) {
      if (this.signal.aborted) return this.result('interrupt');
      if (steps !== undefined && step >= steps) return this.result('step_cap');

      opts.budget.beforeTurn();
      await maybeCompact({ sessionId, store: opts.store, chain: opts.chain, cfg: opts.cfg, bus: opts.bus });

      const context = await this.buildPrompt();
      const turn = await this.callModel(context);
      this.lastText = turn.text;

      if (turn.interrupted) {
        await this.persistPartial(turn);
        return this.result('interrupt');
      }

      const costUsd = await this.persistAssistant(turn);
      await this.chargeTurn(turn, costUsd);

      if (turn.calls.length === 0) {
        const queued = opts.steering.pop();
        if (queued === null) return this.result('end');
        await this.appendUser(queued);
        continue;
      }

      const results = await this.executeCalls(turn);
      await this.persistToolResults(turn.messageId, results);

      for (let injected = opts.steering.popInjected(); injected !== null; injected = opts.steering.popInjected()) {
        await this.appendUser(injected);
      }
    }
  }

  private async buildPrompt(): Promise<BuiltContext> {
    const { opts } = this;
    const context = await buildContext({
      session: opts.session,
      agent: opts.agent,
      store: opts.store,
      cfg: opts.cfg,
      instructions: opts.instructions,
      skills: opts.skills,
      cwd: opts.session.projectDir,
      tools: opts.tools,
    });
    context.tools = context.tools.filter((t: ToolSchema) => this.allowedNames.has(t.name));
    return context;
  }

  /* ------------------------------------------------------------------ */
  /* model call                                                          */
  /* ------------------------------------------------------------------ */

  private async callModel(context: BuiltContext): Promise<ModelTurn> {
    const { opts } = this;
    const sessionId = opts.session.id;
    const served = { index: 0 };
    const chain = trackServed(opts.chain, served);

    const request: PromptRequest = {
      model: chain[0]!.model.id,
      messages: context.messages,
      system: context.system,
      tools: context.tools,
      signal: this.signal,
      cacheHints: true,
      sessionId,
    };
    if (opts.effort !== undefined) request.effort = opts.effort;

    const turn: ModelTurn = {
      messageId: newId('msg_'),
      text: '',
      reasoning: '',
      calls: [],
      invalidCalls: new Set(),
      usage: emptyUsage(),
      servedIndex: 0,
      interrupted: false,
    };
    opts.bus.emit('message.start', { sessionId, messageId: turn.messageId, role: 'assistant' });

    const pending = new Map<string, { name: string; json: string }>();
    try {
      const stream = streamWithFallback(chain, request, (attempt, err) => {
        opts.bus.emit('loop.retry', {
          sessionId,
          attempt,
          error: errorText(err),
          nextDelayMs: RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 0,
        });
      });
      for await (const delta of stream) {
        this.onDelta(turn, pending, delta);
      }
    } catch (err) {
      if (!isAbortError(err) && !this.signal.aborted) throw err;
      turn.interrupted = true;
    }

    turn.servedIndex = served.index;
    return turn;
  }

  private onDelta(turn: ModelTurn, pending: Map<string, { name: string; json: string }>, delta: StreamDelta): void {
    const { bus, session } = this.opts;
    const sessionId = session.id;
    switch (delta.type) {
      case 'text': {
        turn.text += delta.text ?? '';
        const part: TextPart = { type: 'text', text: turn.text };
        bus.emit('message.part', { sessionId, messageId: turn.messageId, part, delta: delta.text });
        return;
      }
      case 'reasoning': {
        turn.reasoning += delta.text ?? '';
        const part: ReasoningPart = { type: 'reasoning', text: turn.reasoning };
        bus.emit('message.part', { sessionId, messageId: turn.messageId, part, delta: delta.text });
        return;
      }
      case 'tool_call_start': {
        pending.set(delta.callId ?? '', { name: delta.name ?? '', json: '' });
        return;
      }
      case 'tool_call_delta': {
        const entry = pending.get(delta.callId ?? '');
        if (entry) entry.json += delta.inputDelta ?? '';
        return;
      }
      case 'tool_call_end': {
        const id = delta.callId ?? '';
        const entry = pending.get(id) ?? { name: delta.name ?? '', json: '' };
        pending.delete(id);
        const input = parseInput(entry.json);
        if (input === undefined) turn.invalidCalls.add(id);
        const call: ToolCallPart = {
          type: 'tool_call',
          id,
          name: entry.name || (delta.name ?? ''),
          input: input ?? {},
        };
        turn.calls.push(call);
        bus.emit('message.part', { sessionId, messageId: turn.messageId, part: call });
        return;
      }
      case 'usage': {
        if (delta.usage) addUsage(turn.usage, delta.usage);
        return;
      }
      default:
        return;
    }
  }

  /* ------------------------------------------------------------------ */
  /* persistence and accounting                                          */
  /* ------------------------------------------------------------------ */

  /** Persist the assistant message and its parts. Returns the step's cost in USD. */
  private async persistAssistant(turn: ModelTurn): Promise<number> {
    const { opts } = this;
    const sessionId = opts.session.id;
    const parts: Part[] = [];
    if (turn.reasoning) parts.push({ type: 'reasoning', text: turn.reasoning });
    if (turn.text) parts.push({ type: 'text', text: turn.text });
    parts.push(...turn.calls);

    const served = opts.chain[turn.servedIndex]!;
    const costUsd = costOf(served.model, turn.usage);
    if (parts.length > 0) {
      const message: Message = {
        id: turn.messageId,
        sessionId,
        role: 'assistant',
        parts,
        createdAt: Date.now(),
        usage: turn.usage,
        costUsd,
        model: served.spec,
        agent: opts.agent.name,
        parentMessageId: this.lastUserMessageId || undefined,
      };
      await opts.store.appendMessage(message);
    }
    addUsage(this.usage, turn.usage);
    this.costUsd += costUsd;
    opts.bus.emit('message.end', { sessionId, messageId: turn.messageId, usage: turn.usage, costUsd });
    return costUsd;
  }

  /**
   * Charge a persisted step against the budget. If a limit is crossed, calls the
   * step made are answered with refusals first so the transcript stays valid.
   */
  private async chargeTurn(turn: ModelTurn, costUsd: number): Promise<void> {
    const { opts } = this;
    opts.bus.emit('loop.budget', { sessionId: opts.session.id, spent: this.costUsd, limit: opts.budget.budgetLimit });
    try {
      opts.budget.afterTurn(costUsd);
    } catch (err) {
      if (turn.calls.length > 0) {
        await this.persistToolResults(
          turn.messageId,
          turn.calls.map((c) => refusal(c.id, 'not run: budget limit reached')),
        );
      }
      throw err;
    }
  }

  /** Keep what an interrupted step produced so the transcript stays valid. */
  private async persistPartial(turn: ModelTurn): Promise<void> {
    if (turn.text || turn.reasoning || turn.calls.length > 0) {
      await this.persistAssistant(turn);
    }
    if (turn.calls.length > 0) {
      await this.persistToolResults(
        turn.messageId,
        turn.calls.map((c) => refusal(c.id, 'interrupted before execution')),
      );
    }
  }

  private async persistToolResults(parentId: string, results: ToolResultPart[]): Promise<void> {
    const { opts } = this;
    await opts.store.appendMessage({
      id: newId('msg_'),
      sessionId: opts.session.id,
      role: 'tool',
      parts: results,
      createdAt: Date.now(),
      agent: opts.agent.name,
      parentMessageId: parentId,
    });
  }

  private async appendUser(text: string): Promise<void> {
    const { opts } = this;
    await opts.store.appendMessage({
      id: newId('msg_'),
      sessionId: opts.session.id,
      role: 'user',
      parts: [{ type: 'text', text }],
      createdAt: Date.now(),
      agent: opts.agent.name,
    });
  }

  /* ------------------------------------------------------------------ */
  /* tool execution                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Permission-check every call (prompts run one at a time, in order), then execute
   * the runnable ones. Consecutive read-only concurrency-safe calls run in parallel;
   * everything else runs in sequence. Returns one result per call, in call order.
   */
  private async executeCalls(turn: ModelTurn): Promise<ToolResultPart[]> {
    const planned: PlannedCall[] = [];
    for (const call of turn.calls) {
      planned.push(await this.plan(call, turn.invalidCalls.has(call.id)));
    }

    const outputs = new Map<string, ToolResultPart>();
    let batch: PlannedCall[] = [];
    const flush = async (): Promise<void> => {
      const group = batch;
      batch = [];
      const done = await Promise.all(group.map((p) => this.execute(p)));
      group.forEach((p, i) => outputs.set(p.call.id, done[i]!));
    };

    for (const item of planned) {
      const tool = item.tool;
      if (item.refusal === undefined && tool?.isReadOnly === true && tool.concurrencySafe === true) {
        batch.push(item);
        continue;
      }
      await flush();
      outputs.set(item.call.id, item.refusal !== undefined ? refusal(item.call.id, item.refusal) : await this.execute(item));
    }
    await flush();

    return turn.calls.map((c) => outputs.get(c.id) ?? refusal(c.id, 'not executed'));
  }

  /** Resolve the tool and its permission for one call. */
  private async plan(call: ToolCallPart, invalidArguments: boolean): Promise<PlannedCall> {
    const { opts } = this;
    if (!this.allowedNames.has(call.name)) {
      return { call, refusal: `tool "${call.name}" is not enabled for this run` };
    }
    const tool = opts.tools.get(call.name);
    if (!tool) return { call, refusal: `unknown tool "${call.name}"` };
    if (invalidArguments) return { call, refusal: `arguments for "${call.name}" were not valid JSON` };

    let askTarget: string | undefined;
    for (const target of targetsOf(tool.name, call.input)) {
      const decision = opts.permissions.check(tool.name, target, { mode: this.mode, toolName: tool.name });
      if (decision.effect === 'deny') {
        const req = this.request(tool.name, target, call);
        this.denials.push(req);
        return { call, tool, refusal: `permission denied for ${req.pattern}` };
      }
      if (decision.effect === 'ask') askTarget ??= target;
    }
    if (askTarget === undefined) return { call, tool };

    const req = this.request(tool.name, askTarget, call);
    opts.bus.emit('permission.request', { sessionId: opts.session.id, req });
    const reply: PermissionReply = await opts.prompter.ask(req);
    opts.bus.emit('permission.reply', { sessionId: opts.session.id, requestId: req.id, reply });

    if (reply === 'reject') {
      this.denials.push(req);
      return { call, tool, refusal: `permission rejected for ${req.pattern}` };
    }
    if (reply === 'always') {
      await opts.permissions.recordAlways({ action: tool.name, pattern: req.pattern, effect: 'allow' });
    }
    return { call, tool };
  }

  private request(action: string, target: string, call: ToolCallPart): PermissionRequest {
    return {
      id: newId('prm_'),
      action,
      pattern: buildPattern(action, target),
      detail: { callId: call.id, input: call.input },
      sessionId: this.opts.session.id,
    };
  }

  /** Execute one runnable call and return its result. Never throws except on abort-free bus errors. */
  private async execute(item: PlannedCall): Promise<ToolResultPart> {
    const { opts } = this;
    const { call, tool } = item;
    if (tool === undefined) return refusal(call.id, 'unknown tool');
    if (this.signal.aborted) return refusal(call.id, 'interrupted before execution');

    if (tool.isReadOnly !== true) {
      try {
        await this.ensureSnapshot();
      } catch (err) {
        return refusal(call.id, `snapshot failed; tool not run: ${errorText(err)}`);
      }
    }

    const ctx: ToolCtx = {
      sessionId: opts.session.id,
      cwd: opts.session.projectDir,
      signal: this.signal,
      permissions: opts.permissions,
      config: opts.cfg,
      bus: opts.bus,
      snapshot: opts.snapshot,
      sessions: opts.store,
      askUser: opts.askUser,
    };

    opts.bus.emit('tool.start', { sessionId: opts.session.id, callId: call.id, name: call.name, input: call.input });
    const started = Date.now();
    let output: ToolOutput;
    let isError = false;
    try {
      output = await tool.execute(call.input, ctx);
    } catch (err) {
      isError = true;
      output = { text: this.signal.aborted ? 'interrupted' : errorText(err) };
    }
    opts.bus.emit('tool.end', {
      sessionId: opts.session.id,
      callId: call.id,
      output,
      isError,
      durationMs: Date.now() - started,
    });
    return isError
      ? { type: 'tool_result', callId: call.id, output, isError: true }
      : { type: 'tool_result', callId: call.id, output };
  }

  /** One snapshot per turn, taken before the first mutating tool runs. */
  private async ensureSnapshot(): Promise<void> {
    if (this.snapshotTaken) return;
    const { opts } = this;
    const meta = await opts.snapshot.create(opts.session.id, this.lastUserMessageId);
    this.snapshotTaken = true;
    opts.bus.emit('snapshot.created', { sessionId: opts.session.id, snapshotId: meta.id });
  }

  /* ------------------------------------------------------------------ */

  private result(stopReason: string): LoopResult {
    return {
      stopReason,
      result: this.lastText,
      usage: { ...this.usage },
      costUsd: this.costUsd,
      permissionDenials: [...this.denials],
    };
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

/** Wrap each chain entry so the loop learns which provider served the last attempt. */
function trackServed(chain: ResolvedModel[], served: { index: number }): ResolvedModel[] {
  return chain.map((entry, index) => ({
    ...entry,
    provider: {
      id: entry.provider.id,
      listModels: () => entry.provider.listModels(),
      stream: (req: PromptRequest) => {
        served.index = index;
        return entry.provider.stream(req);
      },
    },
  }));
}

function addUsage(into: Usage, from: Usage): void {
  into.input += from.input;
  into.output += from.output;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.reasoning += from.reasoning;
}

/** Parse streamed tool-call arguments. Empty is `{}`; anything but a JSON object is `undefined`. */
function parseInput(json: string): Record<string, unknown> | undefined {
  if (json.trim() === '') return {};
  try {
    const value: unknown = JSON.parse(json);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Not JSON: reported to the model as a tool error below.
  }
  return undefined;
}

/** Strings the permission engine judges for a call. */
function targetsOf(name: string, input: Record<string, unknown>): string[] {
  if (name === 'shell' && typeof input.command === 'string') {
    const command = input.command;
    const parsed = parseShell(command);
    const targets = parsed.length > 0 ? parsed.map((p) => p.argv.join(' ')) : [command];
    if (!evaluable(command)) targets.push(command);
    return targets;
  }
  for (const key of ['path', 'file_path', 'url', 'command']) {
    const value = input[key];
    if (typeof value === 'string') return [value];
  }
  // Searches without a path cover the opened folder.
  if (name === 'glob' || name === 'grep') return ['.'];
  return [JSON.stringify(input)];
}

function refusal(callId: string, text: string): ToolResultPart {
  return { type: 'tool_result', callId, output: { text }, isError: true };
}

function isAbortError(err: unknown): boolean {
  if (err instanceof ArgoError) return err.code === Codes.Abort;
  return err instanceof Error && err.name === 'AbortError';
}

function budgetStopReason(err: unknown): 'budget' | 'turn_limit' | undefined {
  if (!(err instanceof ArgoError)) return undefined;
  if (err.code === Codes.BudgetExceeded) return 'budget';
  if (err.code === Codes.TurnLimit) return 'turn_limit';
  return undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
