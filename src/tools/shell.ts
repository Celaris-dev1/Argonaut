/**
 * Shell tool — runs a command in bash/zsh/sh (PowerShell on Windows).
 *
 * Contract (§2):
 *   input:  { command, workdir?, timeout?, background?, description? }
 *   output: ToolOutput { text, spilledToFile? }
 *
 * Behaviour:
 *  - `description` is required (it is what the user sees in the UI).
 *  - timeout defaults to 2 min, capped at 10 min (config `shell.*` may lower
 *    the defaults but never raise the hard cap).
 *  - output larger than 50 KiB is spilled to a file and the head is returned.
 *  - `background: true` hands the command to the background JobRegistry and
 *    returns the job id immediately.
 *  - permissions are evaluated per parsed sub-command via the shell-parser
 *    before anything is spawned.
 */

import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';
import { parseShell, evaluable } from '../permissions/shell-parser';
import { buildPattern } from '../permissions/engine';
import { jobRegistry } from './background-jobs';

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

/** Pick the shell binary for the current platform. */
function shellSpec(): ShellSpec {
  if (process.platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] };
  }
  // Prefer bash when available; fall back to sh. We never rely on the user's
  // interactive rc files so behaviour stays deterministic.
  return { file: 'bash', args: ['-c'] };
}

function resolveTimeout(input: ShellInput, ctx: ToolCtx): number {
  const cfg = ctx.config?.config?.shell ?? {};
  const configuredDefault = cfg.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const configuredMax = Math.min(cfg.maxTimeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS);

  const requested = input.timeout ?? configuredDefault;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new ArgoError(Codes.ToolFailed, `invalid timeout: ${String(input.timeout)}`);
  }
  return Math.min(requested, configuredMax);
}

function resolveWorkdir(input: ShellInput, ctx: ToolCtx): string {
  if (!input.workdir) return ctx.cwd;
  const path = require('node:path') as typeof import('node:path');
  return path.isAbsolute(input.workdir) ? input.workdir : path.resolve(ctx.cwd, input.workdir);
}

/**
 * Ask the permission engine about every sub-command in the pipeline. A single
 * deny aborts the whole invocation; an `ask` is surfaced through the engine's
 * prompter (the engine itself owns the prompt loop, we only consume the
 * decision it hands back).
 */
async function checkPermissions(command: string, ctx: ToolCtx): Promise<void> {
  const parsed = parseShell(command);
  const evaluableCmd = evaluable(command);

  for (const sub of parsed) {
    const target = sub.argv.join(' ');
    const decision = ctx.permissions.check('shell', target, {
      mode: ctx.config?.config?.mode ?? 'ask',
      toolName: 'shell',
    });

    if (decision.effect === 'deny') {
      throw new ArgoError(
        Codes.PermissionDenied,
        `permission denied for shell(${buildPattern('shell', target)})`,
      );
    }

    if (decision.effect === 'ask') {
      const reply = await ctx.permissions.prompt({
        id: `prm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        action: 'shell',
        pattern: buildPattern('shell', target),
        detail: { command, argv: sub.argv, env: sub.env },
        sessionId: ctx.sessionId,
      });
      if (reply === 'reject') {
        throw new ArgoError(
          Codes.PermissionDenied,
          `permission rejected for shell(${buildPattern('shell', target)})`,
        );
      }
    }
  }

  // Non-evaluable commands (eval/source) cannot be statically inspected, so a
  // deny rule anywhere in the config applies to the whole invocation.
  if (!evaluableCmd) {
    const decision = ctx.permissions.check('shell', command, {
      mode: ctx.config?.config?.mode ?? 'ask',
      toolName: 'shell',
    });
    if (decision.effect === 'deny') {
      throw new ArgoError(Codes.PermissionDenied, 'permission denied for non-evaluable shell command');
    }
  }
}

/** Spill oversized output to a file under the session's data dir. */
async function spill(text: string, ctx: ToolCtx): Promise<ToolOutput> {
  const path = require('node:path') as typeof import('node:path');
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');

  const dir = path.join(ctx.cwd, '.argonaut', 'shell-output');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `shell_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.log`);
  await fs.writeFile(file, text, 'utf8');

  const head = text.slice(0, SPILL_HEAD_BYTES);
  return {
    text: `${head}\n\n[output truncated: ${text.length} bytes total, full output at ${file}]`,
    spilledToFile: file,
    truncated: true,
  };
}

function formatOutput(stdout: string, stderr: string, exitCode: number): string {
  const parts: string[] = [];
  if (stdout.length > 0) parts.push(stdout.replace(/\s+$/, ''));
  if (stderr.length > 0) parts.push(`[stderr]\n${stderr.replace(/\s+$/, '')}`);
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
      workdir: { type: 'string', description: 'Working directory, relative to the project root.' },
      timeout: { type: 'number', description: 'Timeout in milliseconds (default 120000, max 600000).' },
      background: { type: 'boolean', description: 'Run in the background and return a job id.' },
      description: { type: 'string', description: 'Short human-readable description of the command.' },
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
      const jobId = jobRegistry.start(input.command, { cwd, timeoutMs, sessionId: ctx.sessionId });
      return { text: `Started background job ${jobId}: ${input.description}` };
    }

    const spec = shellSpec();
    const proc = Bun.spawn([spec.file, ...spec.args, input.command], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
      env: { ...process.env, ...(ctx.config?.config?.shell ? {} : {}) },
      signal: ctx.signal,
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }, timeoutMs);

    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      exitCode = await proc.exited;
    } finally {
      clearTimeout(timer);
    }

    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, 'shell: aborted');
    }

    if (timedOut) {
      const body = formatOutput(stdout, stderr, exitCode);
      const text = `${body}\n[timed out after ${timeoutMs}ms]`.trim();
      return text.length > SPILL_BYTES ? spill(text, ctx) : { text };
    }

    const text = formatOutput(stdout, stderr, exitCode);
    if (text.length > SPILL_BYTES) return spill(text, ctx);
    return { text };
  },
};

export default shellTool;
