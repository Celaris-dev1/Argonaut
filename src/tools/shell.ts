/**
 * Shell tool — runs a command in bash/zsh/sh (on Windows: Git's bash, or PowerShell without it).
 *
 * Contract (§2):
 *   input:  { command, workdir?, timeout?, background? }
 *   output: ToolOutput { text, spilledToFile? }
 *
 * Behaviour:
 *  - the interface shows the command itself, so the model is not asked to describe it.
 *  - timeout defaults to 2 min, hard-capped at 10 min. Config `shell.*` may
 *    lower either bound but can never raise the hard cap.
 *  - output larger than 50 KiB is saved to a file in the data directory; its start and
 *    its end are returned inline, because errors and summaries tend to come last.
 *  - a timeout or interrupt stops everything the command started.
 *  - `background: true` hands the command to the background JobRegistry and
 *    returns the job id immediately.
 *  - permissions are evaluated per parsed sub-command via the shell-parser
 *    before anything is spawned, so `git status && rm -rf x` is checked twice.
 */

import { isAbsolute, resolve as resolvePath } from 'node:path';

import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';
import { parseShell, evaluable } from '../permissions/shell-parser';
import { buildPattern } from '../permissions/engine';
import { defaultJobRegistry } from './background-jobs';
import { newOutputFile } from './output-dir';
import { runProcess } from '../lib/process';
import type { RunResult } from '../lib/process';
import { shellSpec } from '../lib/shell';

/** Hard ceiling for a foreground command, regardless of config. */
export const MAX_TIMEOUT_MS = 10 * 60 * 1000;
/** Default when neither the caller nor config specifies one. */
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
/** Output above this many bytes is spilled to disk. */
export const SPILL_BYTES = 50 * 1024;
/** How much of a spilled output is echoed back inline, from each end. */
const SPILL_HEAD_CHARS = 6 * 1024;
const SPILL_TAIL_CHARS = 14 * 1024;
/** Live output is reported at most this often. */
const PROGRESS_MS = 250;
const PROGRESS_LINES = 5;
/** A command that does nothing for this long goes on in the background, instead of holding up the turn until its timeout. */
export const IDLE_MS = 60 * 1000;

/** ToolCtx with a shorter wait, for tests. */
export type IdleToolCtx = ToolCtx & { idleMs?: number };

/** Keep tools that would wait for a person from blocking. The user's own settings win. */
const NON_INTERACTIVE = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };

