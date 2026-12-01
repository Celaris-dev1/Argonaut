import { describe, expect, test } from 'bun:test';
import {
  isEffortLevel,
  isFilePart,
  isImagePart,
  isMessage,
  isModelInfo,
  isPart,
  isPartArray,
  isPartType,
  isPatchPart,
  isPermissionMode,
  isReasoningPart,
  isRole,
  isSessionMeta,
  isTextPart,
  isToolCallPart,
  isToolOutput,
  isToolResultPart,
  isUsage,
} from '../src/core/types';
import type { Message, Part, SessionMeta, Usage } from '../src/core/types';

const usage: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

const session: SessionMeta = {
  id: 'ses_abc',
  projectDir: '/tmp/proj',
  title: 'Fix the bug',
  agent: 'build',
  model: 'anthropic/claude-sonnet-4',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  archived: false,
};

const message: Message = {
  id: 'msg_1',
  sessionId: 'ses_abc',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'hello' },
    { type: 'tool_call', id: 'tool_1', name: 'read', input: { path: 'a.ts' } },
  ],
  createdAt: 1_700_000_002_000,
  usage,
  costUsd: 0.0012,
  model: 'anthropic/claude-sonnet-4',
  agent: 'build',
};

describe('primitive guards', () => {
  test('roles', () => {
    for (const r of ['user', 'assistant', 'system', 'tool']) expect(isRole(r)).toBe(true);
    expect(isRole('narrator')).toBe(false);
    expect(isRole(undefined)).toBe(false);
    expect(isRole(1)).toBe(false);
  });

  test('part types', () => {
    for (const t of ['text', 'reasoning', 'tool_call', 'tool_result', 'file', 'image', 'patch']) {
      expect(isPartType(t)).toBe(true);
    }
    expect(isPartType('audio')).toBe(false);
  });

  test('effort levels', () => {
    for (const e of ['low', 'medium', 'high', 'max']) expect(isEffortLevel(e)).toBe(true);
    expect(isEffortLevel('extreme')).toBe(false);
  });

  test('permission modes', () => {
    for (const m of ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo']) {
      expect(isPermissionMode(m)).toBe(true);
    }
    expect(isPermissionMode('auto')).toBe(false);
  });
});

describe('part guards', () => {
  test('text part', () => {
    expect(isTextPart({ type: 'text', text: '' })).toBe(true);
    expect(isTextPart({ type: 'text' })).toBe(false);
    expect(isTextPart({ type: 'text', text: 3 })).toBe(false);
  });

  test('reasoning part', () => {
    expect(isReasoningPart({ type: 'reasoning', text: 'hmm' })).toBe(true);
    expect(isReasoningPart({ type: 'reasoning', text: 'hmm', effort: 'high' })).toBe(true);
    expect(isReasoningPart({ type: 'reasoning', text: 'hmm', effort: 'nope' })).toBe(false);
    expect(isReasoningPart({ type: 'reasoning' })).toBe(false);
  });

  test('tool call part', () => {
    expect(isToolCallPart({ type: 'tool_call', id: 'tool_1', name: 'read', input: {} })).toBe(true);
    expect(isToolCallPart({ type: 'tool_call', id: '', name: 'read', input: {} })).toBe(false);
    expect(isToolCallPart({ type: 'tool_call', id: 'tool_1', name: 'read', input: [] })).toBe(false);
    expect(isToolCallPart({ type: 'tool_call', id: 'tool_1', name: 'read' })).toBe(false);
  });

  test('tool result part', () => {
    expect(
      isToolResultPart({ type: 'tool_result', callId: 'tool_1', output: { text: 'ok' } }),
    ).toBe(true);
    expect(
      isToolResultPart({
        type: 'tool_result',
        callId: 'tool_1',
        output: { text: 'ok', truncated: true, spilledToFile: '/tmp/x' },
        isError: true,
      }),
    ).toBe(true);
    expect(isToolResultPart({ type: 'tool_result', callId: 'tool_1', output: {} })).toBe(false);
    expect(isToolResultPart({ type: 'tool_result', callId: '', output: { text: '' } })).toBe(false);
    expect(
      isToolResultPart({ type: 'tool_result', callId: 'tool_1', output: { text: '' }, isError: 'yes' }),
    ).toBe(false);
  });

  test('file part', () => {
    expect(isFilePart({ type: 'file', path: 'a.ts', mime: 'text/plain' })).toBe(true);
    expect(
      isFilePart({ type: 'file', path: 'a.ts', mime: 'text/plain', data: new Uint8Array([1]) }),
    ).toBe(true);
    expect(isFilePart({ type: 'file', path: 'a.ts' })).toBe(false);
    expect(isFilePart({ type: 'file', path: 'a.ts', mime: 'text/plain', data: 'nope' })).toBe(false);
  });

  test('image part', () => {
    expect(isImagePart({ type: 'image', mime: 'image/png' })).toBe(true);
    expect(isImagePart({ type: 'image', mime: 'image/png', blobHash: 'sha' })).toBe(true);
    expect(isImagePart({ type: 'image' })).toBe(false);
    expect(isImagePart({ type: 'image', mime: 'image/png', blobHash: 7 })).toBe(false);
  });

  test('patch part', () => {
    expect(isPatchPart({ type: 'patch', patchText: '--- a\n+++ b\n' })).toBe(true);
    expect(isPatchPart({ type: 'patch' })).toBe(false);
  });

  test('isPart dispatches on type', () => {
    expect(isPart({ type: 'text', text: 'x' })).toBe(true);
    expect(isPart({ type: 'image', mime: 'image/png' })).toBe(true);
    expect(isPart({ type: 'unknown' })).toBe(false);
    expect(isPart(null)).toBe(false);
    expect(isPart('text')).toBe(false);
    expect(isPart([])).toBe(false);
  });

  test('isPartArray', () => {
    expect(isPartArray([])).toBe(true);
    expect(isPartArray([{ type: 'text', text: 'a' }])).toBe(true);
    expect(isPartArray([{ type: 'text', text: 'a' }, { type: 'bogus' }])).toBe(false);
    expect(isPartArray('nope')).toBe(false);
    // holes must not be skipped by Array.prototype.every
    expect(isPartArray(new Array(3))).toBe(false);
    expect(isPartArray([, { type: 'text', text: 'a' }])).toBe(false);
  });
});

