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
 *     first mutating tool, execute (concurrency-safe tools in parallel), persist the
 *     tool results, drain injected steering messages, and go again.
 *
 * Recovery, so that one bad step does not end the work:
 *  - a request the provider rejects as too long is compacted and sent once more;
 *  - calls that are clear but malformed are repaired (`tools/repair.ts`);
 *  - an empty or cut-off answer gets a nudge, twice at most;
 *  - a call repeated with the same result is pointed out, and eventually stopped;
 *  - on the last allowed step the model is told to sum up instead of being cut off.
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
import type { PermissionRule } from '../config/schema.ts';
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
import { forceCompact, maybeCompact } from './compaction.ts';
import { costOf } from './cost.ts';
import { streamWithFallback } from '../providers/fallback.ts';
import { buildPattern } from '../permissions/engine.ts';
import { evaluable, parseShell } from '../permissions/shell-parser.ts';
import { newId } from '../lib/id.ts';
import { Hooks } from './hooks.ts';
import type { HookResult } from './hooks.ts';
import { diagnose } from './lsp.ts';
import { formatFile } from './format.ts';
import { safeJson } from './transcript.ts';
import { changedFiles, patchPaths } from '../tools/changed-files.ts';
import { describeArguments, parseArguments, repairInput, resolveToolName } from '../tools/repair.ts';
import { toolOutputDir } from '../tools/output-dir.ts';
import { truncate } from '../tools/truncate.ts';
import { DEFER_ABOVE_CHARS, searchTools } from '../tools/find-tools.ts';
import { planStore } from '../tools/plan.ts';

export interface LoopOptions {
  session: SessionMeta;
  agent: ResolvedAgent;
  chain: ResolvedModel[];
  store: SessionStore;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  prompter: Prompter;
  snapshot: SnapshotLike;
  /** Snapshot the work tree before the first change of a turn. On unless `false`. */
  snapshots?: boolean;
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
  /**
   * Permission mode for the engine's defaults; a function is read before every call, so
   * the user can switch mid-turn. Falls back to config, then `ask`.
   */
  mode?: PermissionMode | (() => PermissionMode);
  /**
   * Answers the `question` tool. Omitted headless: the tool then picks the first
   * option of every question.
   */
  askUser?(q: QuestionRequest): Promise<QuestionAnswer>;
}

export interface LoopResult {
  /** `end`, `step_cap`, `stuck`, `interrupt`, `budget` or `turn_limit`. */
  stopReason: string;
  /** Text of the final assistant message. */
  result?: string;
  usage?: Usage;
  costUsd?: number;
  permissionDenials?: PermissionRequest[];
}

/** Nominal retry schedule of `streamWithFallback`, reported as `nextDelayMs`. */
const RETRY_DELAYS_MS = [1000, 2000, 4000];

/** Answers that were empty or cut off are nudged this many times per run. */
const MAX_NUDGES = 2;
/** The same call with the same result: point it out from here on... */
const REPEAT_WARNING = 3;
/** ...and give up here. */
const REPEAT_LIMIT = 8;
/** Polling is supposed to repeat. */
const POLLING_TOOLS = new Set(['task_output']);

/** Tools that change nothing on disk themselves, so they need no snapshot. */
const SESSION_ONLY_TOOLS = new Set(['todo', 'task_stop']);

const PLAN_NOTE =
  'Plan mode is on: change nothing. Look around as much as you need, then answer with a plan for the user to approve.';

const LAST_STEP_NOTE =
  'This is the last step you have for this turn. Do not call any tools. ' +
  'Say what is done, what is left, and what to do next.';

