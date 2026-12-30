/**
 * tui-client — the in-process bridge between the terminal UI and the core.
 *
 * The UI never touches storage, providers or tools directly. It calls this
 * client, which owns the session store, the tool set, permissions, snapshots and
 * undo, and runs the agent loop. Everything the UI shows comes back over `bus`.
 *
 * Permission flow: the loop emits `permission.request`; the UI shows a dialog and
 * calls `replyPermission`, which settles the loop's pending prompt. Interrupting a
 * turn settles any prompt it is waiting on as a rejection.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  EffortLevel,
  ImagePart,
  Message,
  ModelInfo,
  Part,
  PermissionMode,
  SessionMeta,
  Usage,
} from '../core/types.ts';
import type { LoadedConfig } from '../config/loader.ts';
import { loadConfig } from '../config/loader.ts';
import type { McpServerConfig } from '../config/schema.ts';
import { McpManager } from '../mcp/manager.ts';
import type { McpStatus } from '../mcp/manager.ts';
import { TodoState } from '../tools/todo.ts';
import type { TodoBackend, TodoItem } from '../tools/todo.ts';
import { streamWithFallback } from '../providers/fallback.ts';
import { buildContext } from '../core/context.ts';
import { generateTitle } from '../core/title.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { EventBus } from '../core/event-bus.ts';
import { SteeringQueue } from '../core/steering.ts';
import { TurnBudget } from '../core/budget.ts';
import { AgentRegistry } from '../core/agents.ts';
import type { ResolvedAgent } from '../core/agents.ts';
import { loadInstructions } from '../core/instructions.ts';
import { loadSkills } from '../core/skills.ts';
import type { Skill } from '../core/skills.ts';
import { runLoop } from '../core/loop.ts';
import { SnapshotStore } from '../core/snapshot.ts';
import { UndoStack } from '../core/undo.ts';
import type {
  QuestionAnswer as ToolQuestionAnswer,
  QuestionRequest as ToolQuestionRequest,
} from '../tools/interface.ts';
import type { UndoCheckpoint, UndoSessionSource } from '../core/undo.ts';
import { approxTokens, clearOldOutputs, liveMessages } from '../core/transcript.ts';
import { planStore } from '../tools/plan.ts';
import { toolOutputDir } from '../tools/output-dir.ts';
import { compactNow } from '../core/compaction.ts';
import { PermissionEngine } from '../permissions/engine.ts';
import type { PermissionReply, PermissionRequest } from '../permissions/engine.ts';
import type { Prompter } from '../permissions/prompt.ts';
import { createBuiltinTools } from '../tools/subagent.ts';
import type { ToolRegistry } from '../tools/interface.ts';
import { registry } from '../providers/interface.ts';
import type { ProviderRegistry, ResolvedModel } from '../providers/interface.ts';
import { configureProviders } from '../providers/setup.ts';
import { defaultModelSpec, loadSignIn } from '../providers/argo.ts';
import { isAutoModel, routeModel } from '../core/router.ts';
import { getKeychain } from '../core/keychain.ts';
import { Db } from '../storage/db.ts';
import { SessionStore } from '../storage/sessions.ts';
import { exportSession } from '../storage/session-ops.ts';
import { ensureDirs, resolvePaths } from '../lib/paths.ts';
import { gitBranch } from '../lib/git.ts';
import { newId } from '../lib/id.ts';
import { walkSorted } from '../lib/walk.ts';
import { fuzzyFilter } from './input/mentions.ts';

export interface QuestionRequest {
  header: string;
  text: string;
  options?: string[];
  multi?: boolean;
}

export interface QuestionAnswer {
  selected: string[];
  freeText?: string;
}

export interface TuiState {
  model: string;
  agent: string;
  mode: PermissionMode;
  sessionCost: number;
  contextUsedPct: number;
  tokens: Usage;
  gitBranch: string;
  /** Signed-in Argo plan name, when known. */
  plan?: string;
}

