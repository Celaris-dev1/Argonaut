/**
 * Shell tool — runs a command in bash/zsh/sh (PowerShell on Windows).
 *
 * Contract (§2):
 *   input:  { command, workdir?, timeout?, background?, description? }
 *   output: ToolOutput { text, spilledToFile? }
 *
 * Behaviour:
 *  - `description` is required (it is what the user sees in the UI).
 *  - timeout defaults to 2 min, hard-capped at 10 min. Config `shell.*` may
 *    lower either bound but can never raise the hard cap.
 *  - output larger than 50 KiB is spilled to a file; a head is returned inline.
 *  - `background: true` hands the command to the background JobRegistry and
 *    returns the job id immediately.
 *  - permissions are evaluated per parsed sub-command via the shell-parser
 *    before anything is spawned, so `git status && rm -rf x` is checked twice.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';

import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';
import { parseShell, evaluable } from '../permissions/shell-parser';
import { buildPattern } from '../permissions/engine';
import { JobRegistry } from './background-jobs';

/** Hard ceiling for a foreground command, regardless of config. */
export const MAX_TIMEOUT_MS = 10 * 60 * 1000;
/** Default when neither the caller nor config specifies one. */
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
/** Output above this many bytes is spilled to disk. */
export const SPILL_BYTES = 50 * 1024;
/** How much of a spilled output is echoed back inline. */
const SPILL_HEAD_BYTES = 8 * 1024;

export interface ShellInput {
  command: string;
  workdir?: string;
  timeout?: number;
  background?: boolean;
  description?: string;
}

interface ShellSpec {
  file: string;
  args: string[];
}

/** Shared background-job registry used by `background: true` invocations. */
const jobs = new JobRegistry();

/** Pick the shell binary for the current platform. */
function shellSpec(): ShellSpec {
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'],
    };
  }
  // bash is the primary shell; `sh` is a POSIX-compatible fallback that the
  // caller can reach by simply using POSIX syntax.
  return { file: 'bash', args: ['-c'] };
}

function resolveTimeout(input: ShellInput, ctx: ToolCtx): number {
  const cfg = ctx.config?.config?.shell ?? {};
  const configuredDefault = cfg.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const configuredMax = Math.min(cfg.maxTimeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS);

  const requested = input.timeout ?? configuredDefault;
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    throw new ArgoError(Codes.ToolFailed, `shell: invalid timeout ${String(input.timeout)}`);
  }
  return Math.max(1, Math.min(requested, configuredMax));
}

function resolveWorkdir(input: ShellInput, ctx: ToolCtx): string {
  if (!input.workdir) return ctx.cwd;
  return isAbsolute(input.workdir) ? input.workdir : resolvePath(ctx.cwd, input.workdir);
}

/** Single-quote a string for safe interpolation into a POSIX shell. */
function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Ask the permission engine about every sub-command in the pipeline.
 *
 * A single `deny` aborts the whole invocation. An `ask` is delegated to the
 * engine's prompter when one is exposed; otherwise it is treated as approved,
 * because the agent loop has already obtained approval for the tool call as a
 * whole before invoking us.
 */
