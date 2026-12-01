import { describe, expect, test } from 'bun:test';
import {
  ArgoError,
  Codes,
  errorToJson,
  exitCodeFor,
  isArgoError,
  type ErrorEventJson,
} from '../src/core/errors';

describe('ArgoError', () => {
  test('carries code, message and cause', () => {
    const cause = { status: 429 };
    const err = new ArgoError(Codes.ProviderHttp, 'rate limited', cause);
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.name).toBe('ArgoError');
    expect(err.code).toBe('provider.http');
    expect(err.message).toBe('rate limited');
    expect(err.cause).toBe(cause);
  });

  test('cause is optional', () => {
    const err = new ArgoError(Codes.Abort, 'aborted');
    expect(err.cause).toBeUndefined();
    expect(err.code).toBe(Codes.Abort);
  });

  test('subclasses keep instanceof for both base and subclass', () => {
    class ToolError extends ArgoError {
      constructor(msg: string) {
        super(Codes.ToolFailed, msg);
      }
    }
    const err = new ToolError('boom');
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe(Codes.ToolFailed);
  });

  test('has a stack trace', () => {
    const err = new ArgoError(Codes.ConfigInvalid, 'bad config');
    expect(typeof err.stack).toBe('string');
    expect(err.stack!.length).toBeGreaterThan(0);
  });
});

describe('Codes', () => {
  test('matches the contract exactly', () => {
    expect(Codes).toEqual({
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
    });
  });

  test('all codes are unique', () => {
    const values = Object.values(Codes);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('isArgoError', () => {
  test('accepts ArgoError instances', () => {
    expect(isArgoError(new ArgoError(Codes.Abort, 'x'))).toBe(true);
  });

  test('accepts structurally identical objects (cross-realm)', () => {
    expect(isArgoError({ name: 'ArgoError', code: 'abort', message: 'x' })).toBe(true);
  });

  test('rejects plain errors and junk', () => {
    expect(isArgoError(new Error('nope'))).toBe(false);
    expect(isArgoError(null)).toBe(false);
    expect(isArgoError(undefined)).toBe(false);
    expect(isArgoError('abort')).toBe(false);
    expect(isArgoError({ name: 'ArgoError', code: 42, message: 'x' })).toBe(false);
  });
});

describe('errorToJson', () => {
  test('serializes an ArgoError to a stream-json error event', () => {
    const err = new ArgoError(Codes.PermissionDenied, 'denied by rule', { action: 'shell' });
    const json = errorToJson(err);
    expect(json).toEqual({
      type: 'system',
      subtype: 'error',
      code: 'permission.denied',
      message: 'denied by rule',
      cause: { action: 'shell' },
    } satisfies ErrorEventJson);
  });

  test('omits cause when absent', () => {
    const json = errorToJson(new ArgoError(Codes.Abort, 'stopped'));
    expect('cause' in json).toBe(false);
    expect(json.code).toBe('abort');
  });

  test('includes stack only when requested', () => {
    const err = new ArgoError(Codes.ToolFailed, 'failed');
    expect(errorToJson(err).stack).toBeUndefined();
    const withStack = errorToJson(err, { includeStack: true });
    expect(typeof withStack.stack).toBe('string');
  });

  test('degrades plain Error to unknown code', () => {
    const json = errorToJson(new TypeError('bad type'));
    expect(json.code).toBe('error.unknown');
    expect(json.message).toBe('bad type');
    expect(json.type).toBe('system');
    expect(json.subtype).toBe('error');
  });

  test('handles thrown strings', () => {
    const json = errorToJson('kaboom');
    expect(json.code).toBe('error.unknown');
    expect(json.message).toBe('kaboom');
  });

  test('handles thrown non-error objects', () => {
    const json = errorToJson({ weird: true });
    expect(json.code).toBe('error.unknown');
    expect(json.message).toBe('{"weird":true}');
  });

  test('survives circular causes', () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const err = new ArgoError(Codes.ProviderHttp, 'circular', circular);
    const json = errorToJson(err);
    expect(json.code).toBe('provider.http');
    expect(typeof json.cause).toBe('string');
  });

  test('survives BigInt causes', () => {
    const err = new ArgoError(Codes.BudgetExceeded, 'too much', 10n);
    const json = errorToJson(err);
    expect(json.cause).toBe('10');
  });

  test('normalizes Error causes to name/message/code', () => {
    const inner = Object.assign(new Error('inner'), { code: 'ECONNRESET' });
    const err = new ArgoError(Codes.ProviderStreamCut, 'cut', inner);
    const json = errorToJson(err);
    expect(json.cause).toEqual({ name: 'Error', message: 'inner', code: 'ECONNRESET' });
  });

  test('output is JSON round-trippable', () => {
    const err = new ArgoError(Codes.StaleFile, 'stale', { path: 'a.ts', hash: 'abc' });
    const json = errorToJson(err);
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  test('ArgoError.toJSON delegates to errorToJson', () => {
    const err = new ArgoError(Codes.TurnLimit, 'too many turns');
    expect(err.toJSON()).toEqual(errorToJson(err));
    expect(err.toJSON({ includeStack: true }).stack).toBeDefined();
  });
});

describe('exitCodeFor', () => {
  test('maps codes to §8 exit codes', () => {
    expect(exitCodeFor(new ArgoError(Codes.Abort, 'x'))).toBe(143);
    expect(exitCodeFor(new ArgoError(Codes.PermissionDenied, 'x'))).toBe(3);
    expect(exitCodeFor(new ArgoError(Codes.ConfigInvalid, 'x'))).toBe(2);
    expect(exitCodeFor(new ArgoError(Codes.ToolFailed, 'x'))).toBe(1);
    expect(exitCodeFor(new ArgoError(Codes.BudgetExceeded, 'x'))).toBe(1);
  });

  test('non-ArgoError maps to 1', () => {
    expect(exitCodeFor(new Error('x'))).toBe(1);
    expect(exitCodeFor('x')).toBe(1);
    expect(exitCodeFor(undefined)).toBe(1);
  });
});