/** What the model produced in one step. */
interface ModelTurn {
  messageId: string;
  text: string;
  reasoning: string;
  reasoningField?: ReasoningPart['field'];
  calls: ToolCallPart[];
  /** Calls whose streamed arguments were not valid JSON object text. */
  invalidCalls: Set<string>;
  usage: Usage;
  servedIndex: number;
  interrupted: boolean;
  finishReason?: StreamDelta['finishReason'];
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
  /** Stops background work when the run ends without waiting for it. */
  private readonly ended = new AbortController();
  private readonly allowedNames: Set<string>;
  private readonly usage: Usage = emptyUsage();
  private costUsd = 0;
  /** Cost of model use by tools (subagents) not yet counted against the budget. */
  private chargedByTools = 0;
  private readonly denials: PermissionRequest[] = [];
  private snapshot: Promise<void> | undefined;
  private readonly hooks: Hooks;
  private readonly agentRules: PermissionRule[];
  /** Context for the next request only; never stored. */
  private notes: string[] = [];
  private nudges = 0;
  /** Tools left out of the last request, and those the model has looked up. */
  private hiddenTools: ToolSchema[] = [];
  private lastTools: ToolSchema[];
  private readonly foundTools = new Set<string>();
  /** Consecutive uses of the same call that gave the same result. */
  private repeat = { key: '', count: 0 };
  /** Work started by tools that outlives their call, and what has come back from it. */
  private readonly pendingWork = new Set<Promise<void>>();
  private readonly finishedWork: string[] = [];
  private lastUserMessageId = '';
  private lastText = '';

  constructor(private readonly opts: LoopOptions) {
    const signals = [opts.steering.signal, this.ended.signal];
    if (opts.signal) signals.push(opts.signal);
    this.signal = AbortSignal.any(signals);
    this.allowedNames = allowedTools(opts);
    this.lastTools = opts.tools.schemas().filter((t) => this.allowedNames.has(t.name) && !opts.tools.get(t.name)?.deferrable);
    this.hooks = new Hooks(opts.cfg.config.hooks, opts.session.projectDir, opts.session.id);
    // An agent definition that came with the project may tighten permissions, not loosen them.
    const rules = opts.agent.permissions ?? [];
    this.agentRules = opts.agent.source === 'project' ? rules.filter((r) => r.effect !== 'allow') : rules;
  }

  async run(): Promise<LoopResult> {
    const history = await this.opts.store.getMessages(this.opts.session.id);
    const request = history.filter((m) => m.role === 'user').at(-1);
    this.lastUserMessageId = request?.id ?? '';

    try {
      if (this.hooks.has('SessionStart') && history.length <= 1) {
        this.note(await this.hooks.run('SessionStart', { source: 'startup' }, this.signal));
      }
      if (this.hooks.has('UserPromptSubmit')) {
        const prompt = request?.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n') ?? '';
        const verdict = await this.hooks.run('UserPromptSubmit', { prompt }, this.signal);
        if (verdict.block !== undefined) {
          this.lastText = `Blocked by a hook: ${verdict.block}`;
          this.notice(this.lastText);
          return this.result('end');
        }
        this.note(verdict);
      }
      return await this.drive();
    } catch (err) {
      if (isAbortError(err) || this.signal.aborted) return this.result('interrupt');
      const stop = budgetStopReason(err);
      if (stop) return this.result(stop);
      throw err;
    } finally {
      this.ended.abort();
    }
  }

  private get mode(): PermissionMode {
    const { mode, cfg } = this.opts;
    return (typeof mode === 'function' ? mode() : mode) ?? cfg.config.mode ?? cfg.config.permissions?.mode ?? 'ask';
  }

