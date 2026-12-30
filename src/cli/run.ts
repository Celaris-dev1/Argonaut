/**
 * headless-run — the non-interactive entry point.
 *
 * Responsibilities (contract §8):
 *  - read the prompt from argv or piped stdin (hard cap 10 MiB)
 *  - load layered config, apply CLI overrides (model/agent/mode/tools/add-dir)
 *  - assemble system prompt variants, instructions, skills, commands (skipped by --bare)
 *  - wire db → session store → registries → permissions → snapshot → loop → output writer
 *  - map every failure onto a stable exit code (0/1/2/3/143)
 *
 * Everything is resolved through an injectable dependency bag so the module can be
 * exercised in isolation while sibling modules are still being written.
 */

import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import type { CliArgs } from './args';
import { getKeychain } from '../core/keychain';
import { defaultModelSpec } from '../providers/argo';
import { loginTip } from './login-tip';
import { isAutoModel, routeModel, formatRouterDecision } from '../core/router';
import { ArgoError, Codes } from '../core/errors';
import { toolOutputDir } from '../tools/output-dir';
import type {
  EffortLevel,
  Message,
  ModelInfo,
  PermissionMode,
  SessionMeta,
  Usage,
} from '../core/types';

/* ------------------------------------------------------------------ */
/* exit codes                                                          */
/* ------------------------------------------------------------------ */

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;
const EXIT_LIMIT = 3;
const EXIT_ABORT = 143;

