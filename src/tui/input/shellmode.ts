/**
 * shell-mode — `!cmd` bang input for the TUI (§6).
 *
 * When the user submits a line beginning with `!`, the rest of the line is a
 * shell command line. It is executed through the wave-1 `shell` tool so that
 * it goes through exactly the same permission evaluation, timeout handling and
 * output-spilling path as agent-initiated commands. The captured output is
 * appended to the session as a context message (a user-role message tagged
 * with the command) so the model can see it on the next turn.
 *
 * The module is deliberately decoupled from the rest of the TUI: it takes a
 * small structural `ShellModeHost` (cwd, session id, permission engine,
 * config, bus, snapshot/session stores, an `appendContext` sink and an
 * optional `print` sink) so it can be wired by `tui/client.ts` and tested in
 * isolation with stubs.
 */

import { dirname, isAbsolute, join, resolve } from 'node:path';

import { ArgoError, Codes, isArgoError } from '../../core/errors';
import type { Message, ToolOutput } from '../../core/types';
import { newId } from '../../lib/id';
import type { PermissionEngine } from '../../permissions/engine';
import type { LoadedConfig } from '../../config/loader';
import type { EventBus } from '../../core/event-bus';
import type { Tool, ToolCtx } from '../../tools/interface';
import type { ShellInput } from '../../tools/shell';

/** Structural slice of the snapshot store (mirrors tools/interface). */
export interface SnapshotLike {
  create(
    sessionId: string,
    messageId: string,
  ): Promise<{ id: string; sessionId: string; createdAt: number; messageId: string }>;
  restore(snapshotId: string, opts: { code: boolean }): Promise<string[]>;
  list(
    sessionId: string,
  ): Array<{ id: string; sessionId: string; createdAt: number; messageId: string }>;
}

/** Structural slice of the session store (mirrors tools/interface). */
export interface SessionsLike {
  appendMessage(msg: Message): Promise<void>;
  [key: string]: unknown;
}

/** Everything shell mode needs from its host. */
export interface ShellModeHost {
  /** Project directory the command runs in. */
  cwd: string;
  sessionId: string;
  permissions: PermissionEngine;
  config: LoadedConfig;
  bus: EventBus;
  snapshot: SnapshotLike;
  sessions: SessionsLike;
  /** Receives the context message built from the command output. */
  appendContext(message: Message): void;
  /** Optional UI sink for human-visible status lines. */
  print?(text: string): void;
  /** Abort signal for the run (defaults to a never-aborting signal). */
  signal?: AbortSignal;
}

/** Result of one `!cmd` execution. */
export interface ShellRunResult {
  command: string;
  output: string;
  truncated: boolean;
  spilledToFile?: string;
  /** Present when the command was blocked or failed. */
  error?: { code: string; message: string };
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
}

const BANG = '!';

/** True when `text` is a shell-mode submission (`!cmd`, `!!cmd`, or bare `!`). */
export function isShellCommand(text: string): boolean {
  return typeof text === 'string' && text.startsWith(BANG);
}

/**
 * Extract the command line from a shell-mode submission.
 * `!cmd` → `cmd`; a bare `!` yields the empty string (an error at run time).
 * A leading `!` inside the command is preserved (`!!foo` → `!foo`), matching
 * the usual bang-escape convention.
 */
export function extractCommand(text: string): string {
  if (!isShellCommand(text)) return '';
  const rest = text.slice(1);
  if (rest.startsWith(BANG)) return rest.slice(1).trim();
  return rest.trim();
}

/** Build the context message text for a completed (or failed) run. */
export function formatContextMessage(command: string, result: ShellRunResult): string {
  const lines: string[] = [];
  lines.push(`[shell] $ ${command}`);
  if (result.error) {
    lines.push(`[error:${result.error.code}] ${result.error.message}`);
    return lines.join('\n');
  }
  if (result.output.trim().length > 0) lines.push(result.output.replace(/\s+$/, ''));
  else lines.push('[no output]');
  if (result.truncated && result.spilledToFile) {
    lines.push(`[output truncated; full output at ${result.spilledToFile}]`);
  }
  return lines.join('\n');
}