  private async drive(): Promise<LoopResult> {
    const { opts } = this;
    const steps = opts.agent.steps;

    for (let step = 0; ; step++) {
      if (this.signal.aborted) return this.result('interrupt');
      if (steps !== undefined && step >= steps) return this.result('step_cap');
      const lastStep = steps !== undefined && steps > 1 && step === steps - 1;
      if (lastStep) this.notes.push(LAST_STEP_NOTE);

      opts.budget.beforeTurn();
      await maybeCompact(this.compaction());

      const turn = await this.callModel();
      this.lastText = turn.text;

      if (turn.interrupted) {
        await this.persistPartial(turn);
        return this.result('interrupt');
      }

      const costUsd = await this.persistAssistant(turn);
      await this.chargeTurn(turn, costUsd);

      if (lastStep) {
        if (turn.calls.length > 0) {
          await this.persistToolResults(turn.messageId, turn.calls.map((c) => refusal(c.id, 'not run: step limit reached')));
        }
        return this.result(turn.calls.length > 0 ? 'step_cap' : 'end');
      }

      if (turn.calls.length === 0) {
        if (await this.continues(turn)) continue;
        return this.result(this.signal.aborted ? 'interrupt' : 'end');
      }

      const results = await this.executeCalls(turn);
      await this.persistToolResults(turn.messageId, results);
      if (this.repeat.count >= REPEAT_LIMIT) {
        this.lastText = turn.text || 'Stopped: the same tool call kept giving the same result.';
        this.notice('Stopped: the same tool call kept giving the same result.');
        return this.result('stuck');
      }

      for (let injected = opts.steering.popInjected(); injected !== null; injected = opts.steering.popInjected()) {
        await this.appendUser(injected);
      }
      await this.deliverFinishedWork();
    }
  }

  /** After an answer without tool calls: is there a reason to go on? */
  private async continues(turn: ModelTurn): Promise<boolean> {
    const { opts } = this;
    const queued = opts.steering.pop();
    if (queued !== null) {
      await this.appendUser(queued);
      return true;
    }

    const cutOff = turn.finishReason === 'length';
    if ((cutOff || turn.text.trim() === '') && this.nudges < MAX_NUDGES) {
      this.nudges += 1;
      this.notes.push(
        cutOff
          ? 'Your last message was cut off by the output limit. Continue from where it stopped, in smaller pieces.'
          : 'Your last message was empty. Continue the task, or give your final answer.',
      );
      return true;
    }

    if (await this.waitForWork()) return true;

    if (this.hooks.has('Stop')) {
      const verdict = await this.hooks.run('Stop', { stop_hook_active: this.stopHookActive }, this.signal);
      this.report(verdict);
      if (verdict.block !== undefined && !this.stopHookActive) {
        this.stopHookActive = true;
        await this.appendUser(`A Stop hook asks you to continue: ${verdict.block}`);
        return true;
      }
    }
    return false;
  }

  /** Whether a Stop hook already sent the model back to work in this run. */
  private stopHookActive = false;

  /* ------------------------------------------------------------------ */
  /* background work                                                     */
  /* ------------------------------------------------------------------ */

  private trackWork(work: Promise<string>): void {
    const tracked: Promise<void> = work
      .catch((err: unknown) => `failed: ${errorText(err)}`)
      .then((text) => {
        this.finishedWork.push(text);
        this.pendingWork.delete(tracked);
      });
    this.pendingWork.add(tracked);
  }

  /** Give the model whatever background work has finished. Returns whether there was any. */
  private async deliverFinishedWork(): Promise<boolean> {
    if (this.finishedWork.length === 0) return false;
    const done = this.finishedWork.splice(0);
    await this.appendUser(done.map((text) => `<background-result>\n${text}\n</background-result>`).join('\n'));
    return true;
  }

  /** Wait until background work, the user or an interrupt gives the model something to do. */
  private async waitForWork(): Promise<boolean> {
    while (this.pendingWork.size > 0 && this.finishedWork.length === 0 && !this.signal.aborted) {
      await Promise.race([...this.pendingWork, Bun.sleep(200)]);
      const message = this.opts.steering.pop();
      if (message !== null) {
        await this.appendUser(message);
        return true;
      }
    }
    return this.deliverFinishedWork();
  }

  /* ------------------------------------------------------------------ */
  /* prompt                                                              */
  /* ------------------------------------------------------------------ */

