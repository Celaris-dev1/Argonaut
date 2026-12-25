/**
 * process — run a command to completion with bounded memory, and leave nothing behind.
 *
 * The child gets its own process group, so a timeout or interrupt stops everything it
 * started, not just the shell. A command that leaves a background process holding its
 * output open (`server &`) returns when the command itself exits, not when that
 * process does.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { cpuTime } from './cpu-time.ts';

export interface RunOptions {
  file: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Written to the child's stdin, which is closed otherwise. */
  input?: string;
  /** Output kept in memory from each end. Everything goes to `spillTo` once it is exceeded. */
  maxBytes: number;
  /** Creates the file for the full output. Called at most once. */
  spillTo?: () => string;
  /** New output, as it arrives. */
  onOutput?: (chunk: string) => void;
  /**
   * Give the command away, still running, once it has printed nothing and used next to no
   * processor time for this long. `take` gets the process and what it printed so far.
   */
  idle?: { ms: number; take: (child: ChildProcess, output: string) => void };
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** Something the command started is still running and holds its output open. */
  detached: boolean;
  /** It was idle and still runs; whoever took it now looks after it. */
  givenAway: boolean;
  /** Complete when `truncated` is false. */
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Both streams as they arrived: the first and last `maxBytes`. */
  head: string;
  tail: string;
  totalBytes: number;
  spilledToFile?: string;
}

/** Time a timed-out process gets to stop by itself. */
const KILL_GRACE_MS = 2_000;
/** How long to wait for the rest of the output after the command exits. */
const DRAIN_MS = 300;
/** The spill file stops growing here, so a runaway command cannot fill the disk. */
const MAX_SPILL_BYTES = 100 * 1024 * 1024;
/** How often an idle time is divided up to look whether the command did something. */
const IDLE_LOOKS = 6;
/** Up to this share of one processor counts as idle: something waiting still wakes up now and then. */
const IDLE_SHARE = 0.02;

const running = new Set<ChildProcess>();
let exitHook = false;

/** Signal a child and everything it started. */
export function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    // Windows has no process groups and no polite signal: this ends the child and all it started.
    else if (spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).status !== 0) child.kill(signal);
  } catch {
    // Already gone.
  }
}

function track(child: ChildProcess): void {
  running.add(child);
  if (exitHook) return;
  exitHook = true;
  process.once('exit', () => {
    for (const c of running) killTree(c, 'SIGKILL');
  });
}

export function runProcess(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(opts.file, opts.args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      return reject(err);
    }
    track(child);

    const streams = { stdout: '', stderr: '' };
    let head = '';
    let tail = '';
    let total = 0;
    let truncated = false;
    let spilledToFile: string | undefined;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    let escalate: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let givenAway = false;
    let lastActive = Date.now();

    const spill = (text: string): void => {
      if (opts.spillTo === undefined || total > MAX_SPILL_BYTES) return;
      try {
        if (spilledToFile === undefined) {
          const file = opts.spillTo();
          appendFileSync(file, tail, { mode: 0o600 });
          spilledToFile = file;
        } else {
          appendFileSync(spilledToFile, text);
        }
      } catch {
        // The kept head and tail are still returned.
      }
    };

    const onChunk = (name: 'stdout' | 'stderr', text: string): void => {
      total += Buffer.byteLength(text);
      lastActive = Date.now();
      if (head.length < opts.maxBytes) head += text.slice(0, opts.maxBytes - head.length);
      tail += text;
      if (!truncated && total > opts.maxBytes) {
        // The first overflow: `tail` still holds everything so far.
        truncated = true;
        spill(text);
      } else if (truncated) {
        spill(text);
      }
      if (truncated) {
        if (tail.length > 2 * opts.maxBytes) tail = tail.slice(-opts.maxBytes);
        streams.stdout = streams.stderr = '';
      } else {
        streams[name] += text;
      }
      opts.onOutput?.(text);
    };

    for (const name of ['stdout', 'stderr'] as const) {
      const stream = child[name]!;
      stream.setEncoding('utf8');
      stream.on('data', (text: string) => onChunk(name, text));
      stream.on('error', () => undefined);
    }

    const stop = (): void => {
      killTree(child, 'SIGTERM');
      escalate ??= setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, opts.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanUp = (): void => {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(drain);
      clearTimeout(escalate);
      opts.signal?.removeEventListener('abort', onAbort);
      running.delete(child);
    };

    const settle = (detached: boolean): void => {
      if (settled) return;
      settled = true;
      // A stopped command may leave stragglers that ignored SIGTERM.
      if (timedOut || aborted) killTree(child, 'SIGKILL');
      cleanUp();
      if (detached) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        timedOut,
        aborted,
        detached: detached && !timedOut && !aborted,
        givenAway,
        ...streams,
        truncated,
        head,
        tail: tail.slice(-opts.maxBytes),
        totalBytes: total,
        spilledToFile,
      });
    };

    /** Look again and again whether the command does anything, and give it away when it does not. */
    const watchIdle = (idle: NonNullable<RunOptions['idle']>): void => {
      const every = idle.ms / IDLE_LOOKS;
      let before: number | undefined;
      const look = async (): Promise<void> => {
        const now = child.pid === undefined ? undefined : await cpuTime(child.pid);
        if (settled || exit || timedOut || aborted || now === undefined) return;
        if (before === undefined || Math.abs(now - before) > every * IDLE_SHARE) lastActive = Date.now();
        before = now;
        if (Date.now() - lastActive < idle.ms) {
          idleTimer = setTimeout(() => void look(), every);
          return;
        }
        givenAway = true;
        for (const name of ['stdout', 'stderr'] as const) child[name]!.removeAllListeners('data');
        idle.take(child, truncated ? `[the start is in ${spilledToFile ?? 'no file'}]\n${tail}` : tail);
        settle(false);
      };
      idleTimer = setTimeout(() => void look(), every);
    };
    if (opts.idle) watchIdle(opts.idle);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanUp();
      reject(err);
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      drain = setTimeout(() => settle(true), DRAIN_MS);
    });
    child.on('close', () => settle(false));

    if (opts.input !== undefined) {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(opts.input);
    }
  });
}