export interface TuiClient {
  createSession(opts: { agent?: string; model?: string; parentId?: string }): Promise<SessionMeta>;
  resumeSession(id: string): Promise<{ meta: SessionMeta; messages: Message[] }>;
  listSessions(): Promise<SessionMeta[]>;
  archiveSession(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  forkSession(id: string): Promise<SessionMeta>;
  exportSession(id: string, fmt: 'markdown' | 'json'): Promise<string>;
  prompt(sessionId: string, text: string, images?: ImagePart[]): Promise<void>;
  interrupt(sessionId: string): void;
  steer(sessionId: string, text: string): void;
  queueMessage(sessionId: string, text: string): void;
  queued(sessionId: string): string[];
  undo(): Promise<string[] | null>;
  redo(): Promise<string[] | null>;
  rewind(messageId: string, mode: 'both' | 'conversation' | 'code'): Promise<void>;
  compact(focus?: string): Promise<void>;
  setModel(spec: string, opts?: { persist?: boolean }): void;
  setAgent(name: string): void;
  setMode(m: PermissionMode): void;
  setEffort(e: EffortLevel): void;
  state(): TuiState;
  replyPermission(requestId: string, reply: PermissionReply): void;
  answerQuestion(callId: string, answer: QuestionAnswer): void;
  readFile(p: string): Promise<string>;
  listFiles(q: string, limit?: number): Promise<string[]>;
  /** Answer a side question; neither it nor the answer is stored. */
  btw(question: string): Promise<string>;
  tasks(): Promise<TodoItem[]>;
  agentList(): ResolvedAgent[];
  skillList(): Promise<Skill[]>;
  mcpStatus(): McpStatus[];
  dispose(): void;
  /** Why the last turn ended (see `LoopResult.stopReason`). */
  lastStopReason?: string;
  /** The active session's messages as the conversation currently reads them. */
  activeMessages(): Promise<Message[]>;
  bus: EventBus;
  config: LoadedConfig;
  registry: ProviderRegistry;
}

export interface LocalClientOptions {
  cwd: string;
  sessionId?: string;
  continueLast?: boolean;
  /** Environment for paths, config and keychain. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** MCP servers for this client only, besides the configured ones. */
  mcpServers?: Record<string, McpServerConfig>;
}

const BTW_MAX_TOKENS = 4_000;
const BTW_TIMEOUT_MS = 120_000;
const DEFAULT_CONTEXT_TOKENS = 128_000;

/**
 * One undo or rewind, kept so /redo can reverse it. `removed` are the messages
 * the rollback hid; `codeSnapshot` is the working tree as it was before the
 * rollback (absent when the rollback left files alone); `cursor` is where the
 * undo stack stood before it.
 */
interface Rollback {
  cursor: number;
  codeSnapshot?: string;
  removed: string[];
}

/** Prompts waiting for a reply from the UI, keyed by request id. */
type Resolver = (reply: PermissionReply) => void;

class LocalClient implements TuiClient {
  readonly bus = new EventBus();
  readonly registry = registry;

  private active: string | undefined;
  /** MCP servers whose failure the user has been told about. */
  private readonly reportedServers = new Set<string>();
  private readonly runs = new Map<string, SteeringQueue>();
  private readonly queues = new Map<string, string[]>();
  private readonly undoStacks = new Map<string, UndoStack>();
  private readonly rollbacks = new Map<string, Rollback[]>();
  /** Messages hidden by the rewind in progress; filled by the stack's session source. */
  private rewindRemoved: string[] = [];
  private readonly pendingReplies = new Map<string, Resolver>();
  /** Questions waiting for the UI, keyed by call id. */
  private readonly pendingQuestions = new Map<string, (answer: QuestionAnswer) => void>();
  /** Replies that arrived before the loop started waiting for them. */
  private readonly earlyReplies = new Map<string, PermissionReply>();
  private readonly totals = new Map<string, { cost: number; tokens: Usage; contextTokens: number }>();
  private readonly tools: ToolRegistry;
  private readonly permissions: PermissionEngine;
  private readonly snapshot: SnapshotStore;
  private readonly agents: AgentRegistry;
  private current: { model: string; agent: string; mode: PermissionMode; effort?: EffortLevel };

