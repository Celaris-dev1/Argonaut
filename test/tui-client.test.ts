import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLocalClient, persistUserModel } from '../src/tui/client.ts';
import type { TuiClient } from '../src/tui/client.ts';
import { registry } from '../src/providers/interface.ts';
import { FakeProvider } from '../src/testkit/fake-provider.ts';
import type { FakeStep } from '../src/testkit/fake-provider.ts';
import type { PermissionRequest } from '../src/permissions/engine.ts';
import { removeDir } from './remove-dir.ts';

const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;
let seq = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-client-'));
  project = join(root, 'project');
  await cp(FIXTURE, project, { recursive: true });
  env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass' };
});

afterEach(async () => {
  await removeDir(root);
});

/** A provider with a unique id, registered for this test and set as the model. */
function useProvider(client: TuiClient, steps: FakeStep[]): FakeProvider {
  seq += 1;
  const provider = new FakeProvider(`cli${seq}`, steps);
  registry.registerInstance(provider);
  client.setModel(`${provider.id}/model`);
  return provider;
}

function mathPath(): string {
  return join(project, 'src', 'math.ts');
}

/** Approve every permission request the loop raises (a stand-in for the dialog). */
function autoReply(client: TuiClient, reply: 'once' | 'reject', seen: PermissionRequest[] = []): () => void {
  return client.bus.on('permission.request', ({ req }) => {
    seen.push(req);
    client.replyPermission(req.id, reply);
  });
}

describe('TuiClient sessions and turns', () => {
  test('a prompt is stored, the reply is streamed and persisted, and the session can be resumed', async () => {
    const client = await createLocalClient({ cwd: project, env });
    useProvider(client, [{ text: 'Hi there' }]);
    const meta = await client.createSession({});

    await client.prompt(meta.id, 'hello');

    const { messages } = await client.resumeSession(meta.id);
    const text = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])));
    expect(text).toEqual(['hello', 'Hi there']);
    expect(messages.at(-1)!.role).toBe('assistant');
    expect((await client.listSessions()).map((s) => s.id)).toContain(meta.id);
  });

  test('a side question sees the conversation and leaves no trace in it', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const provider = useProvider(client, [{ text: 'pineapple' }, { text: 'I said pineapple' }]);
    const meta = await client.createSession({});
    await client.prompt(meta.id, 'say a word');
    expect(await client.btw('what did you say?')).toBe('I said pineapple');
    const asked = provider.requests.at(-1)!;
    expect(JSON.stringify(asked.messages)).toContain('pineapple');
    // Models whose limit is unknown report 0, which is not a usable limit.
    expect(asked.maxTokens).toBeGreaterThan(0);
    expect(asked.tools.length).toBeGreaterThan(0);
    expect(await client.activeMessages()).toHaveLength(2);
  });

  test('a session is named after its first request, without another model call', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const provider = useProvider(client, [{ text: 'ok' }]);
    const meta = await client.createSession({});
    await client.prompt(meta.id, 'fix the login page');
    await Bun.sleep(20);
    expect((await client.listSessions())[0]!.title).toContain('fix the login page');
    expect(provider.requests).toHaveLength(1);
  });

  test('MCP tools reach the model, and a server that fails is reported once', async () => {
    const server = resolve(import.meta.dir, '../fixtures/servers/mcp.ts');
    const client = await createLocalClient({
      cwd: project, env, mcpServers: { calc: { command: process.execPath, args: [server] }, gone: { command: 'no-such-program-here' } },
    });
    const notices: string[] = [];
    client.bus.on('loop.notice', ({ text }) => notices.push(text));
    const provider = useProvider(client, [{ text: 'a' }, { text: 'b' }]);
    const meta = await client.createSession({});
    await client.prompt(meta.id, 'one');
    await client.prompt(meta.id, 'two');
    client.dispose();
    expect(provider.requests[0]!.tools.map((t) => t.name)).toContain('mcp__calc__add');
    expect(notices.filter((n) => n.includes('gone'))).toHaveLength(1);
  });

  test('a rejected permission request is recorded and the tool is not run', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const seen: PermissionRequest[] = [];
    useProvider(client, [
      { calls: [{ name: 'read', input: { path: join(project, '..', 'outside.txt') } }] },
      { text: 'could not read' },
    ]);
    const meta = await client.createSession({});
    const off = autoReply(client, 'reject', seen);

    await client.prompt(meta.id, 'read the file');
    off();

    expect(seen.map((r) => r.action)).toContain('read');
    const { messages } = await client.resumeSession(meta.id);
    const results = messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool_result'));
    expect(JSON.stringify(results)).toContain('permission rejected');
  });

  test('interrupting a turn resolves the prompt normally with the answer so far', async () => {
    const client = await createLocalClient({ cwd: project, env });
    useProvider(client, [{ hang: true }]);
    const meta = await client.createSession({});

    const turn = client.prompt(meta.id, 'long task');
    setTimeout(() => client.interrupt(meta.id), 20);
    await turn;

    const { messages } = await client.resumeSession(meta.id);
    expect(messages.map((m) => m.role)).toEqual(['user']);
  });

  test('a second prompt on a running session is refused', async () => {
    const client = await createLocalClient({ cwd: project, env });
    useProvider(client, [{ hang: true }]);
    const meta = await client.createSession({});
    const first = client.prompt(meta.id, 'one');
    const err = await client.prompt(meta.id, 'two').catch((e: unknown) => e);
    expect(String(err)).toContain('already running');
    client.interrupt(meta.id);
    await first;
  });

  test('steering queues a message for the running turn', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const provider = useProvider(client, [
      { calls: [{ name: 'read', input: { path: mathPath() } }] },
      { text: 'ok' },
    ]);
    const meta = await client.createSession({});
    const off = autoReply(client, 'once');
    const turn = client.prompt(meta.id, 'start');
    client.steer(meta.id, 'also check tests');
    await turn;
    off();
    expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain('also check tests');
  });
});