/** stdin payload ceiling for `-p` piping. */
const STDIN_MAX_BYTES = 10 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* dependency seam                                                     */
/* ------------------------------------------------------------------ */

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface HeadlessDeps {
  cwd(): string;
  env: NodeJS.ProcessEnv;
  stdout(chunk: string): void;
  stderr(chunk: string): void;
  stdinIsPiped(): boolean;
  readStdin(maxBytes: number): Promise<string>;

  loadConfig(opts: { cwd: string; cliSettings?: string | object; env?: NodeJS.ProcessEnv; enforceTrust?: boolean }): Promise<any>;
  /** Connect the configured MCP servers and wait for them. */
  connectMcp?(servers: Record<string, any>, cwd: string, env: NodeJS.ProcessEnv): Promise<{ addTo(tools: any): void; status(): any[]; close(): void }>;
  resolvePaths(env?: NodeJS.ProcessEnv): any;
  ensureDirs(paths: any): Promise<void>;

  openDb(path: string): any;
  configureProviders(cfg: any, env: NodeJS.ProcessEnv): void;
  createSessionStore(db: any): any;
  createSnapshotStore(dataDir: string, workdir: string): any;
  createPermissionEngine(cfg: any, cwd: string): any;
  createPrompter(mode: PermissionMode): any;
  createToolRegistry(): any;
  createAgentRegistry(cfg: any, cwd: string): any;
  createSteering(): any;
  createBudget(limits: { maxTurns?: number; maxBudgetUsd?: number }): any;
  createOutputWriter(format: 'text' | 'json' | 'stream-json', includePartial: boolean): any;

  loadInstructions(cwd: string, cfg: any): Promise<string[]>;
  loadSkills(cwd: string): Promise<any[]>;
  loadCommands(cwd: string): Promise<any[]>;

  applyJsonSchema?(schema: Record<string, unknown>, tools: any): any;
  runLoop(opts: any): Promise<any>;
  resolveChain(model: string, fallback?: string): Promise<any[]>;

  bus: any;
  newId(prefix: string): string;
  resolveSession(store: any, arg?: string): Promise<SessionMeta | null>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export type HeadlessDepsOverride = Partial<HeadlessDeps>;

/* ------------------------------------------------------------------ */
/* default wiring (lazy, so missing siblings never break the import)   */
/* ------------------------------------------------------------------ */

async function defaultDeps(): Promise<HeadlessDeps> {
  // Sibling modules may still be in flight; import them softly so a partially
  // built tree never breaks this module's import graph.
  const settled = await Promise.allSettled([
    import('../config/loader'),
    import('../lib/paths'),
    import('../storage/db'),
    import('../storage/sessions'),
    import('../core/snapshot'),
    import('../permissions/engine'),
    import('../permissions/prompt'),
    import('../tools/interface'),
    import('../core/agents'),
    import('../core/steering'),
    import('../core/budget'),
    import('./output'),
    import('../core/event-bus'),
    import('../lib/id'),
    import('../storage/session-ops'),
    import('../core/instructions'),
    import('../core/skills'),
    import('../core/commands'),
    import('./structured'),
    import('../core/loop'),
    import('../providers/interface'),
    import('../tools/subagent'),
    import('../providers/setup'),
  ]);

  const mod = <T>(i: number): T | undefined => {
    const entry = settled[i];
    return entry?.status === 'fulfilled' ? (entry as PromiseFulfilledResult<T>).value : undefined;
  };

  const need = <T>(i: number, name: string): T => {
    const m = mod<T>(i);
    if (m === undefined) {
      const reason = (settled[i] as PromiseRejectedResult | undefined)?.reason;
      throw new ArgoError(Codes.ConfigInvalid, `module "${name}" unavailable: ${String(reason)}`);
    }
    return m;
  };

  return {
    cwd: () => process.cwd(),
    env: process.env,
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    stdinIsPiped: () => !process.stdin.isTTY,
    readStdin: (maxBytes) => readStdinCapped(process.stdin, maxBytes),

    loadConfig: (opts) => need<any>(0, 'config-loader').loadConfig(opts),
    connectMcp: async (servers, cwd, env) => {
      const { McpManager } = await import('../mcp/manager');
      const mcp = new McpManager(servers, cwd, env).start();
      await mcp.ready();
      return mcp;
    },
    resolvePaths: (env) => need<any>(1, 'paths').resolvePaths(env),
    ensureDirs: (p) => need<any>(1, 'paths').ensureDirs(p),

    openDb: (path: string) => {
      const db = new (need<any>(2, 'sqlite-db').Db)(path);
      db.migrate();
      return db;
    },
    configureProviders: (cfg, env) => need<any>(22, 'provider-setup').configureProviders(cfg, env),
    createSessionStore: (db: any) => new (need<any>(3, 'session-store').SessionStore)(db),
    createSnapshotStore: (dataDir: string, workdir: string) =>
      new (need<any>(4, 'snapshot-store').SnapshotStore)(dataDir, workdir),
    createPermissionEngine: (cfg: any, cwd: string) =>
      new (need<any>(5, 'permission-engine').PermissionEngine)(cfg, cwd),
    createPrompter: (mode: PermissionMode) =>
      new (need<any>(6, 'permission-prompt').HeadlessPrompter)(mode),
    createToolRegistry: () => need<any>(21, 'subagent-tools').createBuiltinTools(),
    createAgentRegistry: (cfg: any, cwd: string) =>
      new (need<any>(8, 'agents-registry').AgentRegistry)(cfg, cwd),
    createSteering: () => new (need<any>(9, 'steering').SteeringQueue)(),
    createBudget: (limits) => new (need<any>(10, 'budget').TurnBudget)(limits),
    createOutputWriter: (format, includePartial) =>
      new (need<any>(11, 'output-formats').OutputWriter)(format, includePartial),

    loadInstructions: async (cwd, cfg) => {
      const bundle = await need<any>(15, 'instructions-loader').loadInstructions({ cwd, config: cfg });
      return bundle.text ? [bundle.text] : [];
    },
    loadSkills: (cwd) => need<any>(16, 'skills-loader').loadSkills(cwd),
    loadCommands: (cwd) => need<any>(17, 'commands-loader').loadCommands(cwd),

    applyJsonSchema: (schema, tools) =>
      need<any>(18, 'structured-output').applyJsonSchema(schema, tools),
    runLoop: (opts) => need<any>(19, 'agent-loop').runLoop(opts),
    resolveChain: async (model, fallback) =>
      need<any>(20, 'provider-interface').registry.fallbackChain(model, fallback ? [fallback] : []),

    bus: need<any>(12, 'event-bus').bus,
    newId: (prefix: string) => need<any>(13, 'id').newId(prefix),
    resolveSession: (store, arg) => need<any>(14, 'session-ops').resolveSession(store, arg),
  };
}

async function readStdinCapped(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ArgoError(
        Codes.ConfigInvalid,
        `stdin payload exceeds ${maxBytes} bytes (10 MiB limit)`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function usageError(message: string): ArgoError {
  return new ArgoError(Codes.ConfigInvalid, message);
}

function exitCodeFor(err: unknown): number {
  if (err instanceof ArgoError) {
    switch (err.code) {
      case Codes.ConfigInvalid:
        return EXIT_USAGE;
      case Codes.BudgetExceeded:
      case Codes.TurnLimit:
        return EXIT_LIMIT;
      case Codes.Abort:
        return EXIT_ABORT;
      default:
        return EXIT_ERROR;
    }
  }
  return EXIT_ERROR;
}

function exitCodeForStopReason(reason: string): number {
  switch (reason) {
    case 'end':
    case 'step_cap':
      return EXIT_OK;
    case 'interrupt':
      return EXIT_ABORT;
    case 'budget':
    case 'turn_limit':
      return EXIT_LIMIT;
    default:
      return EXIT_ERROR;
  }
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

async function readPromptFile(path: string, label: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    throw new ArgoError(Codes.ConfigInvalid, `cannot read ${label} at ${path}`, err);
  }
}

/** Servers from a `--mcp-config` file, in Argonaut's form or the shared `mcpServers` one. */
async function readMcpFile(path: string): Promise<Record<string, any>> {
  let parsed: any;
  try {
    parsed = JSON.parse(await readPromptFile(path, 'MCP config'));
  } catch (err) {
    if (err instanceof ArgoError) throw err;
    throw new ArgoError(Codes.ConfigInvalid, `invalid JSON in ${path}`, err);
  }
  return parsed?.mcpServers ?? parsed?.mcp?.servers ?? parsed?.servers ?? {};
}

function normalizeMode(raw: unknown): PermissionMode | undefined {
  const allowed: PermissionMode[] = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'];
  return typeof raw === 'string' && (allowed as string[]).includes(raw)
    ? (raw as PermissionMode)
    : undefined;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

export async function headlessMain(
  args: CliArgs,
  overrides: HeadlessDepsOverride = {},
): Promise<number> {
  const deps: HeadlessDeps = { ...(await defaultDeps()), ...overrides };
  const flags = args.flags ?? {};

  let writer: any;
  let steering: any;
  let session: SessionMeta | undefined;
  let db: any;
  let offNotice: (() => void) | undefined;
  let mcp: Awaited<ReturnType<NonNullable<HeadlessDeps['connectMcp']>>> | undefined;

  try {
    const cwd = resolvePath(deps.cwd());

    /* ---- prompt ---------------------------------------------------- */
    let prompt = args.prompt ?? '';
    if (!prompt && deps.stdinIsPiped()) {
      prompt = (await deps.readStdin(STDIN_MAX_BYTES)).trim();
    }
    if (!prompt) {
      throw usageError('no prompt supplied (pass a prompt argument or pipe one on stdin)');
    }

    /* ---- config ---------------------------------------------------- */
    const loaded = await deps.loadConfig({
      cwd,
      cliSettings: flags.settings,
      env: deps.env,
      enforceTrust: true,
    });
    for (const u of loaded.untrusted ?? []) {
      deps.stderr(`argonaut: ignoring unapproved settings in ${u.path}; review them with \`argonaut trust\`\n`);
    }
    const cfg = loaded.config;
    deps.configureProviders(loaded, deps.env);

    let model =
      flags.model ?? cfg.model ?? (await defaultModelSpec(loaded, getKeychain(deps.env), deps.env));
    // v0.2 auto router: argo/auto picks per task, fallbacks ride the chain.
    let routerFallback: string | undefined;
    if (model && isAutoModel(model)) {
      const decision = routeModel(prompt);
      model = decision.model;
      routerFallback = decision.fallbacks[0];
      deps.stderr(`argonaut: ${formatRouterDecision(decision)}\n`);
    }
    if (!model) {
      throw usageError('no model configured (use --model or set "model" in settings)');
    }
    const agentName = flags.agent ?? cfg.default_agent ?? 'build';
    const mode: PermissionMode =
      normalizeMode(flags.mode) ?? normalizeMode(cfg.mode) ?? normalizeMode(cfg.permissions?.mode) ?? 'ask';

    const addDirs = (flags.addDir ?? []).map((d: string) => resolvePath(cwd, d));
    if (addDirs.length > 0) {
      cfg.experimental = { ...(cfg.experimental ?? {}), addDirs };
    }

    /* ---- paths + storage ------------------------------------------- */
    const paths = deps.resolvePaths(deps.env);
    await deps.ensureDirs(paths);

    db = deps.openDb(flags.noSessionPersistence ? ':memory:' : paths.db);
    const store = deps.createSessionStore(db);
    const snapshot = deps.createSnapshotStore(paths.data, cwd);

    /* ---- session --------------------------------------------------- */
    if (flags.resume) {
      const found = await deps.resolveSession(store, flags.resume);
      if (!found) throw usageError(`no session matching "${flags.resume}"`);
      session = found;
    } else if (flags.continueSession) {
      const found = await deps.resolveSession(store);
      if (!found) throw usageError('no previous session to continue');
      session = found;
    } else if (flags.forkSession) {
      const found = await deps.resolveSession(store, flags.forkSession);
      if (!found) throw usageError(`no session matching "${flags.forkSession}"`);
      session = await store.fork(found.id);
    } else {
      session = await store.create({
        id: flags.sessionId ?? deps.newId('ses_'),
        projectDir: cwd,
        title: flags.name ?? prompt.slice(0, 60),
        agent: agentName,
        model,
        archived: false,
      });
    }

    if (!session) throw usageError('failed to establish a session');

    /* ---- agents + tools -------------------------------------------- */
    const agents = deps.createAgentRegistry(loaded, cwd);
    const agent = agents.resolve(agentName);

    const tools = deps.createToolRegistry();
    if (flags.jsonSchema) {
      const raw = await readPromptFile(flags.jsonSchema, 'json schema');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        throw new ArgoError(Codes.ConfigInvalid, `invalid JSON schema at ${flags.jsonSchema}`, err);
      }
      if (deps.applyJsonSchema) deps.applyJsonSchema(parsed, tools);
    }

    let servers: Record<string, any> = flags.strictMcpConfig ? {} : { ...cfg.mcp?.servers };
    if (flags.mcpConfig) servers = { ...servers, ...(await readMcpFile(resolvePath(cwd, flags.mcpConfig))) };
    if (!flags.bare && deps.connectMcp && Object.keys(servers).length > 0) {
      mcp = await deps.connectMcp(servers, cwd, deps.env);
      mcp.addTo(tools);
      for (const s of mcp.status()) {
        if (s.state === 'failed') deps.stderr(`argonaut: MCP server ${s.name} is not available: ${s.error}\n`);
      }
    }

    const allowed = flags.tools ?? flags.allowedTools;
    const disallowed = flags.disallowedTools;
    // Force the schema list to be materialised so a bad tool name fails fast.
    tools.schemas(allowed, disallowed);

    /* ---- permissions ----------------------------------------------- */
    const permissions = deps.createPermissionEngine(loaded, cwd);
    permissions.addDirs = addDirs;
    permissions.readDirs = [toolOutputDir()];
    const prompter = deps.createPrompter(mode);

    /* ---- system prompt + instructions ------------------------------ */
    const systemLines: string[] = [];
    if (flags.systemPrompt) systemLines.push(flags.systemPrompt);
    else if (flags.systemPromptFile) {
      systemLines.push(await readPromptFile(flags.systemPromptFile, 'system prompt file'));
    }
    if (flags.appendSystemPrompt) systemLines.push(flags.appendSystemPrompt);
    if (flags.appendSystemPromptFile) {
      systemLines.push(await readPromptFile(flags.appendSystemPromptFile, 'appended system prompt file'));
    }

    let instructions: string[] = [];
    let skills: any[] = [];
    if (!flags.bare) {
      instructions = await deps.loadInstructions(cwd, loaded);
      skills = await deps.loadSkills(cwd);
      await deps.loadCommands(cwd);
    }
    instructions = [...systemLines, ...instructions];

    /* ---- loop plumbing --------------------------------------------- */
    steering = deps.createSteering();
    const budget = deps.createBudget({
      maxTurns: flags.maxTurns,
      maxBudgetUsd: flags.maxBudgetUsd,
    });

    writer = deps.createOutputWriter(flags.outputFormat ?? 'text', flags.includePartialMessages ?? false);
    writer.attach(deps.bus, session.id);
    offNotice = deps.bus.on?.('loop.notice', (e: { text: string }) => deps.stderr(`argonaut: ${e.text}\n`));

    const onSignal = () => steering.interrupt();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    /* ---- run -------------------------------------------------------- */
    const userMessage: Message = {
      id: deps.newId('msg_'),
      sessionId: session.id,
      role: 'user',
      parts: [{ type: 'text', text: prompt }],
      createdAt: Date.now(),
      model,
      agent: agentName,
    };
    await store.appendMessage(userMessage);

    deps.bus.emit('session.start', { sessionId: session.id });

    const result = await deps.runLoop({
      session,
      agent,
      chain: await deps.resolveChain(model, flags.fallbackModel ?? routerFallback),
      store,
      tools,
      permissions,
      prompter,
      snapshot,
      cfg: loaded,
      bus: deps.bus,
      steering,
      budget,
      effort: flags.effort as EffortLevel | undefined,
      mode,
      allowedTools: allowed,
      disallowedTools: disallowed,
      instructions,
      skills,
    });

    deps.bus.emit('session.end', { sessionId: session.id, reason: result.stopReason });

    const usage: Usage = result.usage ?? emptyUsage();
    writer.final({
      result: result.result ?? '',
      session_id: session.id,
      cost: result.costUsd ?? 0,
      usage,
      permission_denials: result.permissionDenials ?? [],
    });

    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);

    const code = exitCodeForStopReason(result.stopReason);
    // For a person at a terminal only: scripts and pipes never see it.
    if (code === EXIT_OK && result.result?.trim() && process.stdout.isTTY && process.stderr.isTTY) {
      const tip = await loginTip({ model, command: '`argonaut login`', env: deps.env });
      if (tip) deps.stderr(`\n${tip}\n`);
    }
    return code;
  } catch (err) {
    const code = exitCodeFor(err);
    const message = err instanceof Error ? err.message : String(err);
    deps.stderr(`argonaut: ${message}\n`);
    if (session) {
      try {
        deps.bus.emit('session.end', { sessionId: session.id, reason: 'error' });
      } catch {
        /* bus is best-effort on the failure path */
      }
    }
    return code;
  } finally {
    mcp?.close();
    offNotice?.();
    try {
      db?.close?.();
    } catch {
      /* ignore close failures */
    }
  }
}

/* re-exported for tests that want the raw model shape */
export type { ModelInfo };