  lastStopReason: string | undefined;

  /** Signed-in Argo plan name, set at startup when known. */
  plan: string | undefined;

  constructor(
    readonly config: LoadedConfig,
    private readonly store: SessionStore,
    private readonly cwd: string,
    dataDir: string,
    private readonly configDir?: string,
    private readonly mcp: McpManager = new McpManager(undefined, cwd),
  ) {
    this.tools = createBuiltinTools();
    this.permissions = new PermissionEngine(config as ConstructorParameters<typeof PermissionEngine>[0], cwd);
    this.permissions.readDirs = [toolOutputDir()];
    if (configDir !== undefined) this.permissions.trustDir = configDir;
    this.snapshot = new SnapshotStore(dataDir, cwd);
    this.agents = new AgentRegistry(config, cwd);
    this.current = {
      model: config.config.model ?? '',
      agent: config.config.default_agent ?? 'build',
      mode: config.config.mode ?? config.config.permissions?.mode ?? 'ask',
    };
  }

  /* ---------------------------------------------------------------- */
  /* sessions                                                          */
  /* ---------------------------------------------------------------- */

  async createSession(opts: { agent?: string; model?: string; parentId?: string }): Promise<SessionMeta> {
    const meta = await this.store.create({
      id: newId('ses_'),
      projectDir: this.cwd,
      title: '',
      parentId: opts.parentId,
      agent: opts.agent ?? this.current.agent,
      model: opts.model ?? this.current.model,
      archived: false,
    });
    if (opts.parentId === undefined) this.active = meta.id;
    return meta;
  }

  async resumeSession(id: string): Promise<{ meta: SessionMeta; messages: Message[] }> {
    const meta = await this.requireSession(id);
    // Hidden messages can only come back through this process's redo history.
    if ((this.rollbacks.get(id)?.length ?? 0) === 0) await this.store.purgeRemoved(id);
    const messages = await this.store.getMessages(id);
    this.active = id;
    this.current.agent = meta.agent;
    this.current.model = meta.model;
    this.totals.set(id, await this.tally(messages));
    return { meta, messages };
  }

  listSessions(): Promise<SessionMeta[]> {
    return this.store.list(this.cwd);
  }

  async archiveSession(id: string): Promise<void> {
    await this.store.archive(id);
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.store.rename(id, title);
  }

  async deleteSession(id: string): Promise<void> {
    await this.store.delete(id);
    if (this.active === id) this.active = undefined;
  }

  async forkSession(id: string): Promise<SessionMeta> {
    const meta = await this.store.fork(id);
    this.active = meta.id;
    return meta;
  }

  exportSession(id: string, fmt: 'markdown' | 'json'): Promise<string> {
    return exportSession(this.store, id, fmt);
  }

  /* ---------------------------------------------------------------- */
  /* turns                                                             */
  /* ---------------------------------------------------------------- */

  async prompt(sessionId: string, text: string, images: ImagePart[] = []): Promise<void> {
    if (this.runs.has(sessionId)) {
      throw new ArgoError(Codes.ToolFailed, 'a turn is already running in this session');
    }
    // Claim the session before the first await so a second prompt cannot slip in.
    const steering = new SteeringQueue();
    this.runs.set(sessionId, steering);
    try {
      await this.runTurn(sessionId, steering, text, images);
    } finally {
      this.runs.delete(sessionId);
    }
  }

