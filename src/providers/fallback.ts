/**
 * provider-fallback — resilient streaming across a model chain.
 *
 * `streamWithFallback` walks a resolved model chain (primary first, then the
 * `--fallback-model` entries). Each provider gets a bounded number of retries with
 * exponential backoff; only transient failures (HTTP 429, HTTP 5xx, and streams that
 * die before their terminal event) are retried. Everything else — auth failures,
 * malformed requests — moves straight on to the next provider in the chain.
 *
 * Two invariants make retries safe for the agent loop:
 *
 *  1. **Tool calls are atomic.** `tool_call_*` deltas are buffered per call id and only
 *     forwarded once the call is complete. A stream that is cut mid-tool-call therefore
 *     never leaks a half-parsed argument object to the loop; the retry simply re-streams
 *     the call from the beginning. A call already delivered by an earlier attempt is
 *     suppressed, so the loop sees each call exactly once.
 *  2. **Text is de-duplicated.** Text and reasoning deltas are forwarded immediately so
 *     the UI keeps streaming, but a retry suppresses the prefix that was already
 *     delivered. A deterministic provider replays the same prefix, so the consumer sees
 *     each character exactly once. The same suppression carries across a hand-off to the
 *     next provider in the chain, so a fallback that replays the prefix does not
 *     duplicate it.
 *
 * Usage deltas are buffered until the attempt reaches its terminal `done`, so a stream
 * that dies after reporting usage does not report it twice.
 *
 * Aborts are honoured everywhere: before an attempt, between deltas, and while sleeping
 * between retries. An abort never triggers a retry.
 */
import { ArgoError, Codes } from '../core/errors.ts';
import type { PromptRequest, ResolvedModel, StreamDelta } from './interface.ts';

