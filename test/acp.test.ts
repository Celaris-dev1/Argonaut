/** The Agent Client Protocol, spoken to a real client with a scripted model. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpServer, readPrompt, readServers } from '../src/acp/server.ts';
import { configHome } from '../src/config/loader.ts';
import { JsonRpc } from '../src/lib/jsonrpc.ts';
import { registry } from '../src/providers/interface.ts';
import { FakeProvider } from '../src/testkit/fake-provider.ts';
import type { FakeStep } from '../src/testkit/fake-provider.ts';
import { removeDir } from './remove-dir.ts';

let root: string;
let cwd: string;
let server: AcpServer;
let editor: JsonRpc;
let updates: any[];
let asked: any[];
let reply: (params: any) => unknown;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-acp-'));
  cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'a.txt'), 'one\n');
  const config = configHome({ HOME: root, ARGO_HOME: join(root, 'argo') });
  await mkdir(config, { recursive: true });
  await writeFile(join(config, 'settings.json'), JSON.stringify({ model: 'acpfake/model' }));
  // Without a script the provider is unknown and a turn fails, so nothing reaches the network.
  script();
  updates = [];
  asked = [];
  reply = () => ({ outcome: { outcome: 'selected', optionId: 'once' } });
  connect();
});
afterEach(async () => {
  server.close();
  await removeDir(root);
});

function connect(): void {
  const env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass', PATH: process.env.PATH };
  server = new AcpServer((data) => editor.receive(Buffer.from(data)), env);
  editor = new JsonRpc({
    framing: 'lines',
    write: (data) => server.rpc.receive(Buffer.from(data)),
    onNotification: (_method, params) => void updates.push(params.update),
    onRequest: (_method, params) => {
      asked.push(params);
      return reply(params);
    },
  });
}

function script(...steps: FakeStep[]): FakeProvider {
  const provider = new FakeProvider('acpfake', steps);
  registry.registerInstance(provider);
  return provider;
}
const start = async (): Promise<string> => (await editor.request('session/new', { cwd, mcpServers: [] })).sessionId;
const prompt = (sessionId: string, text = 'go') => editor.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
const kinds = () => updates.map((u) => u.sessionUpdate);
const EDIT: FakeStep = { calls: [{ name: 'write', input: { path: 'b.txt', content: 'two\n' } }] };

test('says what it can do', async () => {
  const hello = await editor.request('initialize', { protocolVersion: 1 });
  expect(hello).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
  await expect(editor.request('no/such', {})).rejects.toThrow('not found');
  await expect(editor.request('session/new', { cwd: 'relative' })).rejects.toThrow('absolute');
});

test('a prompt streams text, shows the call with its diff, and asks before writing', async () => {
  script(EDIT, { text: 'All done' });
  const id = await start();
  expect(await prompt(id)).toEqual({ stopReason: 'end_turn' });
  expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('two\n');

  expect(asked).toHaveLength(1);
  expect(asked[0].options.map((o: any) => o.kind)).toEqual(['allow_once', 'allow_always', 'reject_once']);
  const call = updates.find((u) => u.sessionUpdate === 'tool_call');
  expect(call).toMatchObject({ kind: 'edit', content: [{ type: 'diff', newText: 'two\n' }], locations: [{ path: join(cwd, 'b.txt') }] });
  const text = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('');
  expect(text).toBe('All done');
  const last = updates.filter((u) => u.toolCallId === call.toolCallId).at(-1);
  expect(last.status).toBe('completed');
  expect(last.content).toBeUndefined(); // The diff stays on screen.
  // The call is announced once, and before its updates.
  expect(kinds().filter((k) => k === 'tool_call')).toHaveLength(1);
});

test('a refusal, or an editor that cannot answer, changes nothing', async () => {
  for (const answer of [() => ({ outcome: { outcome: 'selected', optionId: 'reject' } }), () => ({ outcome: { outcome: 'cancelled' } }), () => { throw new Error('no dialog'); }]) {
    reply = answer;
    script(EDIT, { text: 'ok' });
    await prompt(await start());
    expect(await Bun.file(join(cwd, 'b.txt')).exists()).toBe(false);
  }
});

test('modes can be changed; cancel ends the turn', async () => {
  script({ hang: true });
  const { sessionId, modes } = await editor.request('session/new', { cwd, mcpServers: [] });
  expect(modes.availableModes.map((m: any) => m.id)).toContain('plan');
  await editor.request('session/set_mode', { sessionId, modeId: 'plan' });
  await expect(editor.request('session/set_mode', { sessionId, modeId: 'nonsense' })).rejects.toThrow('unknown mode');
  const running = prompt(sessionId);
  setTimeout(() => editor.notify('session/cancel', { sessionId }), 50);
  expect(await running).toEqual({ stopReason: 'cancelled' });
});

test('a session can be loaded again, with its conversation', async () => {
  script(EDIT, { text: 'All done' });
  const id = await start();
  await prompt(id, 'write b');
  server.close();
  connect();
  updates = [];
  await editor.request('session/load', { sessionId: id, cwd, mcpServers: [] });
  expect(kinds()).toEqual(['user_message_chunk', 'tool_call', 'agent_message_chunk']);
  const provider = script({ text: 'again' });
  await prompt(id, 'more');
  expect(JSON.stringify(provider.requests[0]!.messages)).toContain('write b');
});

test('reads prompt blocks and server lists', () => {
  const { text, images } = readPrompt([
    { type: 'text', text: 'see' },
    { type: 'resource', resource: { uri: 'file:///x.ts', text: 'code' } },
    { type: 'resource_link', uri: 'file:///y.ts' },
    { type: 'image', mimeType: 'image/png', data: 'AAE=' },
  ]);
  expect(text).toBe('see\n<file uri="file:///x.ts">\ncode\n</file>\n@/y.ts');
  expect(images).toEqual([{ type: 'image', mime: 'image/png', data: new Uint8Array([0, 1]) }]);
  expect(readServers([{ name: 'a', command: 'x', args: ['1'], env: [{ name: 'K', value: 'v' }] }, { name: 'b', type: 'http', url: 'https://b.example', headers: [] }])).toEqual({
    a: { command: 'x', args: ['1'], env: { K: 'v' } },
    b: { url: 'https://b.example', headers: {} },
  });
});
