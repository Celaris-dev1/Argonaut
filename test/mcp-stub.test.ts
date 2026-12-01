/**
 * Tests for the wave-1 MCP stub tools.
 *
 * These run fully offline: the tools never touch the network, and the tool
 * context is a hand-rolled stub so the suite does not depend on modules other
 * bots are still writing (permission engine, snapshot store, session store).
 */
import { describe, expect, test } from 'bun:test';
import { ArgoError, Codes } from '../src/core/errors';
import type { Tool, ToolCtx } from '../src/tools/interface';
import {
  MCP_STUB_CODE,
  MCP_STUB_MESSAGE,
  mcpResourcesList,
  mcpResourcesRead,
  mcpStubTools,
  registerMcpStubTools,
  toolSearch,
} from '../src/tools/mcp-stub';

/** Minimal ToolCtx stub: only `signal` is read by the stubs. */
function ctx(signal: AbortSignal = new AbortController().signal): ToolCtx {
  return { signal } as unknown as ToolCtx;
}

/** Minimal registry stub matching the `add` shape the module needs. */
class FakeRegistry {
  readonly added: Tool[] = [];
  add(t: Tool): void {
    this.added.push(t);
  }
}

/** Capture the rejection as an ArgoError, failing loudly if it resolves. */
async function rejection(p: Promise<unknown>): Promise<ArgoError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    return err as ArgoError;
  }
  throw new Error('expected the stub tool to reject');
}

describe('mcp-stub tool surface', () => {
  test('exposes exactly the three contract tool names', () => {
    expect(mcpStubTools.map((t) => t.name)).toEqual([
      'mcp_resources_list',
      'mcp_resources_read',
      'tool_search',
    ]);
    expect(mcpResourcesList.name).toBe('mcp_resources_list');
    expect(mcpResourcesRead.name).toBe('mcp_resources_read');
    expect(toolSearch.name).toBe('tool_search');
  });

  test('every stub is read-only and concurrency safe', () => {
    for (const t of mcpStubTools) {
      expect(t.isReadOnly).toBe(true);
      expect(t.concurrencySafe).toBe(true);
    }
  });

  test('every stub ships a non-empty description and object schema', () => {
    for (const t of mcpStubTools) {
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.schema.type).toBe('object');
      expect(typeof t.schema.properties).toBe('object');
    }
  });

  test('schemas declare the documented required fields', () => {
    expect(mcpResourcesRead.schema.required).toEqual(['uri']);
    expect(toolSearch.schema.required).toEqual(['query']);
    // mcp_resources_list takes only an optional server.
    expect(mcpResourcesList.schema.required).toBeUndefined();
  });

  test('stable code and message constants match the contract', () => {
    expect(MCP_STUB_CODE).toBe(Codes.ToolFailed);
    expect(MCP_STUB_CODE).toBe('tool.failed');
    expect(MCP_STUB_MESSAGE).toBe('mcp not enabled in wave 1');
  });
});

describe('mcp-stub execution', () => {
  test('mcp_resources_list rejects with the stable stub error', async () => {
    const err = await rejection(mcpResourcesList.execute({}, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toBe('mcp not enabled in wave 1');
  });

  test('mcp_resources_read rejects with the stable stub error', async () => {
    const err = await rejection(mcpResourcesRead.execute({ uri: 'file:///tmp/a.txt' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toBe('mcp not enabled in wave 1');
  });

  test('tool_search rejects with the stable stub error', async () => {
    const err = await rejection(toolSearch.execute({ query: 'github' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toBe('mcp not enabled in wave 1');
  });

  test('error cause records the tool name and input for debugging', async () => {
    const input = { query: 'jira', limit: 5 };
    const err = await rejection(toolSearch.execute(input, ctx()));
    expect(err.cause).toEqual({ tool: 'tool_search', input });
  });

  test('an already-aborted signal reports abort instead of a tool failure', async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await rejection(toolSearch.execute({ query: 'x' }, ctx(ac.signal)));
    expect(err.code).toBe(Codes.Abort);
  });

  test('a signal aborted after the call starts still yields the stub error', async () => {
    const ac = new AbortController();
    const p = mcpResourcesList.execute({}, ctx(ac.signal));
    ac.abort();
    const err = await rejection(p);
    expect(err.code).toBe(Codes.ToolFailed);
  });
});

describe('registerMcpStubTools', () => {
  test('registers all three tools in order', () => {
    const reg = new FakeRegistry();
    registerMcpStubTools(reg);
    expect(reg.added.map((t) => t.name)).toEqual([
      'mcp_resources_list',
      'mcp_resources_read',
      'tool_search',
    ]);
  });

  test('registration is idempotent per registry call', () => {
    const reg = new FakeRegistry();
    registerMcpStubTools(reg);
    registerMcpStubTools(reg);
    expect(reg.added).toHaveLength(6);
  });
});