describe('usage and tool output', () => {
  test('usage requires all counters', () => {
    expect(isUsage(usage)).toBe(true);
    expect(isUsage({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 })).toBe(false);
    expect(isUsage({ ...usage, input: Number.NaN })).toBe(false);
    expect(isUsage({ ...usage, output: '1' })).toBe(false);
  });

  test('tool output', () => {
    expect(isToolOutput({ text: '' })).toBe(true);
    expect(isToolOutput({ text: 'x', truncated: true, spilledToFile: '/tmp/o' })).toBe(true);
    expect(
      isToolOutput({
        text: 'x',
        attachments: [{ type: 'image', mime: 'image/png' }],
      }),
    ).toBe(true);
    expect(isToolOutput({ text: 'x', attachments: [{ type: 'text', text: 'no' }] })).toBe(false);
    expect(isToolOutput({ text: 'x', attachments: 'no' })).toBe(false);
    expect(isToolOutput({})).toBe(false);
    expect(isToolOutput({ text: 'x', truncated: 'yes' })).toBe(false);
    expect(isToolOutput({ text: 'x', attachments: new Array(2) })).toBe(false);
  });
});

describe('message guard', () => {
  test('accepts a well-formed message', () => {
    expect(isMessage(message)).toBe(true);
  });

  test('accepts minimal message without optional fields', () => {
    expect(
      isMessage({
        id: 'msg_2',
        sessionId: 'ses_abc',
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: 0,
      }),
    ).toBe(true);
  });

  test('rejects malformed messages', () => {
    expect(isMessage({ ...message, id: '' })).toBe(false);
    expect(isMessage({ ...message, role: 'robot' })).toBe(false);
    expect(isMessage({ ...message, parts: [{ type: 'text' }] })).toBe(false);
    expect(isMessage({ ...message, createdAt: 'now' })).toBe(false);
    expect(isMessage({ ...message, usage: { input: 1 } })).toBe(false);
    expect(isMessage({ ...message, costUsd: 'free' })).toBe(false);
    expect(isMessage({ ...message, model: 42 })).toBe(false);
    expect(isMessage({ ...message, parts: new Array(2) })).toBe(false);
    expect(isMessage(null)).toBe(false);
    expect(isMessage([])).toBe(false);
  });

  test('narrows unknown input to Message', () => {
    const raw: unknown = JSON.parse(JSON.stringify(message));
    if (!isMessage(raw)) throw new Error('expected a message');
    const parts: Part[] = raw.parts;
    expect(parts).toHaveLength(2);
    expect(raw.usage?.input).toBe(10);
  });
});

describe('session meta guard', () => {
  test('accepts a well-formed session', () => {
    expect(isSessionMeta(session)).toBe(true);
  });

  test('accepts optional parent/fork links', () => {
    expect(isSessionMeta({ ...session, parentId: 'ses_p', forkOf: 'ses_f' })).toBe(true);
  });

  test('rejects malformed sessions', () => {
    expect(isSessionMeta({ ...session, id: '' })).toBe(false);
    expect(isSessionMeta({ ...session, archived: 'no' })).toBe(false);
    expect(isSessionMeta({ ...session, createdAt: undefined })).toBe(false);
    expect(isSessionMeta({ ...session, parentId: 5 })).toBe(false);
    expect(isSessionMeta({ ...session, projectDir: undefined })).toBe(false);
    expect(isSessionMeta(undefined)).toBe(false);
  });
});

describe('model info guard', () => {
  const model = {
    id: 'claude-sonnet-4',
    provider: 'anthropic',
    context: 200_000,
    maxOutput: 8_192,
    inputCost: 3,
    outputCost: 15,
    capabilities: { tools: true, vision: true, reasoning: true, attachments: true },
  };

  test('accepts a well-formed model', () => {
    expect(isModelInfo(model)).toBe(true);
  });

  test('accepts variants map', () => {
    expect(isModelInfo({ ...model, variants: { fast: { temperature: 0 } } })).toBe(true);
    expect(isModelInfo({ ...model, variants: { fast: 'nope' } })).toBe(false);
  });

  test('rejects malformed models', () => {
    expect(isModelInfo({ ...model, context: 'big' })).toBe(false);
    expect(isModelInfo({ ...model, capabilities: { tools: true } })).toBe(false);
    expect(isModelInfo({ ...model, provider: '' })).toBe(false);
    expect(isModelInfo({})).toBe(false);
  });
});
