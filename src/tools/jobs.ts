/**
 * tool-jobs — background job registry + `task_output` / `task_stop` tools.
 *
 * Contract (Wave 1, §2 / §19):
 *   export class JobRegistry { start(cmd):jobId; output(id); stop(id); list() }
 *   tools: task_output{id}, task_stop{id}
 *   background jobs write output to a file, support list/stop, are cleaned up on
 *   exit, and are capped at 30 minutes in headless mode.
 *
 * This module is intentionally dependency-free (only node/bun builtins) so it can
 * be tested in isolation before the rest of the tree lands. The exported tools
 * satisfy the structural `Tool` interface from `src/tools/interface.ts`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ---------------------------------------------------------------------------
// Local structural types (mirror the shared contract without importing it)
// ---------------------------------------------------------------------------

export interface JobToolOutput {
  text: string;
  spilledToFile?: string;
  truncated?: boolean;
  attachments?: Array<{ type: 'file' | 'image'; path?: string; mime: string; data?: Uint8Array; blobHash?: string }>;
}

/** Minimal shape of the ToolCtx we actually use. */
export interface JobToolCtx {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  emitProgress?(text: string): void;
  /** Optional registry override; otherwise the module-level default is used. */
  jobs?: JobRegistry;
}

export interface JobTool<In = any> {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  isReadOnly?: boolean;
  concurrencySafe?: boolean;
  execute(input: In, ctx: JobToolCtx): Promise<JobToolOutput>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Headless hard cap for a background job: 30 minutes. */
export const HEADLESS_MAX_MS = 30 * 60 * 1000;

/** Default tail size returned by `task_output` when no `tail` is given. */
export const DEFAULT_TAIL_BYTES = 32 * 1024;

/** Absolute maximum bytes `task_output` will ever read back. */
export const MAX_TAIL_BYTES = 1024 * 1024;

/** How long `stop()` waits for SIGTERM before escalating to SIGKILL. */
const STOP_GRACE_MS = 3000;

// ---------------------------------------------------------------------------
// JobRegistry
// ---------------------------------------------------------------------------

export type JobStatus = 'running' | 'exited' | 'stopped' | 'timeout' | 'failed';

export interface JobInfo {
  id: string;
  command: string;
  cwd: string;
  pid?: number;
  status: JobStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  outputFile: string;
  /** True once the job has terminated for any reason. */
  done: boolean;
}

interface JobRecord extends JobInfo {
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  waiters: Array<(info: JobInfo) => void>;
  /** Set when stop() was requested so we can label the final status. */
  stopRequested: boolean;
  /** Set when the 30-minute cap fired. */
  timedOut: boolean;
}

export interface JobRegistryOptions {
  /** Directory where per-job output files are written. Defaults to a temp dir. */
  outputDir?: string;
  /** Hard cap per job in ms. Defaults to HEADLESS_MAX_MS. */
  maxDurationMs?: number;
  /** Shell used to interpret the command. Defaults to platform-appropriate. */
  shell?: string;
  /** Environment for spawned jobs. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Called whenever a job terminates (for cleanup hooks / tests). */
  onExit?: (info: JobInfo) => void;
}

let jobCounter = 0;

function makeJobId(): string {
  // Sortable-ish, collision-resistant without importing lib/id.ts.
  jobCounter = (jobCounter + 1) % 1_000_000;
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  const seq = jobCounter.toString(36).padStart(4, '0');
  return `job_${ts}${seq}${rand}`;
}

function defaultShell(): string {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
  return process.env.SHELL || '/bin/sh';
}

function shellArgs(shell: string, command: string): string[] {
  const base = shell.toLowerCase();
  if (base.endsWith('cmd.exe') || base.endsWith('cmd')) return ['/d', '/s', '/c', command];
  if (base.endsWith('powershell.exe') || base.endsWith('pwsh') || base.endsWith('powershell')) {
    return ['-NoProfile', '-NonInteractive', '-Command', command];
  }
  return ['-c', command];
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly outputDir: string;
  private readonly maxDurationMs: number;
  private readonly shell: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onExit?: (info: JobInfo) => void;
  private exitHookInstalled = false;

  constructor(opts: JobRegistryOptions = {}) {
    this.outputDir = opts.outputDir ?? join(tmpdir(), 'argonaut-jobs');
    this.maxDurationMs = opts.maxDurationMs ?? HEADLESS_MAX_MS;
    this.shell = opts.shell ?? defaultShell();
    this.env = opts.env ?? process.env;
    this.onExit = opts.onExit;
  }

  /** Start a background command. Returns the job id. */
  start(cmd: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
    if (typeof cmd !== 'string' || cmd.trim() === '') {
      throw new Error('JobRegistry.start: command must be a non-empty string');
    }
    const id = makeJobId();
    const cwd = opts.cwd ?? process.cwd();
    const outputFile = join(this.outputDir, `${id}.log`);

    // Ensure the output directory exists synchronously enough for spawn's fd.
    // We create it up-front with a blocking mkdir to avoid a race with spawn.
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fsSync = require('node:fs') as typeof import('node:fs');
      fsSync.mkdirSync(this.outputDir, { recursive: true });
    } catch {
      /* best effort; spawn will surface a real error if it fails */
    }

    const startedAt = Date.now();
    const record: JobRecord = {
      id,
      command: cmd,
      cwd,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt,
      durationMs: 0,
      outputFile,
      done: false,
      waiters: [],
      stopRequested: false,
      timedOut: false,
    };
    this.jobs.set(id, record);

    let child: ChildProcess;
    try {
      child = spawn(this.shell, shellArgs(this.shell, cmd), {
        cwd,
        env: { ...this.env, ...(opts.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      record.status = 'failed';
      record.done = true;
      record.endedAt = Date.now();
      record.durationMs = record.endedAt - startedAt;
      this.finish(record);
      return id;
    }

    record.child = child;
    record.pid = child.pid ?? undefined;

    // Stream stdout+stderr into the output file.
    const out = child.stdout;
    const errOut = child.stderr;
    const writeChunk = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      // Append asynchronously; ordering is preserved per-stream by the OS pipe.
      void appendFileSafe(outputFile, buf);
    };
    out?.on('data', writeChunk);
    errOut?.on('data', writeChunk);

    child.on('error', () => {
      if (!record.done) {
        record.status = 'failed';
        this.finalize(record, null, null);
      }
    });

    child.on('close', (code, signal) => {
      if (record.done) return;
      let status: JobStatus = 'exited';
      if (record.timedOut) status = 'timeout';
      else if (record.stopRequested) status = 'stopped';
      else if (code !== 0) status = 'failed';
      this.finalize(record, code, signal, status);
    });

    // 30-minute (configurable) hard cap.
    if (this.maxDurationMs > 0 && Number.isFinite(this.maxDurationMs)) {
      record.timer = setTimeout(() => {
        if (record.done) return;
        record.timedOut = true;
        this.kill(record, 'SIGTERM');
        // Escalate if it ignores SIGTERM.
        setTimeout(() => {
          if (!record.done) this.kill(record, 'SIGKILL');
        }, STOP_GRACE_MS).unref?.();
      }, this.maxDurationMs);
      record.timer.unref?.();
    }

    this.installExitHook();
    return id;
  }

  /** Read the current (or final) output of a job. */
  async output(id: string, opts: { tailBytes?: number } = {}): Promise<{ info: JobInfo; text: string; truncated: boolean }> {
    const record = this.require(id);
    const tailBytes = clampTail(opts.tailBytes);
    const text = await readTail(record.outputFile, tailBytes);
    const truncated = await fileLargerThan(record.outputFile, tailBytes);
    return { info: this.snapshot(record), text, truncated };
  }

  /** Synchronous metadata for a single job. */
  info(id: string): JobInfo {
    return this.snapshot(this.require(id));
  }

  /** Stop a running job. Resolves once it has terminated (or immediately if done). */
  async stop(id: string): Promise<JobInfo> {
    const record = this.require(id);
    if (record.done) return this.snapshot(record);
    record.stopRequested = true;
    this.kill(record, 'SIGTERM');
    const escalated = setTimeout(() => {
      if (!record.done) this.kill(record, 'SIGKILL');
    }, STOP_GRACE_MS);
    escalated.unref?.();
    const info = await this.wait(record);
    clearTimeout(escalated);
    return info;
  }

  /** List all known jobs (running and finished), newest first. */
  list(): JobInfo[] {
    return [...this.jobs.values()]
      .map((r) => this.snapshot(r))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Wait for a job to finish. Resolves immediately if already done. */
  wait(recordOrId: JobRecord | string): Promise<JobInfo> {
    const record = typeof recordOrId === 'string' ? this.require(recordOrId) : recordOrId;
    if (record.done) return Promise.resolve(this.snapshot(record));
    return new Promise<JobInfo>((resolve) => {
      record.waiters.push(resolve);
    });
  }

  /** Kill every running job and remove output files. Call on process exit. */
  async cleanup(): Promise<void> {
    const running = [...this.jobs.values()].filter((r) => !r.done);
    await Promise.all(
      running.map(async (r) => {
        r.stopRequested = true;
        this.kill(r, 'SIGKILL');
        await this.wait(r).catch(() => undefined);
      }),
    );
    await Promise.all(
      [...this.jobs.values()].map((r) => rm(r.outputFile, { force: true }).catch(() => undefined)),
    );
    this.jobs.clear();
  }

  /** Number of currently running jobs. */
  get runningCount(): number {
    let n = 0;
    for (const r of this.jobs.values()) if (!r.done) n++;
    return n;
  }

  // -- internals ------------------------------------------------------------

  private require(id: string): JobRecord {
    const record = this.jobs.get(id);
    if (!record) throw new Error(`unknown job: ${id}`);
    return record;
  }

  private kill(record: JobRecord, signal: NodeJS.Signals): void {
    const child = record.child;
    if (!child || record.done) return;
    try {
      if (process.platform !== 'win32' && child.pid) {
        // Kill the whole process group so shell children die too.
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          /* fall through to child.kill */
        }
      }
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }

  private finalize(record: JobRecord, code: number | null, signal: string | null, status?: JobStatus): void {
    if (record.done) return;
    record.exitCode = code;
    record.signal = signal;
    record.status = status ?? (code === 0 ? 'exited' : 'failed');
    this.finish(record);
  }

  private finish(record: JobRecord): void {
    record.done = true;
    record.endedAt = Date.now();
    record.durationMs = record.endedAt - record.startedAt;
    if (record.timer) clearTimeout(record.timer);
    const info = this.snapshot(record);
    const waiters = record.waiters.splice(0, record.waiters.length);
    for (const w of waiters) w(info);
    try {
      this.onExit?.(info);
    } catch {
      /* listener errors must not break the registry */
    }
  }

  private snapshot(record: JobRecord): JobInfo {
    const durationMs = record.done && record.endedAt ? record.endedAt - record.startedAt : Date.now() - record.startedAt;
    return {
      id: record.id,
      command: record.command,
      cwd: record.cwd,
      pid: record.pid,
      status: record.status,
      exitCode: record.exitCode,
      signal: record.signal,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      durationMs,
      outputFile: record.outputFile,
      done: record.done,
    };
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    const hook = () => {
      for (const r of this.jobs.values()) {
        if (!r.done) this.kill(r, 'SIGKILL');
      }
    };
    process.once('exit', hook);
  }
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

async function appendFileSafe(path: string, buf: Buffer): Promise<void> {
  try {
    const fh = await open(path, 'a');
    try {
      await fh.write(buf);
    } finally {
      await fh.close();
    }
  } catch {
    /* output file may be removed during cleanup; ignore */
  }
}

function clampTail(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return DEFAULT_TAIL_BYTES;
  return Math.min(Math.floor(n), MAX_TAIL_BYTES);
}

async function readTail(path: string, maxBytes: number): Promise<string> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return '';
  }
  if (size === 0) return '';
  const start = Math.max(0, size - maxBytes);
  try {
    const fh = await open(path, 'r');
    try {
      const len = size - start;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      return buf.toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

async function fileLargerThan(path: string, n: number): Promise<boolean> {
  try {
    return (await stat(path)).size > n;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Default registry (shared by the tools when ctx.jobs is absent)
// ---------------------------------------------------------------------------

export const defaultJobRegistry = new JobRegistry();

function registryFor(ctx: JobToolCtx): JobRegistry {
  return ctx.jobs ?? defaultJobRegistry;
}

function formatJobLine(j: JobInfo): string {
  const state = j.done ? `${j.status}${j.exitCode !== null ? ` (exit ${j.exitCode})` : ''}` : 'running';
  const secs = (j.durationMs / 1000).toFixed(1);
  return `${j.id}  [${state}]  ${secs}s  ${j.command}`;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface TaskOutputInput {
  id: string;
  /** Optional tail size in bytes (default 32KiB, max 1MiB). */
  tail?: number;
  /** Optional: block until the job finishes (bounded by ctx.signal). */
  wait?: boolean;
}

export const taskOutputTool: JobTool<TaskOutputInput> = {
  name: 'task_output',
  description:
    'Read the output of a background job started by the shell tool with background=true. ' +
    'Returns the tail of the job output plus its status. Use task_stop to terminate it.',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Job id returned when the background job was started.' },
      tail: { type: 'number', description: 'Bytes of trailing output to return (default 32768, max 1048576).' },
      wait: { type: 'boolean', description: 'Wait for the job to finish before returning.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const registry = registryFor(ctx);
    if (!input || typeof input.id !== 'string' || input.id === '') {
      return { text: 'task_output: `id` is required' };
    }
    let info: JobInfo;
    try {
      info = registry.info(input.id);
    } catch {
      return { text: `task_output: unknown job "${input.id}"` };
    }

    if (input.wait && !info.done) {
      await waitWithSignal(registry, input.id, ctx.signal);
      info = registry.info(input.id);
    }

    const { text, truncated } = await registry.output(input.id, { tailBytes: input.tail });
    const header = `job ${info.id} — ${info.done ? info.status : 'running'}` +
      (info.exitCode !== null ? ` (exit ${info.exitCode})` : '') +
      ` — ${(info.durationMs / 1000).toFixed(1)}s`;
    const body = text.length > 0 ? text : '(no output yet)';
    return {
      text: `${header}\n${body}`,
      spilledToFile: truncated ? info.outputFile : undefined,
      truncated: truncated || undefined,
    };
  },
};

export interface TaskStopInput {
  id: string;
}

export const taskStopTool: JobTool<TaskStopInput> = {
  name: 'task_stop',
  description: 'Stop a running background job by id. Returns the final status and exit code.',
  isReadOnly: false,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Job id to stop.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const registry = registryFor(ctx);
    if (!input || typeof input.id !== 'string' || input.id === '') {
      return { text: 'task_stop: `id` is required' };
    }
    let info: JobInfo;
    try {
      info = await registry.stop(input.id);
    } catch {
      return { text: `task_stop: unknown job "${input.id}"` };
    }
    const state = info.done ? `${info.status}${info.exitCode !== null ? ` (exit ${info.exitCode})` : ''}` : 'running';
    return { text: `job ${info.id} — ${state} — ${(info.durationMs / 1000).toFixed(1)}s` };
  },
};

/** Convenience: all tools this module contributes. */
export const jobTools: JobTool[] = [taskOutputTool, taskStopTool];

// ---------------------------------------------------------------------------
// Helpers used by tools
// ---------------------------------------------------------------------------

function waitWithSignal(registry: JobRegistry, id: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => finish();
    if (signal.aborted) return finish();
    signal.addEventListener('abort', onAbort, { once: true });
    registry.wait(id).then(finish, finish);
  });
}

/** Exposed for tests / callers that want a formatted listing. */
export function formatJobList(jobs: JobInfo[]): string {
  if (jobs.length === 0) return 'no background jobs';
  return jobs.map(formatJobLine).join('\n');
}

/** Exposed for tests: whether a path exists (used to assert cleanup). */
export function jobOutputExists(path: string): boolean {
  return existsSync(path);
}

/** Exposed for tests: read a whole output file. */
export async function readJobOutputFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

/** Exposed for tests: ensure the output directory exists. */
export async function ensureJobDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}
