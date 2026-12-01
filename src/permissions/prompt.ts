import type { PermissionMode } from '../core/types';
import type { PermissionRequest, PermissionReply } from './engine';

/**
 * Asks the user (or an automated stand-in) how to resolve a permission request.
 *
 * Implementations must always resolve — never throw — so the agent loop can
 * treat a failed prompt as a rejection rather than a crash.
 */
export interface Prompter {
  ask(req: PermissionRequest): Promise<PermissionReply>;
}

/**
 * Non-interactive prompter used by headless runs.
 *
 * There is nobody to answer, so the answer is derived from the permission mode:
 *
 * - `ask` / `accept-edits` / `yolo` → `'once'` (proceed, do not persist a rule)
 * - `dont-ask` / `plan`             → `'reject'` (skip the tool call)
 *
 * Every rejection is recorded in {@link HeadlessPrompter.denials} so the CLI can
 * surface it in the final result and exit with code 2 when the run was blocked
 * by permissions.
 */
export class HeadlessPrompter implements Prompter {
  /** Requests that were answered with `'reject'`, in the order they occurred. */
  readonly denials: PermissionRequest[] = [];

  private mode: PermissionMode;

  constructor(mode: PermissionMode) {
    this.mode = mode;
  }

  /** The mode currently driving answers. */
  get currentMode(): PermissionMode {
    return this.mode;
  }

  /** Switch modes mid-session (e.g. after `plan_exit`). */
  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  /** Number of recorded denials. */
  get denialCount(): number {
    return this.denials.length;
  }

  /** Forget recorded denials (used between turns when the caller wants a fresh tally). */
  reset(): void {
    this.denials.length = 0;
  }

  async ask(req: PermissionRequest): Promise<PermissionReply> {
    const reply = this.decide();
    if (reply === 'reject') this.denials.push(req);
    return reply;
  }

  private decide(): PermissionReply {
    switch (this.mode) {
      case 'dont-ask':
      case 'plan':
        return 'reject';
      case 'ask':
      case 'accept-edits':
      case 'yolo':
        return 'once';
      default:
        // Unknown mode at runtime: be permissive, matching the "otherwise" rule.
        return 'once';
    }
  }
}