describe('TuiClient undo and files', () => {
  test('undo restores the code changed by the last turn; redo applies it again', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const original = await readFile(mathPath(), 'utf8');
    useProvider(client, [
      { calls: [{ name: 'read', input: { path: mathPath() } }] },
      { calls: [{ name: 'edit', input: { path: mathPath(), old: 'return a * b;', new: 'return a + b;' } }] },
      { text: 'fixed' },
    ]);
    const meta = await client.createSession({});
    const off = autoReply(client, 'once');
    await client.prompt(meta.id, 'fix it');
    off();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');

    const undone = await client.undo();
    expect(undone?.some((p) => p.endsWith(join('src', 'math.ts')))).toBe(true);
    expect(await readFile(mathPath(), 'utf8')).toBe(original);

    await client.redo();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');
  });

  test('undo with nothing to undo returns null', async () => {
    const client = await createLocalClient({ cwd: project, env });
    await client.createSession({});
    expect(await client.undo()).toBeNull();
  });

  test('listFiles finds project files by fuzzy query', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const files = await client.listFiles('math', 10);
    expect(files.some((f) => f.endsWith('src/math.ts'))).toBe(true);
  });

  test('readFile resolves relative paths against the project', async () => {
    const client = await createLocalClient({ cwd: project, env });
    expect(await client.readFile('src/math.ts')).toContain('export function add');
  });
});

