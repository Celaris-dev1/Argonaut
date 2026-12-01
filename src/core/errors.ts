/**
 * Argonaut error primitives.
 *
 * Every module-level failure in Argonaut is expressed as an `ArgoError` carrying a
 * stable machine-readable `.code`. Codes are dotted, lowercase and never reused for a
 * different meaning, so they can be matched on by the CLI, the stream-json writer and
 * the doctor without string archaeology.
 *
 * This module is dependency-free on purpose: it is imported by nearly everything else.
 */

/** Stable error codes. Treat these as part of the public surface. */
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

export type ErrorCode = (typeof Codes)[keyof typeof Codes];

/** Code used when a non-ArgoError escapes into a serialization boundary. */
const UNKNOWN_CODE = 'error.unknown';

/** Shape of a stream-json error event (`{"type":"system","subtype":"error",...}`). */
export interface ErrorEventJson {
  type: 'system';
  subtype: 'error';
  code: string;
  message: string;
  cause?: unknown;
  stack?: string;
}

export interface SerializeErrorOptions {
  /** Include the stack trace (used by `--debug` / `--verbose`). Default: false. */
  includeStack?: boolean;
}

/**
 * Base class for all Argonaut errors.
 *
 * `cause` is kept as a plain property (rather than only the ES2022 `Error` option) so
 * that callers can attach arbitrary context — an HTTP response, a tool input, a
 * provider delta — without losing it through `instanceof` narrowing.
 */
export class ArgoError extends Error {
  constructor(
    public code: string,
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = 'ArgoError';
    // Keep `instanceof` working when the class is down-levelled or bundled.
    Object.setPrototypeOf(this, new.target.prototype);
    if (typeof (Error as { captureStackTrace?: unknown }).captureStackTrace === 'function') {
      (Error as unknown as { captureStackTrace(t: object, c?: Function): void }).captureStackTrace(
        this,
        new.target,
      );
    }
  }

  /** Serialize to the stream-json error event shape. */
  toJSON(opts?: SerializeErrorOptions): ErrorEventJson {
    return errorToJson(this, opts);
  }
}

/** Narrowing helper that also tolerates errors crossing a worker/process boundary. */
export function isArgoError(value: unknown): value is ArgoError {
  if (value instanceof ArgoError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { name?: unknown; code?: unknown; message?: unknown };
  return (
    candidate.name === 'ArgoError' &&
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string'
  );
}

/**
 * Convert any thrown value into a stream-json error event.
 *
 * Never throws: unserializable causes (circular references, BigInt, throwing getters)
 * are degraded to a string description so the writer can always emit a terminal event.
 */
export function errorToJson(err: unknown, opts: SerializeErrorOptions = {}): ErrorEventJson {
  const event: ErrorEventJson = {
    type: 'system',
    subtype: 'error',
    code: UNKNOWN_CODE,
    message: 'unknown error',
  };

  if (isArgoError(err)) {
    event.code = err.code;
    event.message = err.message;
    if (err.cause !== undefined) event.cause = safeCause(err.cause);
    if (opts.includeStack && typeof err.stack === 'string') event.stack = err.stack;
    return event;
  }

  if (err instanceof Error) {
    event.message = err.message || err.name || 'error';
    if (opts.includeStack && typeof err.stack === 'string') event.stack = err.stack;
    return event;
  }

  if (typeof err === 'string') {
    event.message = err;
    return event;
  }

  event.message = safeStringify(err);
  return event;
}

/**
 * Map an error to the process exit code defined by §8.
 *
 * 0 success · 1 generic failure · 2 usage/config · 3 permission denied · 143 aborted.
 */
export function exitCodeFor(err: unknown): number {
  if (!isArgoError(err)) return 1;
  switch (err.code) {
    case Codes.Abort:
      return 143;
    case Codes.PermissionDenied:
      return 3;
    case Codes.ConfigInvalid:
      return 2;
    default:
      return 1;
  }
}

/** Reduce an arbitrary cause to something JSON.stringify can always handle. */
function safeCause(cause: unknown): unknown {
  if (cause instanceof Error) {
    const out: Record<string, unknown> = { name: cause.name, message: cause.message };
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string') out.code = code;
    return out;
  }
  if (cause === null || typeof cause === 'string' || typeof cause === 'number' || typeof cause === 'boolean') {
    return cause;
  }
  if (typeof cause === 'bigint') return cause.toString();
  if (typeof cause === 'function' || typeof cause === 'symbol') return String(cause);
  if (typeof cause === 'object') {
    try {
      return JSON.parse(JSON.stringify(cause));
    } catch {
      return safeStringify(cause);
    }
  }
  return String(cause);
}

function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    try {
      return String(value);
    } catch {
      return '[unserializable]';
    }
  }
}
