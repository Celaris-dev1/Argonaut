/** A small MCP server for tests, over stdio or (with `answer`) any other transport. */
const TOOLS = [
  { name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }, annotations: { readOnlyHint: true } },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  { name: 'secret', description: 'Shows a variable', inputSchema: { type: 'object', properties: {} } },
];

export function answer(method: string, params: any): unknown {
  if (method === 'initialize') return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
  // Two pages, to exercise the cursor.
  if (method === 'tools/list') return params.cursor ? { tools: TOOLS.slice(1) } : { tools: TOOLS.slice(0, 1), nextCursor: 'more' };
  if (method === 'tools/call') {
    if (params.name === 'add') return { content: [{ type: 'text', text: String(params.arguments.a + params.arguments.b) }] };
    if (params.name === 'secret') return { content: [{ type: 'text', text: process.env.TEST_SECRET ?? 'unset' }] };
    return { content: [{ type: 'text', text: 'it broke' }], isError: true };
  }
  return {};
}

if (import.meta.main) {
  console.error('log lines on stderr are not protocol');
  for await (const line of console) {
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message.method, message.params) }));
  }
}
