import { describe, expect, test } from 'bun:test';
import { ArgoError, Codes } from '../src/core/errors';
import { ToolRegistry, builtinTools } from '../src/tools/interface';
import type { Tool, ToolCtx } from '../src/tools/interface';
import type { ToolOutput } from '../src/core/types';

function makeTool(over: Partial<Tool> = {}): Tool {
  return {
    name: 'read',
    description: 'Read a file from disk',
    schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    isReadOnly: true,
    concurrencySafe: true,
    execute: async (): Promise<ToolOutput> => ({ text: 'ok' }),
    ...over,
  };
}

function ctxStub(): ToolCtx {
  return {
    sessionId: 'ses_test',
    cwd: '/tmp/project',
    signal: new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] },
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: {} as ToolCtx['sessions'],
  };
}

describe('ToolRegistry registration', () => {
  test('adds and retrieves a tool', () => {
    const reg = new ToolRegistry();
    const tool = makeTool();
    reg.add(tool);
    expect(reg.get('read')).toBe(tool);
    expect(reg.list().map((t) => t.name)).toEqual(['read']);
  });

  test('returns undefined for unknown tools', () => {
    expect(new ToolRegistry().get('nope')).toBeUndefined();
  });

  test('rejects duplicate names', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool());
    expect(() => reg.add(makeTool())).toThrow(ArgoError);
    try {
      reg.add(makeTool());
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.ToolFailed);
    }
  });

  test('rejects invalid names', () => {
    const reg = new ToolRegistry();
    for (const name of ['', 'has space', '-leading', 'ok_name-1.2:x']) {
      const tool = makeTool({ name });
      if (name === 'ok_name-1.2:x') {
        expect(() => reg.add(tool)).not.toThrow();
      } else {
        expect(() => reg.add(tool)).toThrow(ArgoError);
      }
    }
  });

  test('rejects empty description and missing execute', () => {
    const reg = new ToolRegistry();
    expect(() => reg.add(makeTool({ description: '  ' }))).toThrow(ArgoError);
    expect(() => reg.add(makeTool({ execute: undefined as unknown as Tool['execute'] }))).toThrow(
      ArgoError,
    );
  });

  test('rejects non-object schemas', () => {
    const reg = new ToolRegistry();
    expect(() => reg.add(makeTool({ schema: [] as unknown as Record<string, unknown> }))).toThrow(
      ArgoError,
    );
    expect(() => reg.add(makeTool({ schema: null as unknown as Record<string, unknown> }))).toThrow(
      ArgoError,
    );
  });

  test('preserves insertion order in list()', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'b' }));
    reg.add(makeTool({ name: 'a' }));
    reg.add(makeTool({ name: 'c' }));
    expect(reg.list().map((t) => t.name)).toEqual(['b', 'a', 'c']);
  });
});

describe('ToolRegistry.schemas', () => {
  test('emits name, description and parameters', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool());
    const [schema] = reg.schemas();
    expect(schema?.name).toBe('read');
    expect(schema?.description).toBe('Read a file from disk');
    expect(schema?.parameters).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });
  });

  test('defaults a missing schema to an empty object schema', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ schema: {} }));
    expect(reg.schemas()[0]?.parameters).toEqual({ type: 'object', properties: {} });
  });

  test('does not leak the tool schema by reference', () => {
    const reg = new ToolRegistry();
    const tool = makeTool();
    reg.add(tool);
    const params = reg.schemas()[0]?.parameters as Record<string, any>;
    params.properties.path.type = 'number';
    expect((tool.schema.properties as any).path.type).toBe('string');
  });

  test('allowed list filters to exact names', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'read' }));
    reg.add(makeTool({ name: 'write' }));
    expect(reg.schemas(['write']).map((s) => s.name)).toEqual(['write']);
  });

  test('allowed list supports wildcards', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'task_output' }));
    reg.add(makeTool({ name: 'task_stop' }));
    reg.add(makeTool({ name: 'read' }));
    expect(reg.schemas(['task_*']).map((s) => s.name)).toEqual(['task_output', 'task_stop']);
    expect(reg.schemas(['*']).length).toBe(3);
  });

  test('empty allowed list means everything', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'read' }));
    expect(reg.schemas([]).map((s) => s.name)).toEqual(['read']);
  });

  test('disallowed wins over allowed', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'read' }));
    reg.add(makeTool({ name: 'write' }));
    expect(reg.schemas(['*'], ['write']).map((s) => s.name)).toEqual(['read']);
    expect(reg.schemas(['write'], ['write'])).toEqual([]);
  });

  test('disallowed supports wildcards', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'mcp_resources_list' }));
    reg.add(makeTool({ name: 'read' }));
    expect(reg.schemas(undefined, ['mcp_*']).map((s) => s.name)).toEqual(['read']);
  });

  test('wildcard patterns are escaped literally', () => {
    const reg = new ToolRegistry();
    reg.add(makeTool({ name: 'a.b' }));
    reg.add(makeTool({ name: 'axb' }));
    expect(reg.schemas(['a.b']).map((s) => s.name)).toEqual(['a.b']);
  });
});

describe('tool execution contract', () => {
  test('execute receives input and ctx', async () => {
    const reg = new ToolRegistry();
    const seen: unknown[] = [];
    reg.add(
      makeTool({
        execute: async (input: unknown, ctx: ToolCtx) => {
          seen.push(input, ctx.sessionId);
          return { text: 'done' };
        },
      }),
    );
    const out = await reg.get('read')!.execute({ path: '/x' }, ctxStub());
    expect(out.text).toBe('done');
    expect(seen).toEqual([{ path: '/x' }, 'ses_test']);
  });

  test('execute errors propagate as ArgoError', async () => {
    const reg = new ToolRegistry();
    reg.add(
      makeTool({
        execute: async () => {
          throw new ArgoError(Codes.StaleFile, 'stale');
        },
      }),
    );
    await expect(reg.get('read')!.execute({}, ctxStub())).rejects.toThrow(ArgoError);
  });
});

describe('builtinTools', () => {
  test('is a registry instance and starts empty', () => {
    expect(builtinTools).toBeInstanceOf(ToolRegistry);
    expect(builtinTools.list()).toEqual([]);
  });
});
