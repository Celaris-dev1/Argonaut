import type { PermissionMode } from '../core/types';
import type { Tool } from '../tools/interface';

/**
 * Canonical ordering of permission modes, from most restrictive to most
 * permissive. Shift+Tab cycles through this list in order and wraps around.
 */
export const MODE_ORDER: PermissionMode[] = [
  'ask',
  'accept-edits',
  'plan',
  'dont-ask',
  'yolo',
];

/**
 * Tools that mutate files on disk. In `accept-edits` mode these are
 * auto-approved; everything else still defers to the rule engine.
 */
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'multiedit', 'patch']);

function isWriteTool(tool: Tool): boolean {
  if (tool.isReadOnly === true) return false;
  return WRITE_TOOL_NAMES.has(tool.name);
}

function invalidMode(mode: string): Error {
  const err = new Error(`invalid permission mode: ${mode}`) as Error & {
    code: string;
  };
  err.code = 'config.invalid';
  return err;
}

/**
 * Tracks the active permission mode for a session and supports cycling
 * (Shift+Tab) as well as explicit assignment.
 */
export class ModeState {
  current: PermissionMode;

  constructor(initial: PermissionMode = 'ask') {
    if (!MODE_ORDER.includes(initial)) throw invalidMode(initial);
    this.current = initial;
  }

  /** Advance to the next mode in MODE_ORDER, wrapping around. */
  cycle(): PermissionMode {
    const idx = MODE_ORDER.indexOf(this.current);
    const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length] as PermissionMode;
    this.current = next;
    return next;
  }

  /** Set the mode explicitly. Throws on an unknown mode. */
  set(mode: PermissionMode): void {
    if (!MODE_ORDER.includes(mode)) throw invalidMode(mode);
    this.current = mode;
  }
}

/**
 * Compute the mode-level effect for a tool invocation.
 *
 * Returns:
 *  - `'allow'` / `'deny'` when the mode fully decides the outcome,
 *  - `null` when the mode imposes no opinion and the rule engine should
 *    resolve the decision (defaulting to `ask`).
 *
 * Semantics per §3:
 *  - `ask`          → defer to rules (null)
 *  - `accept-edits` → file-write tools allowed, everything else deferred
 *  - `plan`         → read-only tools allowed, all writes denied
 *  - `dont-ask`     → defer to rules; the headless prompter rejects any ask
 *  - `yolo`         → allow everything (protected paths still enforced by
 *                     the engine, which has the resolved path)
 */
export function modeEffect(
  mode: PermissionMode,
  tool: Tool,
): 'allow' | 'ask' | 'deny' | null {
  const readOnly = tool.isReadOnly === true;

  switch (mode) {
    case 'ask':
      return null;
    case 'accept-edits':
      return isWriteTool(tool) ? 'allow' : null;
    case 'plan':
      return readOnly ? 'allow' : 'deny';
    case 'dont-ask':
      return null;
    case 'yolo':
      return 'allow';
    default:
      return null;
  }
}
