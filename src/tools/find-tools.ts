/**
 * find_tools — looks up tools that are not in the prompt.
 *
 * Every tool definition is sent with every request. A few MCP servers can add more
 * definitions than there is conversation, so past a size limit theirs are left out and
 * the model finds the ones it needs here.
 */
import type { ToolSchema } from '../providers/interface.ts';
import type { Tool } from './interface.ts';

/** Size, in characters of JSON, above which deferrable tools are left out. */
export const DEFER_ABOVE_CHARS = 40_000;
const MAX_FOUND = 8;

export const findToolsTool: Tool<{ query: string }> = {
  name: 'find_tools',
  description:
    'Search the tools of connected MCP servers that are not listed here, by name or purpose. ' +
    'Matching tools become available to call in your next step.',
  schema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Words from the tool name, server or purpose.' } },
    required: ['query'],
  },
  isReadOnly: true,
  concurrencySafe: true,
  execute: async (input, ctx) => ({ text: ctx.findTools?.(input.query) ?? 'No other tools are available.' }),
};

/** The best matches for a query: names count more than descriptions. */
export function searchTools(query: string, tools: ToolSchema[]): ToolSchema[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const score = (tool: ToolSchema): number => {
    const name = tool.name.toLowerCase();
    const about = tool.description.toLowerCase();
    return words.reduce((sum, w) => sum + (name.includes(w) ? 3 : 0) + (about.includes(w) ? 1 : 0), 0);
  };
  return tools
    .map((tool) => ({ tool, score: score(tool) }))
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FOUND)
    .map((t) => t.tool);
}