  private async runTurn(sessionId: string, steering: SteeringQueue, text: string, images: ImagePart[]): Promise<void> {
    const session = await this.requireSession(sessionId);
    // A new prompt ends the redo history, exactly as it does for the undo stack.
    this.rollbacks.delete(sessionId);
    await this.store.purgeRemoved(sessionId);

    const parts: Part[] = [];
    if (text.length > 0) parts.push({ type: 'text', text });
    for (const image of images) parts.push({ ...image });
    const userMessage: Message = {
      id: newId('msg_'),
      sessionId,
      role: 'user',
      parts,
      createdAt: Date.now(),
      agent: this.current.agent,
    };
    await this.store.appendMessage(userMessage);

    const onSnapshot = this.bus.on('snapshot.created', (p) => {
      if (p.sessionId !== sessionId) return;
      this.recordCheckpoint(sessionId, userMessage.id, p.snapshotId);
    });
    try {
      const picked = this.current.model || session.model;
      const routed = isAutoModel(picked) ? routeModel(text, { plan: this.plan }) : null;
      const model = routed ? routed.model : picked;
      const chain: ResolvedModel[] = registry.fallbackChain(model, routed ? routed.fallbacks.slice(0, 2) : []);
      await this.connectTools(sessionId);
      const instructions = await loadInstructions({ cwd: this.cwd, config: this.config });
      const agent = this.agents.resolve(this.current.agent);
      const result = await runLoop({
        session,
        agent,
        chain,
        store: this.store,
        tools: this.tools,
        permissions: this.permissions,
        prompter: this.promptFor(steering.signal),
        snapshot: this.snapshot,
        cfg: this.config,
        bus: this.bus,
        steering,
        budget: new TurnBudget({}),
        askUser: this.askUserFor(sessionId, steering.signal),
        effort: this.current.effort,
        instructions: instructions.text ? [instructions.text] : [],
        skills: await loadSkills(this.cwd).catch(() => []),
        mode: () => this.current.mode,
      });
      this.lastStopReason = result.stopReason;
      await this.addTotals(sessionId, result.usage, result.costUsd ?? 0);
      if (session.title === '') void this.nameSession(sessionId);
    } finally {
      onSnapshot();
    }
  }

  /** Wait for MCP servers that are still starting, and add their tools. */
  private async connectTools(sessionId: string): Promise<void> {
    const notice = setTimeout(() => {
      const waiting = this.mcp.status().filter((s) => s.state === 'connecting').map((s) => s.name);
      if (waiting.length > 0) this.bus.emit('loop.notice', { sessionId, text: `connecting to MCP: ${waiting.join(', ')}` });
    }, 1_000);
    await this.mcp.ready();
    clearTimeout(notice);
    this.mcp.addTo(this.tools);
    for (const s of this.mcp.status()) {
      if (s.state !== 'failed' || this.reportedServers.has(s.name)) continue;
      this.reportedServers.add(s.name);
      this.bus.emit('loop.notice', { sessionId, text: `MCP server ${s.name} is not available: ${s.error ?? 'unknown error'}` });
    }
  }

  /** Title a session after its first turn: with `small_model` when one is set, else from the request. */
  private async nameSession(sessionId: string): Promise<void> {
    try {
      const small = this.config.config.small_model;
      await generateTitle(sessionId, small ? registry.fallbackChain(small, []) : [], this.store);
    } catch {
      // The session works without a title.
    }
  }

  interrupt(sessionId: string): void {
    this.runs.get(sessionId)?.interrupt();
  }

  steer(sessionId: string, text: string): void {
    this.runs.get(sessionId)?.inject(text);
  }

  /** Recorded for display only: the UI delivers queued messages itself, one turn at a time. */
  queueMessage(sessionId: string, text: string): void {
    const list = this.queues.get(sessionId) ?? [];
    list.push(text);
    this.queues.set(sessionId, list);
  }

  queued(sessionId: string): string[] {
    return [...(this.queues.get(sessionId) ?? [])];
  }

  /* ---------------------------------------------------------------- */
  /* undo, rewind, compaction                                          */
  /* ---------------------------------------------------------------- */

