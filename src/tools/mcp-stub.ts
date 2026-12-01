/**
 * MCP stub tools (wave 1).
 *
 * Argonaut's tool surface is stable from wave 1 onward, but the MCP client
 * itself lands later. To keep `--tools` / `--allowedTools` filtering, agent
 * tool lists and provider schemas identical across waves, we register the
 * three MCP-facing tools now and have them fail with a stable, machine
 * readable error until the client is wired up.
 *
 * The error is deliberately uniform:
 *   code:    Codes.ToolFailed  ('tool.failed')
 *   message: 'mcp not enabled in wave 1'
 *
 * so callers can detect "MCP unavailable" without parsing prose.
 */
import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

/** Stable message emitted by every stub tool. Do not change without a contract bump. */
export const MCP_STUB_MESSAGE = 'mcp not enabled in wave 1';

/** Stable error code emitted by every stub tool. */
export const MCP_STUB_CODE: string = Codes.ToolFailed;

/**
 * Build the canonical "not enabled" failure.
 *
 * `cause` carries the tool name and the (already validated) input so debug
 * logs can show what the model tried to do without changing the message.
 */
function notEnabled(tool: string, input: unknown): ArgoError {
  return new ArgoError(MCP_STUB_CODE, MCP_STUB_MESSAGE, { tool, input });
}

/**
 * Shared execution path: honor cancellation first, then fail with the stub
 * error. Cancellation is checked before the stub error so an aborted turn
 * reports `abort` rather than a misleading tool failure.
 */
function stubExecute(tool: string, input: unknown, ctx: ToolCtx): Promise<ToolOutput> {
  if (ctx?.signal?.aborted) {
    return Promise.reject(new ArgoError(Codes.Abort, 'aborted'));
  }
  return Promise.reject(notEnabled(tool, input));
}

/** `mcp_resources_list` — enumerate resources exposed by an MCP server. */
export const mcpResourcesList: Tool<{ server?: string }> = {
  name: 'mcp_resources_list',
  description:
    'List resources exposed by a configured MCP server. Wave 1 stub: always fails with "mcp not enabled in wave 1".',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      server: {
        type: 'string',
        description: 'Name of the MCP server to list resources for. Defaults to all configured servers.',
      },
    },
    additionalProperties: false,
  },
  execute(input, ctx) {
    return stubExecute('mcp_resources_list', input, ctx);
  },
};

/** `mcp_resources_read` — read a single resource by URI. */
export const mcpResourcesRead: Tool<{ server?: string; uri: string }> = {
  name: 'mcp_resources_read',
  description:
    'Read a resource from a configured MCP server by URI. Wave 1 stub: always fails with "mcp not enabled in wave 1".',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      server: {
        type: 'string',
        description: 'Name of the MCP server that owns the resource.',
      },
      uri: {
        type: 'string',
        description: 'Resource URI as returned by mcp_resources_list.',
      },
    },
    required: ['uri'],
    additionalProperties: false,
  },
  execute(input, ctx) {
    return stubExecute('mcp_resources_read', input, ctx);
  },
};

/** `tool_search` — discover tools contributed by MCP servers. */
export const toolSearch: Tool<{ query: string; limit?: number }> = {
  name: 'tool_search',
  description:
    'Search tools contributed by MCP servers. Wave 1 stub: always fails with "mcp not enabled in wave 1".',
  isReadOnly: true,
  concurrencySafe: true,
  schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Free-text query matched against tool names and descriptions.',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of matches to return.',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  execute(input, ctx) {
    return stubExecute('tool_search', input, ctx);
  },
};

/** All wave-1 MCP stub tools, in registration order. */
export const mcpStubTools: Tool[] = [mcpResourcesList, mcpResourcesRead, toolSearch];

/**
 * Register the stub tools on a registry.
 *
 * Accepts the concrete `ToolRegistry` or any object with a compatible `add`
 * method, which keeps this module free of a runtime import cycle with
 * `tools/interface`.
 */
export function registerMcpStubTools(registry: { add(t: Tool): void }): void {
  for (const tool of mcpStubTools) registry.add(tool);
}