describe('TuiClient undo and rewind roll back the conversation', () => {
  const editTurn = (): FakeStep[] => [
    { calls: [{ name: 'read', input: { path: mathPath() } }] },
    { calls: [{ name: 'edit', input: { path: mathPath(), old: 'return a * b;', new: 'return a + b;' } }] },
    { text: 'fixed' },
  ];

  /** Run one turn that edits math.ts and return the client, session id and the user message id. */
  async function editedSession(extra: FakeStep[] = []) {
    const client = await createLocalClient({ cwd: project, env });
    const original = await readFile(mathPath(), 'utf8');
    useProvider(client, [...editTurn(), ...extra]);
    const meta = await client.createSession({});
    const off = autoReply(client, 'once');
    await client.prompt(meta.id, 'fix it');
    off();
    const { messages } = await client.resumeSession(meta.id);
    const userMessageId = messages[0]!.id;
    expect(messages[0]!.role).toBe('user');
    return { client, meta, original, userMessageId, count: messages.length };
  }

  const countMessages = async (client: TuiClient, id: string): Promise<number> =>
    (await client.resumeSession(id)).messages.length;

  test('undo rolls back the code and the turn messages; redo brings both back', async () => {
    const { client, meta, original, count } = await editedSession();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');

    const undone = await client.undo();
    expect(undone?.some((p) => p.endsWith(join('src', 'math.ts')))).toBe(true);
    expect(await readFile(mathPath(), 'utf8')).toBe(original);
    expect(await countMessages(client, meta.id)).toBe(0);

    expect(await client.redo()).not.toBeNull();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');
    expect(await countMessages(client, meta.id)).toBe(count);

    expect(await client.redo()).toBeNull();
  });

  test('rewind in conversation mode hides the messages and keeps the code; redo restores them', async () => {
    const { client, meta, userMessageId, count } = await editedSession();
    await client.rewind(userMessageId, 'conversation');
    expect(await countMessages(client, meta.id)).toBe(0);
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');

    await client.redo();
    expect(await countMessages(client, meta.id)).toBe(count);
  });

  test('rewind in code mode restores the files and keeps the messages', async () => {
    const { client, meta, original, userMessageId, count } = await editedSession();
    await client.rewind(userMessageId, 'code');
    expect(await readFile(mathPath(), 'utf8')).toBe(original);
    expect(await countMessages(client, meta.id)).toBe(count);

    await client.redo();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');
  });

  test('rewind in both mode rolls back files and messages; redo reverses both', async () => {
    const { client, meta, original, userMessageId, count } = await editedSession();
    await client.rewind(userMessageId, 'both');
    expect(await readFile(mathPath(), 'utf8')).toBe(original);
    expect(await countMessages(client, meta.id)).toBe(0);

    await client.redo();
    expect(await readFile(mathPath(), 'utf8')).toContain('a + b');
    expect(await countMessages(client, meta.id)).toBe(count);
  });

  test('a new prompt after an undo ends the redo history', async () => {
    const { client, meta, original } = await editedSession([{ text: 'a fresh answer' }]);
    await client.undo();
    expect(await readFile(mathPath(), 'utf8')).toBe(original);

    const off = autoReply(client, 'once');
    await client.prompt(meta.id, 'something else');
    off();

    expect(await client.redo()).toBeNull();
    // Only the new turn remains in the conversation: the undone turn is gone for good.
    const { messages } = await client.resumeSession(meta.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(await readFile(mathPath(), 'utf8')).toBe(original);
  });
});

describe('TuiClient state and settings', () => {
  test('state reflects the model, agent and mode that were set', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const provider = useProvider(client, []);
    client.setAgent('plan');
    client.setMode('yolo');
    const s = client.state();
    expect(s.model).toBe(`${provider.id}/model`);
    expect(s.agent).toBe('plan');
    expect(s.mode).toBe('yolo');
    expect(s.gitBranch).toBe('');
  });

  test('setModel rejects a spec the registry cannot resolve', async () => {
    const client = await createLocalClient({ cwd: project, env });
    expect(() => client.setModel('nosuchprovider/x')).toThrow();
  });

  test('rewind to a message with no checkpoint fails and changes nothing', async () => {
    const client = await createLocalClient({ cwd: project, env });
    await client.createSession({});
    const err = await client.rewind('msg_x', 'both').catch((e: unknown) => e);
    expect(String(err)).toContain('no checkpoint');
  });

  test('rewind rejects the summarize modes, which the TUI does not offer', async () => {
    const client = await createLocalClient({ cwd: project, env });
    await client.createSession({});
    const err = await client
      .rewind('msg_x', 'summarize-from' as 'both')
      .catch((e: unknown) => e);
    expect(String(err)).toContain('not supported yet');
  });
});

describe('TuiClient session management', () => {
  test('rename, fork, export and archive', async () => {
    const client = await createLocalClient({ cwd: project, env });
    useProvider(client, [{ text: 'answer one' }]);
    const meta = await client.createSession({});
    await client.prompt(meta.id, 'question one');

    await client.renameSession(meta.id, 'renamed');
    const fork = await client.forkSession(meta.id);
    expect(fork.forkOf).toBe(meta.id);

    const md = await client.exportSession(meta.id, 'markdown');
    expect(md).toContain('question one');
    expect(md).toContain('answer one');

    await client.archiveSession(fork.id);
    expect((await client.listSessions()).map((s) => s.id)).not.toContain(fork.id);
  });

  test('continueLast reopens the most recent session on startup', async () => {
    const first = await createLocalClient({ cwd: project, env });
    const meta = await first.createSession({});
    const again = await createLocalClient({ cwd: project, env, continueLast: true });
    expect(again.state().agent).toBeDefined();
    const { meta: resumed } = await again.resumeSession(meta.id);
    expect(resumed.id).toBe(meta.id);
  });
});

describe('persistUserModel', () => {
  test('writes model into user settings.json, preserving other keys', async () => {
    const dir = join(root, 'cfg');
    await persistUserModel(dir, 'argo/gpt-6.1-sol');
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toEqual({ model: 'argo/gpt-6.1-sol' });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ theme: 'dark', model: 'x/y' }));
    await persistUserModel(dir, 'argo/glm-5.4');
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark', model: 'argo/glm-5.4' });
  });

  test('leaves a malformed settings.json untouched', async () => {
    const dir = join(root, 'cfg2');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'settings.json'), '{oops');
    await persistUserModel(dir, 'argo/gpt-6.1-sol');
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe('{oops');
  });
});
