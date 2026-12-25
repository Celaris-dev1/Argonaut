/**
 * hooks — the user's own commands, run at fixed points of a turn.
 *
 * The protocol is Claude Code's, so existing hooks carry over: the command gets a JSON
 * event on stdin; exit code 2 blocks, with stderr as the reason; exit code 0 may print
 * JSON (`decision: "block"`, or `hookSpecificOutput` with `permissionDecision: "deny"`
 * or `additionalContext`). Any other failure is reported and otherwise ignored, so a
 * broken hook never stops the agent.
 *
 * A hook can refuse a call but not approve one: permissions are decided elsewhere.
 */
import type { HookEvent, HooksConfig } from '../config/extensions.ts';
import { runProcess } from '../lib/process.ts';

export interface HookResult {
  /** Why the action must not happen, when a hook refused it. */
  block?: string;
  /** Text a hook wants the model to see. */
  context: string[];
  /** Hooks that failed without a decision. */
  problems: string[];
}

const DEFAULT_TIMEOUT_S = 60;
const MAX_OUTPUT_BYTES = 64 * 1024;

/** Names the same tools have in Claude Code, so its matchers keep working. */
const CLAUDE_NAMES: Record<string, string> = {
  shell: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'MultiEdit',
  glob: 'Glob',
  grep: 'Grep',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  todo: 'TodoWrite',
  subagent: 'Task',
};

function matches(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  const names = [tool, CLAUDE_NAMES[tool]].filter((n): n is string => n !== undefined);
  const re = new RegExp(`^(?:${matcher})$`);
  return names.some((name) => re.test(name));
}

function asObject(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export class Hooks {
  constructor(
    private readonly config: HooksConfig | undefined,
    private readonly cwd: string,
    private readonly sessionId: string,
  ) {}

  has(event: HookEvent): boolean {
    return (this.config?.[event]?.length ?? 0) > 0;
  }

  /** Run every matching hook, in order, stopping at the first that blocks. */
  async run(event: HookEvent, payload: Record<string, unknown> = {}, signal?: AbortSignal): Promise<HookResult> {
    const result: HookResult = { context: [], problems: [] };
    const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '';
    const input = JSON.stringify({ session_id: this.sessionId, cwd: this.cwd, hook_event_name: event, ...payload });

    for (const entry of this.config?.[event] ?? []) {
      if (tool !== '' && !matches(entry.matcher, tool)) continue;
      for (const hook of entry.hooks) {
        await this.one(event, hook.command, hook.timeout ?? DEFAULT_TIMEOUT_S, input, result, signal);
        if (result.block !== undefined) return result;
      }
    }
    return result;
  }

  private async one(
    event: HookEvent,
    command: string,
    timeoutS: number,
    input: string,
    result: HookResult,
    signal?: AbortSignal,
  ): Promise<void> {
    let run;
    try {
      run = await runProcess({
        file: process.platform === 'win32' ? 'cmd.exe' : 'sh',
        args: process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command],
        cwd: this.cwd,
        env: { ...process.env, ARGONAUT_PROJECT_DIR: this.cwd, CLAUDE_PROJECT_DIR: this.cwd },
        input,
        signal,
        timeoutMs: timeoutS * 1000,
        maxBytes: MAX_OUTPUT_BYTES,
      });
    } catch (err) {
      result.problems.push(`${event} hook could not run: ${(err as Error).message}`);
      return;
    }
    if (run.aborted) return;
    if (run.timedOut) {
      result.problems.push(`${event} hook timed out after ${timeoutS}s: ${command}`);
      return;
    }
    if (run.exitCode === 2) {
      result.block = run.stderr.trim() || run.stdout.trim() || 'blocked by a hook';
      return;
    }
    if (run.exitCode !== 0) {
      result.problems.push(`${event} hook exited with ${run.exitCode}: ${run.stderr.trim() || command}`);
      return;
    }

    const text = run.stdout.trim();
    if (text === '') return;
    let reply: Record<string, unknown>;
    try {
      reply = asObject(JSON.parse(text));
    } catch {
      // Plain text is context for the events that can use it.
      if (event === 'UserPromptSubmit' || event === 'SessionStart') result.context.push(text);
      return;
    }
    const specific = asObject(reply.hookSpecificOutput);
    if (typeof specific.additionalContext === 'string') result.context.push(specific.additionalContext);
    const reason = specific.permissionDecisionReason ?? reply.reason ?? reply.stopReason;
    if (reply.decision === 'block' || specific.permissionDecision === 'deny' || reply.continue === false) {
      result.block = typeof reason === 'string' && reason !== '' ? reason : 'blocked by a hook';
    }
  }
}