async function checkPermissions(command: string, ctx: ToolCtx): Promise<void> {
  const mode = ctx.config?.config?.mode ?? 'ask';
  const parsed = parseShell(command);
  const targets = parsed.length > 0 ? parsed.map((p) => p.argv.join(' ')) : [command];

  const prompter = (ctx.permissions as unknown as {
    prompt?: (req: {
      id: string;
      action: string;
      pattern: string;
      detail: Record<string, unknown>;
      sessionId: string;
    }) => Promise<'once' | 'always' | 'reject'>;
  }).prompt;

  for (const target of targets) {
    const decision = ctx.permissions.check('shell', target, { mode, toolName: 'shell' });
    const pattern = buildPattern('shell', target);

    if (decision.effect === 'deny') {
      throw new ArgoError(Codes.PermissionDenied, `permission denied for ${pattern}`);
    }

    if (decision.effect === 'ask' && typeof prompter === 'function') {
      const reply = await prompter.call(ctx.permissions, {
        id: `prm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        action: 'shell',
        pattern,
        detail: { command, target },
        sessionId: ctx.sessionId,
      });
      if (reply === 'reject') {
        throw new ArgoError(Codes.PermissionDenied, `permission rejected for ${pattern}`);
      }
    }
  }

  // `eval`/`source` hide their contents from static analysis, so a deny rule
  // anywhere in the config applies to the invocation as a whole.
  if (!evaluable(command)) {
    const decision = ctx.permissions.check('shell', command, { mode, toolName: 'shell' });
    if (decision.effect === 'deny') {
      throw new ArgoError(
        Codes.PermissionDenied,
        'permission denied for non-evaluable shell command',
      );
    }
  }
}

/** Spill oversized output to a file under the project's data dir. */
async function spill(text: string, ctx: ToolCtx): Promise<ToolOutput> {
  const dir = join(ctx.cwd, '.argonaut', 'shell-output');
  await mkdir(dir, { recursive: true });
  const file = join(
    dir,
    `shell_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.log`,
  );
  await writeFile(file, text, 'utf8');

  const head = text.slice(0, SPILL_HEAD_BYTES);
  return {
    text: `${head}\n\n[output truncated: ${text.length} bytes total, full output at ${file}]`,
    spilledToFile: file,
    truncated: true,
  };
}

function formatOutput(stdout: string, stderr: string, exitCode: number): string {
  const parts: string[] = [];
  const out = stdout.replace(/\s+$/, '');
  const err = stderr.replace(/\s+$/, '');
  if (out.length > 0) parts.push(out);
  if (err.length > 0) parts.push(`[stderr]\n${err}`);
  if (exitCode !== 0) parts.push(`[exit code: ${exitCode}]`);
  return parts.join('\n');
}

export const shellTool: Tool<ShellInput> = {
  name: 'shell',
  description:
    'Run a shell command (bash/zsh/sh, PowerShell on Windows). Use for builds, tests, git and other CLI work.',
  isReadOnly: false,
  concurrencySafe: false,
  schema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to execute.' },
      workdir: {
        type: 'string',
        description: 'Working directory, absolute or relative to the project root.',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds (default 120000, max 600000).',
      },
      background: {
        type: 'boolean',
        description: 'Run in the background and return a job id immediately.',
      },
      description: {
        type: 'string',
        description: 'Short human-readable description of what the command does.',
      },
    },
    required: ['command', 'description'],
    additionalProperties: false,
  },

  async execute(input: ShellInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (typeof input?.command !== 'string' || input.command.trim() === '') {
      throw new ArgoError(Codes.ToolFailed, 'shell: `command` is required');
    }
    if (typeof input.description !== 'string' || input.description.trim() === '') {
      throw new ArgoError(Codes.ToolFailed, 'shell: `description` is required');
    }

    const cwd = resolveWorkdir(input, ctx);
    const timeoutMs = resolveTimeout(input, ctx);

    await checkPermissions(input.command, ctx);

    if (input.background) {
      const jobId = jobs.start(`cd ${quote(cwd)} && ${input.command}`);
      return { text: `Started background job ${jobId}: ${input.description}` };
    }

    const spec = shellSpec();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([spec.file, ...spec.args, input.command], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
        env: process.env as Record<string, string>,
        signal: ctx.signal,
      });
    } catch (err) {
      throw new ArgoError(
        Codes.ToolFailed,
        `shell: failed to spawn ${spec.file}: ${(err as Error).message}`,
        err,
      );
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        /* process already exited */
      }
    }, timeoutMs);

    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      [stdout, stderr] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      ]);
      exitCode = await proc.exited;
    } finally {
      clearTimeout(timer);
    }

    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, 'shell: aborted');
    }

    const body = formatOutput(stdout, stderr, exitCode);
    const text = timedOut ? `${body}\n[timed out after ${timeoutMs}ms]`.trim() : body;

    if (text.length > SPILL_BYTES) return spill(text, ctx);
    return { text };
  },
};

export default shellTool;