/** Assemble a minimal `ToolCtx` for a direct tool invocation from the TUI. */
export function buildShellToolCtx(host: ShellModeHost): ToolCtx {
  const signal = host.signal ?? new AbortController().signal;
  return {
    sessionId: host.sessionId,
    cwd: host.cwd,
    signal,
    permissions: host.permissions,
    config: host.config,
    bus: host.bus,
    snapshot: host.snapshot as unknown as ToolCtx['snapshot'],
    sessions: host.sessions as unknown as ToolCtx['sessions'],
  };
}

/**
 * Shell mode: parse `!` submissions, run them through the wave-1 shell tool
 * and append the output as session context.
 */
export class ShellMode {
  private readonly host: ShellModeHost;
  private readonly shell: Tool<ShellInput>;
  /** Most recent commands, newest last (for the TUI's own history). */
  private readonly history: string[] = [];

  constructor(host: ShellModeHost, shell?: Tool<ShellInput>) {
    this.host = host;
    if (shell !== undefined) {
      this.shell = shell;
    } else {
      // Lazy dynamic import keeps the module usable before the tool registry
      // is populated and avoids a static cycle through tools/index.
      throw new ArgoError(Codes.ToolFailed, 'shellmode: shell tool is required');
    }
  }

  /** Commands submitted this session, oldest first. */
  commands(): string[] {
    return [...this.history];
  }

  /**
   * Handle a submitted input line. Returns `false` when the line is not a
   * shell command (the caller should fall through to normal submission).
   */
  handles(text: string): boolean {
    return isShellCommand(text);
  }

  /**
   * Run a `!cmd` submission end-to-end: permission check (via the shell tool),
   * execution, context message append. Resolves with the run result; never
   * throws for command failures — those are reported in `result.error`.
   */
  async run(text: string): Promise<ShellRunResult> {
    const command = extractCommand(text);
    if (command === '') {
      const result: ShellRunResult = {
        command: '',
        output: '',
        truncated: false,
        durationMs: 0,
        error: { code: Codes.ToolFailed, message: 'shell mode: empty command' },
      };
      this.host.print?.('shell mode: empty command');
      const message = this.contextMessage('', result);
      try {
        await this.host.sessions.appendMessage(message);
      } catch {
        /* persistence is best-effort */
      }
      this.host.appendContext(message);
      return result;
    }

    this.history.push(command);
    this.host.print?.(`$ ${command}`);

    const started = Date.now();
    let output = '';
    let truncated = false;
    let spilledToFile: string | undefined;
    let error: ShellRunResult['error'];

    try {
      const out: ToolOutput = await this.shell.execute(
        { command, description: `User shell command: ${command}` },
        buildShellToolCtx(this.host),
      );
      output = out.text;
      truncated = out.truncated === true;
      spilledToFile = out.spilledToFile;
    } catch (err) {
      const code = isArgoError(err) ? err.code : Codes.ToolFailed;
      const message = err instanceof Error ? err.message : String(err);
      error = { code, message };
      this.host.print?.(`shell: ${message}`);
    }

    const result: ShellRunResult = {
      command,
      output,
      truncated,
      spilledToFile,
      error,
      durationMs: Date.now() - started,
    };

    const message = this.contextMessage(command, result);
    try {
      await this.host.sessions.appendMessage(message);
    } catch {
      /* persistence is best-effort; the context still reaches the model */
    }
    this.host.appendContext(message);
    return result;
  }

  /** Build (but do not persist) the context message for a run. */
  contextMessage(command: string, result: ShellRunResult): Message {
    return {
      id: newId('msg'),
      sessionId: this.host.sessionId,
      role: 'user',
      parts: [{ type: 'text', text: formatContextMessage(command, result) }],
      createdAt: Date.now(),
    };
  }
}

/**
 * Convenience factory used by `tui/client.ts`: creates a `ShellMode` wired to
 * the real wave-1 shell tool.
 */
export async function createShellMode(host: ShellModeHost): Promise<ShellMode> {
  const mod = await import('../../tools/shell');
  return new ShellMode(host, mod.shellTool as Tool<ShellInput>);
}

/** Resolve a workdir argument the same way the shell tool does. */
export function resolveWorkdir(cwd: string, workdir?: string): string {
  if (!workdir) return cwd;
  return isAbsolute(workdir) ? workdir : resolve(cwd, workdir);
}

/** Default spill directory for shell output, relative to the project root. */
export function spillDir(cwd: string): string {
  return join(cwd, '.argonaut', 'shell-output');
}

/** Directory containing a path (used when reporting spill locations). */
export function dirOf(p: string): string {
  return dirname(p);
}