  private notice(text: string): void {
    this.opts.bus.emit('loop.notice', { sessionId: this.opts.session.id, text });
  }

  /** Tell the user about hooks that failed. */
  private report(result: HookResult): void {
    for (const problem of result.problems) this.notice(problem);
  }

  private note(result: HookResult): void {
    this.report(result);
    this.notes.push(...result.context);
  }

  private compaction(): Parameters<typeof maybeCompact>[0] {
    const { opts } = this;
    return { sessionId: opts.session.id, store: opts.store, chain: opts.chain, cfg: opts.cfg, bus: opts.bus, signal: this.signal, tools: this.lastTools };
  }

  private async buildPrompt(notes: string[]): Promise<BuiltContext> {
    const { opts } = this;
    const { context: window, maxOutput } = opts.chain[0]!.model;
    const context = await buildContext({
      session: opts.session,
      agent: opts.agent,
      store: opts.store,
      cfg: opts.cfg,
      instructions: opts.instructions,
      skills: opts.skills,
      cwd: opts.session.projectDir,
      tools: opts.tools,
      limitTokens: window > 0 ? Math.max(window - maxOutput, window / 2) : undefined,
    });
    context.tools = this.offeredTools(context.tools, context.messages);
    this.lastTools = context.tools;
    if (notes.length > 0) {
      context.messages.push({
        id: newId('msg_'),
        sessionId: opts.session.id,
        role: 'user',
        parts: [{ type: 'text', text: `<system-note>\n${notes.join('\n\n')}\n</system-note>` }],
        createdAt: Date.now(),
      });
    }
    return context;
  }

  /* ------------------------------------------------------------------ */
  /* model call                                                          */
  /* ------------------------------------------------------------------ */

  /** The tools to send: all that are allowed, or fewer when their definitions are very large. */
  private offeredTools(all: ToolSchema[], messages: Message[]): ToolSchema[] {
    const allowed = all.filter((t) => this.allowedNames.has(t.name));
    const deferrable = allowed.filter((t) => this.opts.tools.get(t.name)?.deferrable === true);
    this.hiddenTools = [];
    if (!this.allowedNames.has('find_tools') || JSON.stringify(deferrable).length <= DEFER_ABOVE_CHARS) {
      return allowed.filter((t) => t.name !== 'find_tools');
    }
    // Tools already used in this conversation stay, so that its history makes sense.
    for (const m of messages) for (const p of m.parts) if (p.type === 'tool_call') this.foundTools.add(p.name);
    this.hiddenTools = deferrable.filter((t) => !this.foundTools.has(t.name));
    const hidden = new Set(this.hiddenTools.map((t) => t.name));
    return allowed.filter((t) => !hidden.has(t.name));
  }

  private findTools(query: string): string {
    const found = searchTools(query, this.hiddenTools);
    for (const tool of found) this.foundTools.add(tool.name);
    if (found.length > 0) return `Now available:\n${found.map((t) => `${t.name}: ${t.description.split('\n')[0]}`).join('\n')}`;
    const servers = [...new Set(this.hiddenTools.map((t) => t.name.split('__')[1]))];
    return `Nothing matches "${query}". ${this.hiddenTools.length} tools from these servers can be searched: ${servers.join(', ')}`;
  }

  /** Call the model. A prompt the provider finds too long is compacted and sent once more. */
  private async callModel(): Promise<ModelTurn> {
    const notes = this.modeFor('write') === 'plan' ? [PLAN_NOTE, ...this.notes] : this.notes;
    this.notes = [];
    try {
      return await this.request(await this.buildPrompt(notes));
    } catch (err) {
      if (this.signal.aborted || !isContextOverflow(err)) throw err;
      if (!(await forceCompact(this.compaction()))) throw err;
      return this.request(await this.buildPrompt(notes));
    }
  }

