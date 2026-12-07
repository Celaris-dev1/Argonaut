export class ArgoError extends Error {
  constructor(public code: string, message: string, public override cause?: unknown) {
    super(message);
    this.name = 'ArgoError';
  }

  toJSON(opts?: { includeStack?: boolean }): ErrorEventJson {
    return errorToJson(this, opts);
  }
}

export const Codes = {
  ConfigInvalid: 'config.invalid',
  ProviderHttp: 'provider.http',
  ProviderStreamCut: 'provider.stream_cut',
  ProviderAuth: 'provider.auth',
  PermissionDenied: 'permission.denied',
  BudgetExceeded: 'budget.exceeded',
  TurnLimit: 'turn_limit.exceeded',
  ToolFailed: 'tool.failed',
  StaleFile: 'tool.stale_file',
  Abort: 'abort',
} as const;

/** Stream-json error event shape (§8). */
export interface ErrorEventJson {
  type: 'system';
  subtype: 'error';
  code: string;
  message: string;
  cause?: unknown;
  stack?: string;
}

/** Structural check so cross-realm/serialized errors still count. */
export function isArgoError(value: unknown): value is ArgoError {
  if (value instanceof ArgoError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.name === 'ArgoError' && typeof v.code === 'string' && typeof v.message === 'string';
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? String(value);
  } catch {
    return String(value);
  }
}

function serializeCause(cause: unknown): unknown {
  if (cause === undefined) return undefined;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const out: Record<string, unknown> = { name: cause.name, message: cause.message };
    if (code !== undefined) out.code = code;
    return out;
  }
  if (typeof cause === 'bigint') return cause.toString();
  if (cause === null || typeof cause !== 'object') return cause;
  try {
    JSON.stringify(cause);
    return cause;
  } catch {
    return safeStringify(cause);
  }
}

/** Serialize any thrown value into a stream-json error event (§8). */
export function errorToJson(err: unknown, opts?: { includeStack?: boolean }): ErrorEventJson {
  const base: ErrorEventJson = { type: 'system', subtype: 'error', code: 'error.unknown', message: '' };
  if (isArgoError(err)) {
    base.code = err.code;
    base.message = err.message;
    const cause = serializeCause(err.cause);
    if (cause !== undefined) base.cause = cause;
  } else if (err instanceof Error) {
    base.message = err.message;
  } else if (typeof err === 'string') {
    base.message = err;
  } else {
    base.message = safeStringify(err);
  }
  if (opts?.includeStack && err instanceof Error && err.stack) base.stack = err.stack;
  return base;
}

/** §8 exit codes: 0 success, 1 generic, 2 config, 3 permission, 143 abort. */
export function exitCodeFor(err: unknown): number {
  if (!isArgoError(err)) return 1;
  switch (err.code) {
    case Codes.Abort:
      return 143;
    case Codes.ConfigInvalid:
      return 2;
    case Codes.PermissionDenied:
      return 3;
    default:
      return 1;
  }
}
