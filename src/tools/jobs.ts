/**
 * tool-jobs — background job registry plus the `task_output` / `task_stop` tools.
 *
 * Contract (§2 / §19):
 *   export class JobRegistry { start(cmd):jobId; output(id); stop(id); list() }
 *   tools: task_output{id}, task_stop{id}
 *   background jobs stream their output to a file, support list/stop, are
 *   cleaned up on process exit, and are capped at 30 minutes in headless mode.
 *
 * The `shell` tool starts jobs through this registry when `background: true`;
 * the model then polls them with `task_output` and terminates them with
 * `task_stop`. Everything here is offline and deterministic apart from the
 * commands the caller asks us to run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ArgoError, Codes } from '../core/errors';
import { newId } from '../lib/id';
import { killTree } from '../lib/process';
import { shellSpec } from '../lib/shell';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Headless hard cap for a single background job: 30 minutes. */
export const HEADLESS_MAX_MS = 30 * 60 * 1000;

/** Default number of trailing bytes `task_output` returns. */
export const DEFAULT_TAIL_BYTES = 32 * 1024;

/** Absolute ceiling on how many bytes `task_output` will read back. */
export const MAX_TAIL_BYTES = 1024 * 1024;

/** Grace period between SIGTERM and SIGKILL when stopping a job. */
const STOP_GRACE_MS = 3000;

// ---------------------------------------------------------------------------
// Types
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

export interface JobOutput {
  info: JobInfo;
  text: string;
  truncated: boolean;
}

export interface JobRegistryOptions {
  /** Directory for per-job output files. Defaults to `<tmp>/argonaut-jobs`. */
  outputDir?: string;
  /** Hard cap per job in ms. Defaults to {@link HEADLESS_MAX_MS}. */
  maxDurationMs?: number;
  /** Base environment for spawned jobs. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Invoked whenever a job terminates. */
  onExit?: (info: JobInfo) => void;
}

export interface StartOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Per-job override of the registry-wide cap. */
  maxDurationMs?: number;
}

export interface AdoptOptions extends StartOptions {
  /** What the command printed before. */
  output?: string;
}

interface JobRecord extends JobInfo {
  child?: ChildProcess;
  /** Record how the job ended. Only the first call counts. */
  end?: (code: number | null, signal: NodeJS.Signals | null) => void;
  timer?: ReturnType<typeof setTimeout>;
  stream?: WriteStream;
  waiters: Array<(info: JobInfo) => void>;
  stopRequested: boolean;
  timedOut: boolean;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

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
// JobRegistry
// ---------------------------------------------------------------------------

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly outputDir: string;
  private readonly maxDurationMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onExit?: (info: JobInfo) => void;
  private exitHookInstalled = false;

  constructor(opts: JobRegistryOptions = {}) {
    this.outputDir = opts.outputDir ?? join(tmpdir(), 'argonaut-jobs');
    this.maxDurationMs = opts.maxDurationMs ?? HEADLESS_MAX_MS;
    this.env = opts.env ?? process.env;
    this.onExit = opts.onExit;
  }