  private async request(context: BuiltContext): Promise<ModelTurn> {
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
        turn.reasoningField ??= delta.field;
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
        const input = parseArguments(entry.json);
        if (input === undefined) turn.invalidCalls.add(id);
        const written = entry.name || (delta.name ?? '');
        const name = resolveToolName(written, (n) => this.allowedNames.has(n)) ?? written;
        const schema = this.opts.tools.get(name)?.schema;
        const call: ToolCallPart = {
          type: 'tool_call',
          id,
          name,
          input: input && schema ? repairInput(input, schema) : (input ?? {}),
        };
        turn.calls.push(call);
        bus.emit('message.part', { sessionId, messageId: turn.messageId, part: call });
        return;
      }
      case 'usage': {
        if (delta.usage) addUsage(turn.usage, delta.usage);
        return;
      }
      case 'done': {
        turn.finishReason = delta.finishReason;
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
    if (turn.reasoning) parts.push({ type: 'reasoning', text: turn.reasoning, ...(turn.reasoningField && { field: turn.reasoningField }) });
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
      const byTools = this.chargedByTools;
      this.chargedByTools = 0;
      opts.budget.afterTurn(costUsd + byTools);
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
   * the runnable ones. Consecutive concurrency-safe calls run in parallel; everything
   * else runs in sequence. Returns one result per call, in call order.
   */
  private async executeCalls(turn: ModelTurn): Promise<ToolResultPart[]> {
    const planned: PlannedCall[] = [];
    for (const call of turn.calls) {
      planned.push(await this.plan(call, turn.invalidCalls.has(call.id), turn.finishReason === 'length'));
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
      if (item.refusal === undefined && tool?.concurrencySafe === true) {
        batch.push(item);
        continue;
      }
      await flush();
      outputs.set(item.call.id, item.refusal !== undefined ? refusal(item.call.id, item.refusal) : await this.execute(item));
    }
    await flush();

    return turn.calls.map((c) => this.watchRepeats(c, outputs.get(c.id) ?? refusal(c.id, 'not executed')));
  }

  /** Count identical calls with identical results, and tell the model when it is going in circles. */
  private watchRepeats(call: ToolCallPart, result: ToolResultPart): ToolResultPart {
    if (POLLING_TOOLS.has(call.name)) return result;
    const key = Bun.hash(`${call.name}\0${safeJson(call.input)}\0${result.output.text}`).toString();
    this.repeat = { key, count: key === this.repeat.key ? this.repeat.count + 1 : 1 };
    if (this.repeat.count < REPEAT_WARNING) return result;
    const note = `\n\n[You have made this exact call ${this.repeat.count} times in a row with the same result. Do something different.]`;
    return { ...result, output: { ...result.output, text: result.output.text + note } };
  }

  /** Resolve the tool and its permission for one call. */
  private async plan(call: ToolCallPart, invalidArguments: boolean, cutOff: boolean): Promise<PlannedCall> {
    const { opts } = this;
    const tool = opts.tools.get(call.name);
    if (!tool) return { call, refusal: `unknown tool "${call.name}". Available: ${[...this.allowedNames].join(', ')}` };
    if (!this.allowedNames.has(call.name)) {
      return { call, refusal: `tool "${call.name}" is not enabled for this run` };
    }
    if (invalidArguments) {
      const why = cutOff
        ? 'were cut off by the output limit. Send less at once, for example by writing a file in several edits'
        : 'were not valid JSON';
      return { call, refusal: `arguments for "${call.name}" ${why}. Expected: ${describeArguments(tool.schema)}` };
    }

    if (this.hooks.has('PreToolUse')) {
      const verdict = await this.hooks.run('PreToolUse', { tool_name: tool.name, tool_input: call.input, tool_use_id: call.id }, this.signal);
      this.note(verdict);
      if (verdict.block !== undefined) return { call, tool, refusal: `blocked by a hook: ${verdict.block}` };
    }

    const looking =
      tool.name === 'shell' &&
      typeof call.input.command === 'string' &&
      (call.input.workdir === undefined || call.input.workdir === '.') &&
      opts.permissions.isLookingCommand(call.input.command, this.agentRules);

    let askTarget: string | undefined;
    for (const target of targetsOf(tool.name, call.input)) {
      const decision = opts.permissions.check(tool.name, target, {
        mode: this.modeFor(tool.name),
        toolName: tool.name,
        agentRules: this.agentRules,
      });
      if (looking && decision.matchedRule === undefined) continue;
      if (decision.effect === 'deny') {
        const req = this.permissionFor(tool.name, target, call);
        this.denials.push(req);
        return { call, tool, refusal: `permission denied for ${nameOf(req)}` };
      }
      if (decision.effect === 'ask') askTarget ??= target;
    }
    if (askTarget === undefined) return { call, tool };

    const req = this.permissionFor(tool.name, askTarget, call);
    if (this.mode === 'dont-ask') {
      this.denials.push(req);
      return { call, tool, refusal: `permission needed for ${nameOf(req)}, and this session does not ask` };
    }
    opts.bus.emit('permission.request', { sessionId: opts.session.id, req });
    const reply: PermissionReply = await opts.prompter.ask(req);
    opts.bus.emit('permission.reply', { sessionId: opts.session.id, requestId: req.id, reply });

    if (reply === 'reject') {
      this.denials.push(req);
      return { call, tool, refusal: `permission rejected: the user did not allow ${nameOf(req)}. Do not try to get around it; ask, or go on without it` };
    }
    if (reply === 'always') {
      await opts.permissions.recordAlways({ action: tool.name, pattern: req.pattern, effect: 'allow' });
    }
    return { call, tool };
  }

  /** The mode a tool is judged by. While the model is planning, that is plan mode. */
  private modeFor(tool: string): PermissionMode {
    if (!planStore.isPlanning(this.opts.session.id) || this.mode === 'plan') return this.mode;
    // Leaving the plan is the point where the user approves it.
    return tool === 'plan_exit' ? this.mode : 'plan';
  }

  private permissionFor(action: string, target: string, call: ToolCallPart): PermissionRequest {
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

    if (opts.snapshots !== false && tool.isReadOnly !== true && !SESSION_ONLY_TOOLS.has(tool.name)) {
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
      emitProgress: (text) => opts.bus.emit('tool.progress', { sessionId: opts.session.id, callId: call.id, text }),
      mode: this.modeFor(tool.name),
      prompter: opts.prompter,
      skills: opts.skills,
      tools: opts.tools,
      findTools: (query) => this.findTools(query),
      background: (work) => this.trackWork(work),
      charge: (usage, costUsd) => {
        addUsage(this.usage, usage);
        this.costUsd += costUsd;
        this.chargedByTools += costUsd;
      },
      budgetLeftUsd:
        opts.budget.budgetLimit === undefined ? undefined : Math.max(0, opts.budget.budgetLimit - opts.budget.spentUsd),
    };

    opts.bus.emit('tool.start', { sessionId: opts.session.id, callId: call.id, name: call.name, input: call.input });
    const started = Date.now();
    let output: ToolOutput;
    let isError = false;
    try {
      output = this.fit(await tool.execute(call.input, ctx));
      output = await this.followUp(tool.name, call, output);
    } catch (err) {
      isError = true;
      output = this.fit({ text: this.signal.aborted ? 'interrupted' : errorText(err) });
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

  /** Cap what a tool returns. The rest stays readable in a file. */
  private fit(output: ToolOutput): ToolOutput {
    if (output.truncated) return output;
    const { max_lines = 2_000, max_bytes = 50 * 1024 } = this.opts.cfg.config.tool_output ?? {};
    const cut = truncate(output.text, { max_lines, max_bytes }, toolOutputDir());
    return cut.truncated ? { ...output, ...cut } : output;
  }

  /** Format and check files a call changed, then run the user's hooks on the result. */
  private async followUp(tool: string, call: ToolCallPart, output: ToolOutput): Promise<ToolOutput> {
    const { opts } = this;
    const { format, lsp } = opts.cfg.config;
    const extra: string[] = [];

    if (format || lsp) {
      const cwd = opts.session.projectDir;
      for (const file of changedFiles(tool, call.input, cwd)) {
        if (format) {
          const done = await formatFile(file, format, this.signal);
          if (done.problem) extra.push(done.problem);
          if (done.by) {
            extra.push(`Formatted with ${done.by}; the file may differ slightly from what you wrote.`);
            // The formatter's change is not somebody else's: keep the file editable.
            const bytes = await Bun.file(file).bytes();
            await opts.store.markRead(opts.session.id, file, new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
          }
        }
        if (lsp) {
          const errors = await diagnose(file, cwd, lsp, this.signal);
          if (errors) extra.push(`Errors reported by the language server:\n${errors}`);
        }
      }
    }

    if (this.hooks.has('PostToolUse')) {
      const payload = { tool_name: tool, tool_input: call.input, tool_response: output.text, tool_use_id: call.id };
      const verdict = await this.hooks.run('PostToolUse', payload, this.signal);
      this.report(verdict);
      extra.push(...verdict.context);
      if (verdict.block !== undefined) extra.push(`A hook reports a problem: ${verdict.block}`);
    }
    return extra.length === 0 ? output : { ...output, text: [output.text, ...extra].join('\n\n') };
  }

  /** One snapshot per turn, taken before the first mutating tool runs. */
  private ensureSnapshot(): Promise<void> {
    // Parallel calls share one attempt; a failed one may be tried again.
    this.snapshot ??= this.takeSnapshot().catch((err: unknown) => {
      this.snapshot = undefined;
      throw err;
    });
    return this.snapshot;
  }

  private async takeSnapshot(): Promise<void> {
    const { opts } = this;
    const meta = await opts.snapshot.create(opts.session.id, this.lastUserMessageId);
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

/** Tools this run may use: what the agent has, narrowed by the caller's lists. */
function allowedTools(opts: LoopOptions): Set<string> {
  const { tools, agent } = opts;
  // Agent files written for other agents say `Read` and `Bash`.
  const names = (list: string[] | undefined): string[] | undefined =>
    list?.map((n) => resolveToolName(n, (known) => tools.get(known) !== undefined) ?? n);
  const ofAgent = new Set(tools.schemas(names(agent.tools), names(agent.disallowed_tools)).map((s) => s.name));
  // `--json-schema` asks for this one whatever the agent has.
  ofAgent.add('structured_output');
  return new Set(
    tools
      .schemas(names(opts.allowedTools), names(opts.disallowedTools))
      .map((s) => s.name)
      .filter((n) => ofAgent.has(n)),
  );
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
  if (name === 'patch') {
    const paths = patchPaths(input);
    if (paths.length > 0) return paths;
  }
  if (name === 'subagent' && typeof input.agent === 'string') return [input.agent];
  if (name === 'skill' && typeof input.name === 'string') return [input.name];
  for (const key of ['path', 'file_path', 'url', 'command']) {
    const value = input[key];
    if (typeof value === 'string') return [value];
  }
  // Searches without a path cover the opened folder.
  if (name === 'glob' || name === 'grep') return ['.'];
  return [JSON.stringify(input)];
}

function nameOf(req: PermissionRequest): string {
  return req.pattern === '*' ? req.action : req.pattern;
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

/** The provider refused the prompt because it does not fit the model's window. */
function isContextOverflow(err: unknown): boolean {
  return /context.{0,20}(length|window|limit|size)|maximum context|prompt is too long|too many (input )?tokens|input.{0,20}too long|exceeds?.{0,40}(context|token)|reduce the length|request_too_large/i.test(
    errorText(err),
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