  /** Step back one checkpoint: code and conversation roll back to before that user message. */
  async undo(): Promise<string[] | null> {
    const sessionId = this.requireActive();
    const stack = this.undoStack();
    const cursor = stack.position;
    const checkpoint = stack.undo();
    if (!checkpoint) return null;
    return this.rollBack(sessionId, cursor, checkpoint);
  }

  /** Re-apply the most recent undo or rewind: its code and its messages come back. */
  async redo(): Promise<string[] | null> {
    const sessionId = this.requireActive();
    const rollback = this.rollbacks.get(sessionId)?.pop();
    if (!rollback) return null;
    const stack = this.undoStack();
    stack.seek(rollback.cursor);
    const files =
      rollback.codeSnapshot === undefined
        ? []
        : await this.snapshot.restore(rollback.codeSnapshot, { code: true });
    await this.store.restoreMessages(sessionId, rollback.removed);
    await this.refreshTotals(sessionId);
    return files;
  }

  async rewind(messageId: string, mode: 'both' | 'conversation' | 'code'): Promise<void> {
    if (mode !== 'both' && mode !== 'conversation' && mode !== 'code') {
      throw new ArgoError(Codes.ConfigInvalid, `rewind mode "${String(mode)}" is not supported yet`);
    }
    const sessionId = this.requireActive();
    const stack = this.undoStack();
    const checkpoint = stack.history().find((c) => c.messageId === messageId);
    if (!checkpoint) throw new ArgoError(Codes.ConfigInvalid, `no checkpoint for message ${messageId}`);
    const cursor = stack.position;
    // Capture the working tree first so /redo can return to it.
    const before = mode === 'conversation' ? undefined : await this.snapshot.create(sessionId, messageId);
    this.rewindRemoved = [];
    await stack.rewind(messageId, mode);
    const removed = this.rewindRemoved;
    this.rewindRemoved = [];
    this.pushRollback(sessionId, { cursor, codeSnapshot: before?.id, removed });
    await this.refreshTotals(sessionId);
  }

  /**
   * Undo's rollback: restore the checkpoint's code, hide its conversation, and
   * record both so /redo can reverse them. Rewind goes through UndoStack instead.
   */
  private async rollBack(sessionId: string, cursor: number, checkpoint: UndoCheckpoint): Promise<string[]> {
    const before = await this.snapshot.create(sessionId, checkpoint.messageId);
    const files = await this.snapshot.restore(checkpoint.snapshotId, { code: true });
    const removed = await this.store.removeFrom(sessionId, checkpoint.messageId);
    this.pushRollback(sessionId, { cursor, codeSnapshot: before.id, removed });
    await this.refreshTotals(sessionId);
    return files;
  }

  private pushRollback(sessionId: string, rollback: Rollback): void {
    const list = this.rollbacks.get(sessionId) ?? [];
    list.push(rollback);
    this.rollbacks.set(sessionId, list);
  }

  /** Recount the session's totals after its conversation changed. */
  private async refreshTotals(sessionId: string): Promise<void> {
    this.totals.set(sessionId, await this.tally(await this.store.getMessages(sessionId)));
  }

  async compact(focus?: string): Promise<void> {
    const sessionId = this.requireActive();
    await compactNow({
      sessionId,
      store: this.store,
      chain: registry.fallbackChain(isAutoModel(this.current.model) ? routeModel('compact').model : this.current.model, []),
      cfg: this.config,
      bus: this.bus,
      focus,
      tools: this.tools.schemas(),
    });
  }