  /** Start a background command. Returns the job id. */
  start(cmd: string, opts: StartOptions = {}): string {
    const record = this.add(cmd, opts.cwd);
    let child: ChildProcess;
    try {
      const shell = shellSpec();
      child = spawn(shell.file, [...shell.args, cmd], {
        cwd: record.cwd,
        env: { ...this.env, ...(opts.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      record.status = 'failed';
      this.finish(record);
      return record.id;
    }
    this.follow(record, child, opts.maxDurationMs);
    return record.id;
  }

  /** Go on with a command that already runs. Its output must not be read by anyone else. */
  adopt(child: ChildProcess, cmd: string, opts: AdoptOptions = {}): string {
    const record = this.add(cmd, opts.cwd, opts.output);
    this.follow(record, child, opts.maxDurationMs);
    return record.id;
  }

  /** A record for a new job, with its output file. */
  private add(cmd: string, dir?: string, output = ''): JobRecord {
    if (typeof cmd !== 'string' || cmd.trim() === '') {
      throw new ArgoError(Codes.ToolFailed, 'JobRegistry.start: command must be a non-empty string');
    }

    const id = newId('job');
    const cwd = dir ?? process.cwd();
    const outputFile = join(this.outputDir, `${id}.log`);

    try {
      mkdirSync(this.outputDir, { recursive: true });
      // Create the log eagerly so callers can rely on `outputFile` existing
      // even before the job has produced any output.
      appendFileSync(outputFile, output, { mode: 0o600 });
    } catch (err) {
      throw new ArgoError(Codes.ToolFailed, `cannot create job output file ${outputFile}`, err);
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
    return record;
  }

  /** Keep a job's output, and notice how it ends. */
  private follow(record: JobRecord, child: ChildProcess, maxDurationMs = this.maxDurationMs): void {
    record.child = child;
    record.pid = child.pid ?? undefined;

    const stream = createWriteStream(record.outputFile, { flags: 'a' });
    stream.on('error', () => {
      /* output file may vanish during cleanup; never crash the registry */
    });
    record.stream = stream;
    child.stdout?.pipe(stream, { end: false });
    child.stderr?.pipe(stream, { end: false });

    const closeStream = (cb: () => void) => {
      if (stream.writableEnded) {
        cb();
        return;
      }
      stream.end(cb);
    };

    child.on('error', () => {
      if (record.done) return;
      record.status = 'failed';
      closeStream(() => this.finish(record));
    });

    record.end = (code, signal) => {
      if (record.done) return;
      let status: JobStatus;
      if (record.timedOut) status = 'timeout';
      else if (record.stopRequested) status = 'stopped';
      else if (code === 0) status = 'exited';
      else status = 'failed';
      record.exitCode = code;
      record.signal = signal;
      record.status = status;
      closeStream(() => this.finish(record));
    };
    child.on('close', record.end);

    const cap = maxDurationMs;
    if (Number.isFinite(cap) && cap > 0) {
      record.timer = setTimeout(() => {
        if (record.done) return;
        record.timedOut = true;
        this.kill(record, 'SIGTERM');
        const escalate = setTimeout(() => {
          if (!record.done) this.kill(record, 'SIGKILL');
        }, STOP_GRACE_MS);
        escalate.unref?.();
      }, cap);
      record.timer.unref?.();
    }

    this.installExitHook();
  }

  /** Read the current (or final) output of a job. */
  async output(id: string, opts: { tailBytes?: number } = {}): Promise<JobOutput> {
    const record = this.require(id);
    const tailBytes = clampTail(opts.tailBytes);
    const text = await readTail(record.outputFile, tailBytes);
    const truncated = await fileLargerThan(record.outputFile, tailBytes);
    return { info: this.snapshot(record), text, truncated };
  }

  /** Metadata for a single job. Throws `tool.failed` for unknown ids. */
  info(id: string): JobInfo {
    return this.snapshot(this.require(id));
  }

  /** Stop a running job, resolving once it has terminated. */
  async stop(id: string): Promise<JobInfo> {
    const record = this.require(id);
    if (record.done) return this.snapshot(record);
    record.stopRequested = true;
    this.kill(record, 'SIGTERM');
    const escalate = setTimeout(() => {
      if (!record.done) this.kill(record, 'SIGKILL');
    }, STOP_GRACE_MS);
    escalate.unref?.();
    const info = await this.wait(id);
    clearTimeout(escalate);
    return info;
  }

  /** All known jobs, newest first. */
  list(): JobInfo[] {
    return [...this.jobs.values()]
      .map((r) => this.snapshot(r))
      .sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1));
  }

  /** Resolve when a job terminates (immediately if already done). */
  wait(id: string): Promise<JobInfo> {
    const record = this.require(id);
    if (record.done) return Promise.resolve(this.snapshot(record));
    return new Promise<JobInfo>((resolve) => {
      record.waiters.push(resolve);
    });
  }

  /** Kill every running job and delete their output files. */
  async cleanup(): Promise<void> {
    const running = [...this.jobs.values()].filter((r) => !r.done);
    await Promise.all(
      running.map(async (r) => {
        r.stopRequested = true;
        this.kill(r, 'SIGKILL');
        await this.wait(r.id).catch(() => undefined);
      }),
    );
    await Promise.all(
      [...this.jobs.values()].map((r) => rm(r.outputFile, { force: true }).catch(() => undefined)),
    );
    this.jobs.clear();
  }

  /** Number of jobs still running. */
  get runningCount(): number {
    let n = 0;
    for (const r of this.jobs.values()) if (!r.done) n++;
    return n;
  }

  // -- internals ------------------------------------------------------------

  private require(id: string): JobRecord {
    const record = this.jobs.get(id);
    if (!record) throw new ArgoError(Codes.ToolFailed, `unknown job: ${id}`);
    return record;
  }

  private kill(record: JobRecord, signal: NodeJS.Signals): void {
    const child = record.child;
    if (!child || record.done) return;
    killTree(child, signal);
    if (process.platform !== 'win32') return;
    // Windows cannot find what a command left behind once the command is gone, and the output stays
    // open for as long as that runs. A stopped job must not wait for it.
    const end = (): void => void setTimeout(() => record.end?.(child.exitCode, child.signalCode), 300);
    if (child.exitCode !== null || child.signalCode !== null) end();
    else child.once('exit', end);
  }

  private finish(record: JobRecord): void {
    if (record.done) return;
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
    const durationMs =
      record.done && record.endedAt ? record.endedAt - record.startedAt : Date.now() - record.startedAt;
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
    process.once('exit', () => {
      for (const r of this.jobs.values()) {
        if (!r.done) this.kill(r, 'SIGKILL');
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Default registry shared by the tools
// ---------------------------------------------------------------------------

export const defaultJobRegistry = new JobRegistry();

/** ToolCtx extended with an optional registry override (used by tests). */
export type JobsToolCtx = ToolCtx & { jobs?: JobRegistry };

function registryFor(ctx: ToolCtx): JobRegistry {
  return (ctx as JobsToolCtx).jobs ?? defaultJobRegistry;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function statusLabel(info: JobInfo): string {
  if (!info.done) return 'running';
  const exit = info.exitCode !== null ? ` (exit ${info.exitCode})` : info.signal ? ` (${info.signal})` : '';
  return `${info.status}${exit}`;
}

function formatJobLine(info: JobInfo): string {
  return `${info.id}  [${statusLabel(info)}]  ${(info.durationMs / 1000).toFixed(1)}s  ${info.command}`;
}

/** Render a job list for display. */
export function formatJobList(jobs: JobInfo[]): string {
  if (jobs.length === 0) return 'no background jobs';
  return jobs.map(formatJobLine).join('\n');
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface TaskOutputInput {
  id: string;
  /** Trailing bytes to return (default 32 KiB, max 1 MiB). */
  tail?: number;
  /** Block until the job finishes (bounded by `ctx.signal`). */
  wait?: boolean;
}

export const taskOutputTool: Tool<TaskOutputInput> = {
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
  async execute(input, ctx): Promise<ToolOutput> {
    const registry = registryFor(ctx);
    if (!input || typeof input.id !== 'string' || input.id === '') {
      throw new ArgoError(Codes.ToolFailed, 'task_output: `id` is required');
    }

    let info: JobInfo;
    try {
      info = registry.info(input.id);
    } catch {
      throw new ArgoError(Codes.ToolFailed, `task_output: unknown job "${input.id}"`);
    }

    if (input.wait && !info.done) {
      await waitWithSignal(registry, input.id, ctx.signal);
      info = registry.info(input.id);
    }

    const { text, truncated } = await registry.output(input.id, { tailBytes: input.tail });
    const header = `job ${info.id} — ${statusLabel(info)} — ${(info.durationMs / 1000).toFixed(1)}s`;
    const body = text.length > 0 ? text : '(no output yet)';
    const out: ToolOutput = { text: `${header}\n${body}` };
    if (truncated) {
      out.truncated = true;
      out.spilledToFile = info.outputFile;
    }
    return out;
  },
};

export interface TaskStopInput {
  id: string;
}

export const taskStopTool: Tool<TaskStopInput> = {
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
  async execute(input, ctx): Promise<ToolOutput> {
    const registry = registryFor(ctx);
    if (!input || typeof input.id !== 'string' || input.id === '') {
      throw new ArgoError(Codes.ToolFailed, 'task_stop: `id` is required');
    }
    let info: JobInfo;
    try {
      info = await registry.stop(input.id);
    } catch {
      throw new ArgoError(Codes.ToolFailed, `task_stop: unknown job "${input.id}"`);
    }
    return { text: `job ${info.id} — ${statusLabel(info)} — ${(info.durationMs / 1000).toFixed(1)}s` };
  },
};

/** All tools this module contributes. */
export const jobTools: Tool[] = [taskOutputTool, taskStopTool];

// ---------------------------------------------------------------------------
// Helpers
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
    if (signal.aborted) {
      finish();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    registry.wait(id).then(finish, finish);
  });
}

/** Read a job output file in full (test helper). */
export async function readJobOutputFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}
