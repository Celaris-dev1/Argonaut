import { describe, expect, test } from 'bun:test';
import {
  MODE_ORDER,
  ModeState,
  modeEffect,
} from '../src/permissions/modes';
import type { PermissionMode } from '../src/core/types';
import type { Tool } from '../src/tools/interface';

/** Build a minimal fake Tool for effect tests. */
function makeTool(
  name: string,
  opts: { isReadOnly?: boolean } = {},
): Tool {
  return {
    name,
    description: `${name} tool`,
    schema: {},
    isReadOnly: opts.isReadOnly,
    async execute() {
      return { text: '' };
    },
  } as Tool;
}

const readTool = makeTool('read', { isReadOnly: true });
const globTool = makeTool('glob', { isReadOnly: true });
const writeTool = makeTool('write');
const editTool = makeTool('edit');
const multieditTool = makeTool('multiedit');
const patchTool = makeTool('patch');
const shellTool = makeTool('shell');

describe('MODE_ORDER', () => {
  test('is the canonical Shift+Tab order', () => {
    expect(MODE_ORDER).toEqual([
      'ask',
      'accept-edits',
      'plan',
      'dont-ask',
      'yolo',
    ]);
  });
});

describe('ModeState', () => {
  test('defaults to ask', () => {
    expect(new ModeState().current).toBe('ask');
  });

  test('accepts an explicit initial mode', () => {
    expect(new ModeState('plan').current).toBe('plan');
  });

  test('cycles through every mode in order and wraps', () => {
    const state = new ModeState('ask');
    const seen: PermissionMode[] = [state.current];
    for (let i = 0; i < MODE_ORDER.length; i++) {
      seen.push(state.cycle());
    }
    expect(seen).toEqual([
      'ask',
      'accept-edits',
      'plan',
      'dont-ask',
      'yolo',
      'ask',
    ]);
  });

  test('cycle returns the new mode and updates current', () => {
    const state = new ModeState('dont-ask');
    expect(state.cycle()).toBe('yolo');
    expect(state.current).toBe('yolo');
    expect(state.cycle()).toBe('ask');
    expect(state.current).toBe('ask');
  });

  test('set updates the current mode', () => {
    const state = new ModeState('ask');
    state.set('yolo');
    expect(state.current).toBe('yolo');
  });

  test('set rejects an unknown mode', () => {
    const state = new ModeState('ask');
    expect(() => state.set('bogus' as PermissionMode)).toThrow();
    // state is unchanged after a failed set
    expect(state.current).toBe('ask');
  });

  test('constructor rejects an unknown mode', () => {
    expect(() => new ModeState('bogus' as PermissionMode)).toThrow();
  });
});

describe('modeEffect', () => {
  test('ask defers to the rule engine for every tool', () => {
    for (const tool of [readTool, writeTool, shellTool]) {
      expect(modeEffect('ask', tool)).toBeNull();
    }
  });

  test('accept-edits allows file-write tools', () => {
    for (const tool of [writeTool, editTool, multieditTool, patchTool]) {
      expect(modeEffect('accept-edits', tool)).toBe('allow');
    }
  });

  test('accept-edits defers for reads and non-file tools', () => {
    expect(modeEffect('accept-edits', readTool)).toBeNull();
    expect(modeEffect('accept-edits', globTool)).toBeNull();
    expect(modeEffect('accept-edits', shellTool)).toBeNull();
  });

  test('plan allows read-only tools', () => {
    expect(modeEffect('plan', readTool)).toBe('allow');
    expect(modeEffect('plan', globTool)).toBe('allow');
  });

  test('plan denies writes and non-read-only tools', () => {
    for (const tool of [writeTool, editTool, multieditTool, patchTool, shellTool]) {
      expect(modeEffect('plan', tool)).toBe('deny');
    }
  });

  test('dont-ask defers to the rule engine', () => {
    for (const tool of [readTool, writeTool, shellTool]) {
      expect(modeEffect('dont-ask', tool)).toBeNull();
    }
  });

  test('yolo allows everything', () => {
    for (const tool of [readTool, writeTool, shellTool]) {
      expect(modeEffect('yolo', tool)).toBe('allow');
    }
  });

  test('a write tool that also claims read-only is treated as read-only', () => {
    const odd = makeTool('write', { isReadOnly: true });
    expect(modeEffect('accept-edits', odd)).toBeNull();
    expect(modeEffect('plan', odd)).toBe('allow');
  });
});