/** Tunables, mostly for tests. All optional; production uses the defaults. */
export interface FallbackOptions {
  /** Retries per provider before advancing the chain. Default 3. */
  maxRetries?: number;
  /** Backoff schedule in ms, indexed by retry number. Default [1000, 2000, 4000]. */
  backoffMs?: readonly number[];
  /** Sleep implementation; must resolve early (or reject) when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const DEFAULT_BACKOFF: readonly number[] = [1000, 2000, 4000];

/** Buffered, not-yet-flushed tool call. */
interface PendingCall {
  name?: string;
  deltas: string[];
  /** True when the call was already delivered by an earlier attempt. */
  skip: boolean;
}

/**
 * Stream `req` against `chain`, retrying transient failures and advancing the chain
 * when a provider is exhausted.
 *
 * `onRetry` fires before every retry and before every advance to the next provider,
 * with a 1-based attempt counter local to the current provider.
 */
export async function* streamWithFallback(
  chain: ResolvedModel[],
  req: PromptRequest,
  onRetry: (attempt: number, err: unknown) => void,
  options: FallbackOptions = {},
): AsyncIterable<StreamDelta> {
  if (chain.length === 0) {
    throw new ArgoError(Codes.ProviderHttp, 'fallback chain is empty');
  }

  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF;
  const sleep = options.sleep ?? sleepAbortable;

  throwIfAborted(req.signal);

  let lastError: unknown;

  // Resume state shared across the whole chain: a retry (or a fallback provider that
  // replays the same prefix) must not duplicate output the consumer already received.
  let emittedText = 0;
  let emittedReasoning = 0;
  let skipText = 0;
  let skipReasoning = 0;
  const delivered = new Set<string>();

  for (let index = 0; index < chain.length; index++) {
    const target = chain[index]!;
    const attemptReq = retarget(req, target);

    let attempt = 0;

    for (;;) {
      throwIfAborted(req.signal);

      // Re-sync: suppress the prefix the consumer already received.
      skipText = emittedText;
      skipReasoning = emittedReasoning;

      const pending = new Map<string, PendingCall>();
      const pendingUsage: StreamDelta[] = [];
      let failure: unknown;
      let finished = false;

      try {
        for await (const delta of target.provider.stream(attemptReq)) {
          if (req.signal.aborted) throw abortError();

          switch (delta.type) {
            case 'text': {
              const raw = delta.text ?? '';
              const text = consume(raw, skipText);
              skipText -= Math.min(skipText, raw.length);
              if (text.length > 0) {
                emittedText += text.length;
                yield { ...delta, text };
              }
              break;
            }

            case 'reasoning': {
              const raw = delta.text ?? '';
              const text = consume(raw, skipReasoning);
              skipReasoning -= Math.min(skipReasoning, raw.length);
              if (text.length > 0) {
                emittedReasoning += text.length;
                yield { ...delta, text };
              }
              break;
            }

            case 'tool_call_start': {
              const id = delta.callId ?? '';
              pending.set(id, { name: delta.name, deltas: [], skip: delivered.has(id) });
              break;
            }

            case 'tool_call_delta': {
              const id = delta.callId ?? '';
              let call = pending.get(id);
              if (!call) {
                call = { deltas: [], skip: delivered.has(id) };
                pending.set(id, call);
              }
              if (!call.skip) call.deltas.push(delta.inputDelta ?? '');
              break;
            }

            case 'tool_call_end': {
              const id = delta.callId ?? '';
              const call = pending.get(id);
              pending.delete(id);
              if (call?.skip) {
                delivered.add(id);
                break;
              }
              yield* flushCall(id, call ?? { deltas: [], skip: false }, delta.name);
              delivered.add(id);
              break;
            }

            case 'usage': {
              // Buffer until the attempt terminates so a cut stream does not report
              // usage twice once the retry succeeds.
              pendingUsage.push(delta);
              break;
            }

            case 'done': {
              for (const [id, call] of pending) {
                if (call.skip) continue;
                yield* flushCall(id, call, undefined);
                delivered.add(id);
              }
              pending.clear();
              for (const usage of pendingUsage) yield usage;
              yield delta;
              finished = true;
              break;
            }

            case 'error': {
              failure = errorFromDelta(delta);
              break;
            }

            default: {
              yield delta;
              break;
            }
          }

          if (finished || failure !== undefined) break;
        }
      } catch (err) {
        failure = err;
      }

      if (finished) return;

      if (failure === undefined) {
        // Stream ended without a terminal event: the connection died mid-flight.
        failure = new ArgoError(Codes.ProviderStreamCut, 'provider stream ended without a terminal event');
      }

      if (isAbort(failure) || req.signal.aborted) throw abortError();

      lastError = failure;

      const canRetry = attempt < maxRetries && isRetryable(failure);
      if (!canRetry) break;

      attempt += 1;
      onRetry(attempt, failure);
      await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0, req.signal);
      throwIfAborted(req.signal);
    }

    // Provider exhausted. Announce the hand-off to the next provider, if any.
    if (index < chain.length - 1) {
      onRetry(attempt + 1, lastError);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new ArgoError(Codes.ProviderHttp, 'all providers in the fallback chain failed', lastError);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Drop the first `skip` characters of `text`. */
function consume(text: string, skip: number): string {
  return skip > 0 ? text.slice(Math.min(skip, text.length)) : text;
}

/** Emit a buffered tool call as start → deltas → end. */
function* flushCall(id: string, call: PendingCall, fallbackName: string | undefined): Iterable<StreamDelta> {
  const name = call.name ?? fallbackName;
  yield { type: 'tool_call_start', callId: id, name };
  for (const inputDelta of call.deltas) {
    yield { type: 'tool_call_delta', callId: id, inputDelta };
  }
  yield { type: 'tool_call_end', callId: id, name };
}

/** Copy the request with the chain entry's model/variant applied. */
function retarget(req: PromptRequest, target: ResolvedModel): PromptRequest {
  const next: PromptRequest = { ...req, model: target.model.id };
  if (target.variant !== undefined) next.variant = target.variant;
  else delete next.variant;
  return next;
}

function abortError(): ArgoError {
  return new ArgoError(Codes.Abort, 'aborted');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function isAbort(err: unknown): boolean {
  if (err instanceof ArgoError) return err.code === Codes.Abort;
  if (err instanceof Error) return err.name === 'AbortError';
  return false;
}

/** HTTP status carried by an error, if any. */
function statusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const candidate = err as { status?: unknown; statusCode?: unknown; cause?: unknown };
  for (const value of [candidate.status, candidate.statusCode]) {
    if (typeof value === 'number') return value;
  }
  if (candidate.cause !== undefined && candidate.cause !== err) return statusOf(candidate.cause);
  return undefined;
}

/** Transient failures worth another attempt. */
function isRetryable(err: unknown): boolean {
  if (isAbort(err)) return false;

  if (err instanceof ArgoError) {
    switch (err.code) {
      case Codes.ProviderStreamCut:
        return true;
      case Codes.ProviderHttp: {
        const status = statusOf(err);
        return status === undefined ? true : isTransientStatus(status);
      }
      case Codes.ProviderAuth:
      case Codes.ConfigInvalid:
        return false;
      default:
        return false;
    }
  }

  const status = statusOf(err);
  if (status !== undefined) return isTransientStatus(status);

  if (err instanceof Error) {
    return /stream|cut|reset|timeout|timed out|econnreset|socket hang up|network/i.test(err.message);
  }

  return false;
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

/**
 * Build an error from an `error` delta, preserving any embedded status.
 *
 * A terminal `error` delta is not a stream cut — the provider reported the failure
 * explicitly. Classify it by the HTTP status it carries: 401/403 are auth failures
 * (never retried), other 4xx are permanent (never retried), 408/429/5xx are transient
 * (retried). An error with no recognisable status is treated as a cut stream so a
 * genuinely transient failure still gets another attempt.
 */
function errorFromDelta(delta: StreamDelta): ArgoError {
  const message = delta.error ?? 'provider reported an error';
  const match = /\b(4\d\d|5\d\d)\b/.exec(message);
  if (match) {
    const status = Number(match[1]);
    if (status === 401 || status === 403) {
      return new ArgoError(Codes.ProviderAuth, message);
    }
    const err = new ArgoError(Codes.ProviderHttp, message);
    (err as ArgoError & { status?: number }).status = status;
    return err;
  }
  return new ArgoError(Codes.ProviderStreamCut, message);
}

/** Default sleep that wakes up as soon as the signal aborts. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(abortError());
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