  /** Answer a question about the conversation without adding anything to it. */
  async btw(question: string): Promise<string> {
    const sessionId = this.requireActive();
    const session = await this.requireSession(sessionId);
    const model = isAutoModel(this.current.model) ? routeModel(question, { plan: this.plan }).model : this.current.model;
    const chain = registry.fallbackChain(model || session.model, []);
    const agent = this.agents.resolve(this.current.agent);
    const context = await buildContext({
      session, agent, store: this.store, cfg: this.config, instructions: [], skills: [], cwd: this.cwd, tools: this.tools,
    });
    const text = `${question}\n\n(A side question. Answer it in text from what you already know; do not call tools.)`;
    const messages: Message[] = [
      ...context.messages,
      { id: newId('msg_'), sessionId, role: 'user', parts: [{ type: 'text', text }], createdAt: Date.now() },
    ];
    let answer = '';
    const request = {
      model: chain[0]!.model.id, sessionId, system: context.system, messages, tools: context.tools,
      maxTokens: Math.min(BTW_MAX_TOKENS, chain[0]!.model.maxOutput || BTW_MAX_TOKENS), signal: AbortSignal.timeout(BTW_TIMEOUT_MS), cacheHints: true,
    };
    for await (const delta of streamWithFallback(chain, request, () => undefined)) {
      if (delta.type === 'text') answer += delta.text ?? '';
    }
    return answer.trim() || 'No answer.';
  }

  tasks(): Promise<TodoItem[]> {
    return this.active ? new TodoState(this.store as unknown as TodoBackend).get(this.active) : Promise.resolve([]);
  }

  agentList(): ResolvedAgent[] {
    return this.agents.list().filter((a) => a.hidden !== true);
  }

  skillList(): Promise<Skill[]> {
    return loadSkills(this.cwd).catch(() => []);
  }

  mcpStatus(): McpStatus[] {
    return this.mcp.status();
  }

  /** Disconnect from MCP servers. */
  dispose(): void {
    this.mcp.close();
  }

  /* ---------------------------------------------------------------- */
  /* settings and state                                                */
  /* ---------------------------------------------------------------- */

  setModel(spec: string, opts?: { persist?: boolean }): void {
    if (!isAutoModel(spec)) registry.resolve(spec);
    this.current.model = spec;
    if (opts?.persist === false) return;
    // Persist so the choice survives restart: session meta + user config.
    // Best-effort and async; a failed write never blocks the switch.
    this.config.config.model = spec;
    if (this.active) void this.store.setModel(this.active, spec).catch(() => {});
    if (this.configDir) void persistUserModel(this.configDir, spec).catch(() => {});
  }

  setAgent(name: string): void {
    this.current.agent = name;
  }

  setMode(m: PermissionMode): void {
    // The user's choice also ends planning the model started itself.
    if (this.active) planStore.clear(this.active);
    this.current.mode = m;
  }

  setEffort(e: EffortLevel): void {
    this.current.effort = e;
  }

