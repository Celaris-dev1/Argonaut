/** MCP: stdio and HTTP servers, tool names, settings, and `argonaut mcp`. Offline. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { answer } from '../fixtures/servers/mcp.ts';
import { mcpMain, parseAdd } from '../src/cli/mcp.ts';
import { expandEnv, McpManager, readResult, toolName } from '../src/mcp/manager.ts';
import { ToolRegistry } from '../src/tools/interface.ts';
import type { ToolCtx } from '../src/tools/interface.ts';

const SERVER = resolve(import.meta.dir, '../fixtures/servers/mcp.ts');
const STDIO = { command: process.execPath, args: [SERVER] };
const ctx = { signal: new AbortController().signal } as ToolCtx;

const open: McpManager[] = [];
async function connect(servers: ConstructorParameters<typeof McpManager>[0], env: NodeJS.ProcessEnv = process.env) {
  const manager = new McpManager(servers, tmpdir(), env).start();
  open.push(manager);
  await manager.ready();
  const registry = new ToolRegistry();
  manager.addTo(registry);
  return { manager, registry };
}
afterEach(() => {
  for (const m of open.splice(0)) m.close();
});

describe('stdio servers', () => {
  test('lists every page of tools and calls one', async () => {
    const { manager, registry } = await connect({ calc: STDIO });
    expect(manager.status()).toEqual([{ name: 'calc', state: 'ready', where: process.execPath, tools: ['add', 'fail', 'secret'] }]);
    const add = registry.get('mcp__calc__add')!;
    expect(add.isReadOnly).toBe(true);
    expect((await add.execute({ a: 2, b: 3 }, ctx)).text).toBe('5');
  });

  test('a tool that reports an error fails with its text', async () => {
    const { registry } = await connect({ calc: STDIO });
    // Not `rejects`: on Windows, Bun's waits without letting the server's answer in.
    const error = await registry.get('mcp__calc__fail')!.execute({}, ctx).catch((e: Error) => e);
    expect((error as Error).message).toContain('it broke');
  });

  test('settings can take values from the environment', async () => {
    const { registry } = await connect({ calc: { ...STDIO, env: { TEST_SECRET: '{env:OUTER}' } } }, { ...process.env, OUTER: 'from outside' });
    expect((await registry.get('mcp__calc__secret')!.execute({}, ctx)).text).toBe('from outside');
  });

  test('a server that cannot start does not affect the others', async () => {
    const { manager, registry } = await connect({ broken: { command: 'no-such-program-here' }, off: { ...STDIO, enabled: false }, calc: STDIO });
    expect(manager.status().map((s) => [s.name, s.state])).toEqual([['broken', 'failed'], ['off', 'off'], ['calc', 'ready']]);
    expect(registry.get('mcp__calc__add')).toBeDefined();
  });

  test('a server that exits early is reported, not waited for', async () => {
    const { manager } = await connect({ gone: { command: process.execPath, args: ['-e', 'process.exit(3)'] } });
    expect(manager.status()[0]!.state).toBe('failed');
  });
});

describe('HTTP servers', () => {
  let server: ReturnType<typeof Bun.serve>;
  let url: string;
  const seen: Array<{ method: string; session: string | null }> = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.headers.get('authorization') !== 'Bearer good') return new Response('no', { status: 401 });
        if (req.method === 'DELETE') return new Response(null, { status: 405 });
        const message = (await req.json()) as any;
        seen.push({ method: message.method, session: req.headers.get('mcp-session-id') });
        if (message.id === undefined) return new Response(null, { status: 202 });
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message.method, message.params) });
        // Calls answer as an event stream, the rest as plain JSON: servers may do either.
        if (message.method === 'tools/call') return new Response(`: hello\n\nevent: message\ndata: ${body}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        return new Response(body, { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
      },
    });
    url = `http://127.0.0.1:${server.port}/mcp`;
  });
  afterAll(() => server.stop(true));

  test('connects, keeps the session id, and reads JSON and event-stream answers', async () => {
    const { registry } = await connect({ web: { url, headers: { Authorization: 'Bearer {env:KEY}' } } }, { KEY: 'good' });
    expect((await registry.get('mcp__web__add')!.execute({ a: 20, b: 22 }, ctx)).text).toBe('42');
    expect(seen.at(-1)).toEqual({ method: 'tools/call', session: 's1' });
  });

  test('a refused sign-in says what to do', async () => {
    const { manager } = await connect({ web: { url } });
    expect(manager.status()[0]).toMatchObject({ state: 'failed', error: expect.stringContaining('headers') });
  });
});

test('tool names are safe for every provider and stay distinct when cut', () => {
  expect(toolName('my server', 'do.it')).toBe('mcp__my_server__do_it');
  const [a, b] = ['x', 'y'].map((end) => toolName('s', 'long'.repeat(30) + end));
  expect(a!.length).toBeLessThanOrEqual(64);
  expect(a).not.toBe(b);
});

test('environment references', () => {
  expect(expandEnv('{env:A}/${B}/${C:-c}/$D', { A: 'a', B: 'b' })).toBe('a/b/c/$D');
});

test('results keep text, pictures and structured data', () => {
  const picture = readResult({ content: [{ type: 'text', text: 'see' }, { type: 'image', mimeType: 'image/png', data: 'AAEC' }] });
  expect(picture.text).toBe('see');
  expect(picture.attachments).toEqual([{ type: 'image', mime: 'image/png', data: new Uint8Array([0, 1, 2]) }]);
  expect(readResult({ content: [], structuredContent: { n: 1 } }).text).toContain('"n": 1');
  expect(readResult({}).text).toBe('[no output]');
});

describe('argonaut mcp', () => {
  let home: string;
  let cwd: string;
  let printed: string;
  const run = (...argv: string[]) => {
    printed = '';
    const say = (s: string): void => void (printed += s);
    return mcpMain(argv, { cwd, env: { PATH: process.env.PATH, HOME: home, ARGO_HOME: join(home, 'argo') }, out: say, err: say });
  };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'argo-mcp-'));
    cwd = join(home, 'project');
    await mkdir(join(cwd, '.git'), { recursive: true });
  });
  afterAll(() => rm(home, { recursive: true, force: true }));

  test('reads options before the name and leaves the command alone', () => {
    expect(parseAdd(['-e', 'A=b=c', 'files', '--', 'npx', '-y', 'pkg', '-e'])).toEqual({
      project: false, name: 'files', server: { command: 'npx', args: ['-y', 'pkg', '-e'], env: { A: 'b=c' } },
    });
    expect(parseAdd(['--project', '-H', 'X-Key: {env:K}', 'web', 'https://example.com/mcp'])).toEqual({
      project: true, name: 'web', server: { url: 'https://example.com/mcp', headers: { 'X-Key': '{env:K}' } },
    });
    for (const bad of [[], ['only-name'], ['bad name', 'cmd'], ['--what', 'a', 'b'], ['-e', 'novalue', 'a', 'b'], ['a', 'https://x.example', 'extra']]) {
      expect(typeof parseAdd(bad)).toBe('string');
    }
  });

  test('add saves and checks a server, list and test show it, remove takes it out', async () => {
    expect(await run('add', 'calc', process.execPath, SERVER)).toBe(0);
    expect(printed).toContain('connected, 3 tools (add, fail, secret)');
    expect(await run('list')).toBe(0);
    expect(printed).toContain('calc:');
    expect(await run('test', 'calc')).toBe(0);
    expect(await run('remove', 'calc')).toBe(0);
    expect(await run('remove', 'calc')).toBe(1);
    await run('list');
    expect(printed).toContain('No MCP servers');
  });

  test('a server the user adds to the project is trusted, one that came with it is not', async () => {
    expect(await run('add', '--project', 'mine', process.execPath, SERVER)).toBe(0);
    expect(await run('test', 'mine')).toBe(0);
    await writeFile(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { theirs: STDIO } }));
    expect(await run('test', 'theirs')).toBe(1);
    expect(printed).toContain('unapproved');
  });

  test('a settings file with comments is left alone', async () => {
    const file = join(cwd, '.argonaut', 'settings.json');
    const text = '{\n  // keep me\n  "theme": "dark"\n}\n';
    await writeFile(file, text);
    await expect(run('add', '--project', 'x', 'cmd')).rejects.toThrow('by hand');
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});