export interface ShellInput {
  command: string;
  workdir?: string;
  timeout?: number;
  background?: boolean;
  description?: string;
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

/**
 * Ask the permission engine about every sub-command in the pipeline.
 *
 * A single `deny` aborts the whole invocation. An `ask` is delegated to the
 * engine's prompter when one is exposed; otherwise it is treated as approved,
 * because the agent loop has already obtained approval for the tool call as a
 * whole before invoking us.
 */
async function checkPermissions(command: string, cwd: string, ctx: ToolCtx): Promise<void> {
  const mode = ctx.mode ?? ctx.config?.config?.mode ?? 'ask';
  // Looking at the project is fine in every mode, unless a rule says otherwise.
  const looking = cwd === ctx.cwd && ctx.permissions.isLookingCommand?.(command) === true;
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
    if (looking && decision.matchedRule === undefined) continue;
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

/** The start and end of output that was too long to return whole. */
function abridge(run: RunResult): ToolOutput {
  const head = run.head.slice(0, SPILL_HEAD_CHARS);
  const tail = run.tail.slice(-SPILL_TAIL_CHARS);
  const where = run.spilledToFile ? `; full output at ${run.spilledToFile}` : '';
  const text = `${head}\n\n[output truncated: ${run.totalBytes} bytes in total${where}]\n\n${tail.trimEnd()}`;
  const output: ToolOutput = { text, truncated: true };
  if (run.spilledToFile) output.spilledToFile = run.spilledToFile;
  return output;
}

function formatOutput(run: RunResult): string {
  const parts: string[] = [];
  const out = run.stdout.trimEnd();
  const err = run.stderr.trimEnd();
  if (out.length > 0) parts.push(out);
  if (err.length > 0) parts.push(`[stderr]\n${err}`);
  return parts.join('\n');
}

/** How the command ended, when that is not simply success. */
function statusLines(run: RunResult, timeoutMs: number): string[] {
  if (run.timedOut) {
    return [`[timed out after ${timeoutMs}ms; everything it started was stopped. Use a longer timeout, or background: true]`];
  }
  const out: string[] = [];
  if (run.givenAway) return out;
  if (run.exitCode !== null && run.exitCode !== 0) out.push(`[exit code: ${run.exitCode}]`);
  if (run.exitCode === null && run.signal) out.push(`[killed by ${run.signal}]`);
  if (run.detached) {
    out.push('[a process it started is still running; its further output is not captured. Use background: true to keep it]');
  }
  return out;
}

/** Report the last few lines of output while the command runs. */
function progressReporter(ctx: ToolCtx): ((chunk: string) => void) | undefined {
  if (!ctx.emitProgress) return undefined;
  let recent = '';
  let last = 0;
  return (chunk) => {
    recent = (recent + chunk).slice(-4_000);
    const now = Date.now();
    if (now - last < PROGRESS_MS) return;
    last = now;
    ctx.emitProgress!(recent.trimEnd().split('\n').slice(-PROGRESS_LINES).join('\n'));
  };
}

export const shellTool: Tool<ShellInput> = {
  name: 'shell',
  description:
    `Run a ${shellSpec().name} command. Use for builds, tests, git and other CLI work. ` +
    'It cannot answer prompts, so pass flags such as --yes. Use background: true for servers and watchers.',
  isReadOnly: false,
  concurrencySafe: false,
  schema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to execute.' },
      workdir: {
        type: 'string',
        description: 'Where to run it. Leave out for the project root, which is the default.',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds (default 120000, max 600000).',
      },
      background: {
        type: 'boolean',
        description: 'Run in the background and return a job id immediately.',
      },
    },
    required: ['command'],
    additionalProperties: false,
  },

  async execute(input: ShellInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (typeof input?.command !== 'string' || input.command.trim() === '') {
      throw new ArgoError(Codes.ToolFailed, 'shell: `command` is required');
    }

    const cwd = resolveWorkdir(input, ctx);
    const timeoutMs = resolveTimeout(input, ctx);

    await checkPermissions(input.command, cwd, ctx);

    if (input.background) {
      const jobId = defaultJobRegistry.start(input.command, { cwd });
      return {
        text: `Started background job ${jobId}: ${input.command}\nRead its output with task_output and stop it with task_stop.`,
      };
    }

    const spec = shellSpec();
    const started = Date.now();
    let jobId: string | undefined;
    let run: RunResult;
    try {
      run = await runProcess({
        file: spec.file,
        args: [...spec.args, input.command],
        cwd,
        env: { ...NON_INTERACTIVE, ...process.env },
        signal: ctx.signal,
        timeoutMs,
        maxBytes: SPILL_BYTES,
        spillTo: () => newOutputFile('shell'),
        onOutput: progressReporter(ctx),
        idle: {
          ms: (ctx as IdleToolCtx).idleMs ?? IDLE_MS,
          take: (child, output) => {
            jobId = defaultJobRegistry.adopt(child, input.command, {
              cwd,
              output,
              maxDurationMs: Math.max(1, timeoutMs - (Date.now() - started)),
            });
          },
        },
      });
    } catch (err) {
      const reason = (err as Error).message;
      throw new ArgoError(Codes.ToolFailed, `shell: failed to run ${spec.file} in ${cwd}: ${reason}`, err);
    }

    if (run.aborted) throw new ArgoError(Codes.Abort, 'shell: aborted');

    const status = [
      ...statusLines(run, timeoutMs),
      ...(jobId === undefined ? [] : [
        `[idle: no output and no processor time used for a while, so it may be stuck. It still runs as background job ${jobId}, up to its timeout. ` +
          'If it only waits for something slow, use task_output with wait: true. Otherwise task_stop it]',
      ]),
    ].join('\n');
    if (run.truncated) {
      const output = abridge(run);
      return status === '' ? output : { ...output, text: `${output.text}\n${status}` };
    }
    return { text: [formatOutput(run), status].filter((s) => s !== '').join('\n') || '[no output]' };
  },
};

export default shellTool;