  state(): TuiState {
    const totals = this.active ? this.totals.get(this.active) : undefined;
    const model = this.lookupModel(this.current.model);
    const contextWindow = model?.context && model.context > 0 ? model.context : DEFAULT_CONTEXT_TOKENS;
    return {
      model: this.current.model,
      agent: this.current.agent,
      mode: this.current.mode,
      sessionCost: totals?.cost ?? 0,
      contextUsedPct: Math.min(100, Math.ceil(((totals?.contextTokens ?? 0) / contextWindow) * 100)),
      tokens: totals?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      gitBranch: gitBranch(this.cwd),
      ...(this.plan !== undefined ? { plan: this.plan } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* permissions, questions, files                                     */
  /* ---------------------------------------------------------------- */

  replyPermission(requestId: string, reply: PermissionReply): void {
    const resolve = this.pendingReplies.get(requestId);
    if (resolve) {
      this.pendingReplies.delete(requestId);
      resolve(reply);
    } else {
      this.earlyReplies.set(requestId, reply);
    }
  }

  /** Settle a question the UI asked (see `askUser`). Unknown or stale call ids are ignored. */
  answerQuestion(callId: string, answer: QuestionAnswer): void {
    const settle = this.pendingQuestions.get(callId);
    if (!settle) return;
    this.pendingQuestions.delete(callId);
    settle(answer);
  }

  /**
   * The loop's `askUser` for one turn: each question opens a dialog on the UI
   * and waits for the answer. Interrupting the turn abandons the question.
   */
  private askUserFor(sessionId: string, signal: AbortSignal): (q: ToolQuestionRequest) => Promise<ToolQuestionAnswer> {
    return async (request) => {
      const answers: Array<{ header: string; values: string[] }> = [];
      for (const question of request.questions) {
        const answer = await this.askOne(sessionId, signal, {
          header: question.header,
          text: question.text,
          options: question.options.map((o) => o.label),
          multi: question.multi,
        });
        const values = [...answer.selected];
        if (answer.freeText !== undefined && answer.freeText.length > 0) values.push(answer.freeText);
        answers.push({ header: question.header, values });
      }
      return { answers };
    };
  }

  private askOne(
    sessionId: string,
    signal: AbortSignal,
    req: QuestionRequest,
  ): Promise<QuestionAnswer> {
    const callId = newId('q_');
    return new Promise<QuestionAnswer>((resolveAnswer, rejectAnswer) => {
      const abortError = (): ArgoError => new ArgoError(Codes.Abort, 'question aborted');
      if (signal.aborted) return rejectAnswer(abortError());
      const onAbort = (): void => {
        this.pendingQuestions.delete(callId);
        this.bus.emit('question.cancel', { sessionId, callId });
        rejectAnswer(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingQuestions.set(callId, (answer) => {
        signal.removeEventListener('abort', onAbort);
        resolveAnswer(answer);
      });
      // Emit after the caller has attached to the promise, so a listener that
      // interrupts at once cannot leave a rejection unhandled. Skip if already cancelled.
      queueMicrotask(() => {
        if (this.pendingQuestions.has(callId)) this.bus.emit('question.request', { sessionId, callId, req });
      });
    });
  }

  async activeMessages(): Promise<Message[]> {
    return this.active ? this.store.getMessages(this.active) : [];
  }

  async readFile(p: string): Promise<string> {
    return readFile(resolve(this.cwd, p), 'utf8');
  }

  async listFiles(q: string, limit = 50): Promise<string[]> {
    const entries = await walkSorted({ root: this.cwd, limit: 5000 });
    const names = entries.map((e) => e.relPath);
    return fuzzyFilter(q, names, limit);
  }

  /* ---------------------------------------------------------------- */
  /* internals                                                         */
  /* ---------------------------------------------------------------- */

  /** A prompter that waits for `replyPermission`, and rejects when the turn is interrupted. */
  private promptFor(signal: AbortSignal): Prompter {
    return {
      ask: (req: PermissionRequest) =>
        new Promise<PermissionReply>((resolveReply) => {
          const early = this.earlyReplies.get(req.id);
          if (early !== undefined) {
            this.earlyReplies.delete(req.id);
            return resolveReply(early);
          }
          const settle: Resolver = (reply) => {
            signal.removeEventListener('abort', onAbort);
            resolveReply(reply);
          };
          const onAbort = (): void => {
            this.pendingReplies.delete(req.id);
            settle('reject');
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
          this.pendingReplies.set(req.id, settle);
        }),
    };
  }

  /** Undo checkpoints for a session, created on first use. */
  private stackFor(sessionId: string): UndoStack {
    let stack = this.undoStacks.get(sessionId);
    if (!stack) {
      stack = new UndoStack({ sessionId, snapshots: this.snapshot, sessions: this.rewindSource() });
      this.undoStacks.set(sessionId, stack);
    }
    return stack;
  }

  /** The conversation side of a rewind: hides messages, and records which ones for redo. */
  private rewindSource(): UndoSessionSource {
    return {
      getMessages: (id) => this.store.getMessages(id),
      truncateFrom: async (id, messageId) => {
        this.rewindRemoved.push(...(await this.store.removeFrom(id, messageId)));
      },
    };
  }

  private undoStack(): UndoStack {
    return this.stackFor(this.requireActive());
  }

  private recordCheckpoint(sessionId: string, userMessageId: string, snapshotId: string): void {
    this.stackFor(sessionId).push(userMessageId, snapshotId);
  }

  /** Fold a finished turn into the session's running totals. */
  private async addTotals(sessionId: string, usage: Usage | undefined, cost: number): Promise<void> {
    const prior = this.totals.get(sessionId) ?? { cost: 0, tokens: emptyUsage(), contextTokens: 0 };
    const tokens = { ...prior.tokens };
    if (usage) {
      tokens.input += usage.input;
      tokens.output += usage.output;
      tokens.cacheRead += usage.cacheRead;
      tokens.cacheWrite += usage.cacheWrite;
      tokens.reasoning += usage.reasoning;
    }
    const contextTokens = (await this.tally(await this.store.getMessages(sessionId))).contextTokens;
    this.totals.set(sessionId, { cost: prior.cost + cost, tokens, contextTokens });
  }

  private async tally(messages: Message[]): Promise<{ cost: number; tokens: Usage; contextTokens: number }> {
    const tokens = emptyUsage();
    let cost = 0;
    for (const m of messages) {
      if (m.costUsd !== undefined) cost += m.costUsd;
      if (m.usage) {
        tokens.input += m.usage.input;
        tokens.output += m.usage.output;
        tokens.cacheRead += m.usage.cacheRead;
        tokens.cacheWrite += m.usage.cacheWrite;
        tokens.reasoning += m.usage.reasoning;
      }
    }
    // What the next request will carry, not everything ever said.
    return { cost, tokens, contextTokens: approxTokens(clearOldOutputs(liveMessages(messages))) };
  }

  private lookupModel(spec: string): ModelInfo | undefined {
    if (spec === '') return undefined;
    try {
      return registry.resolve(spec).model;
    } catch {
      return undefined;
    }
  }

  private requireActive(): string {
    if (!this.active) throw new ArgoError(Codes.ConfigInvalid, 'no active session');
    return this.active;
  }

  private async requireSession(id: string): Promise<SessionMeta> {
    const meta = await this.store.get(id);
    if (!meta) throw new ArgoError(Codes.ConfigInvalid, `session not found: ${id}`);
    return meta;
  }
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

/**
 * Write `model` into the user settings.json, preserving other keys.
 * A malformed existing file is left untouched (the switch still applies
 * for this session) rather than being overwritten.
 */
export async function persistUserModel(configDir: string, spec: string): Promise<void> {
  const file = join(configDir, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    settings = parsed as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  settings.model = spec;
  await mkdir(configDir, { recursive: true });
  await writeFile(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

/** Build the in-process client: loads config and providers, opens storage, and picks the session. */
export async function createLocalClient(opts: LocalClientOptions): Promise<TuiClient> {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd);
  const loaded = await loadConfig({ cwd, env, enforceTrust: true });
  configureProviders(loaded, env);

  const paths = resolvePaths(env);
  await ensureDirs(paths);
  const db = new Db(paths.db);
  db.migrate();
  const store = new SessionStore(db);

  const mcp = new McpManager({ ...loaded.config.mcp?.servers, ...opts.mcpServers }, cwd, env).start();
  const client = new LocalClient(loaded, store, cwd, paths.data, paths.config, mcp);
  const signIn = await loadSignIn(getKeychain(env)).catch(() => null);
  if (signIn?.plan) client.plan = signIn.plan;
  const fallbackModel = await defaultModelSpec(loaded, getKeychain(env), env);
  if (fallbackModel !== undefined) client.setModel(fallbackModel, { persist: false });
  if (opts.sessionId !== undefined) {
    await client.resumeSession(opts.sessionId);
  } else if (opts.continueLast === true) {
    const [latest] = await client.listSessions();
    if (latest) await client.resumeSession(latest.id);
  }
  return client;
}
