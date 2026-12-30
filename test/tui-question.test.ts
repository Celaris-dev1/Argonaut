/**
 * The question channel: the `question` tool's ask goes to the UI through the
 * client, the answer comes back into the tool, and interrupting a turn abandons
 * a pending question. The VirtualTerm case drives the real QuestionDialog.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLocalClient } from '../src/tui/client.ts';
import type { TuiClient } from '../src/tui/client.ts';
import { openTui } from '../src/tui/main.ts';
import { VirtualTerm } from '../src/tui/term/virtual.ts';
import { registry } from '../src/providers/interface.ts';
import { FakeProvider } from '../src/testkit/fake-provider.ts';
import { removeDir } from './remove-dir.ts';

const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');
const QUESTION_INPUT = {
  questions: [{ header: 'Database', text: 'Which database?', options: ['Postgres', 'SQLite'] }],
};

let seq = 0;
let root: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-question-'));
  project = join(root, 'project');
  await cp(FIXTURE, project, { recursive: true });
  env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass' };
});

afterEach(async () => {
  await removeDir(root);
});

function useProvider(client: TuiClient, provider: FakeProvider): void {
  registry.registerInstance(provider);
  client.setModel(`${provider.id}/model`);
}

function nextProvider(steps: ConstructorParameters<typeof FakeProvider>[1]): FakeProvider {
  seq += 1;
  return new FakeProvider(`question${seq}`, steps);
}

describe('question channel', () => {
  test('the answer chosen in the UI reaches the tool and the model', async () => {
    const client = await createLocalClient({ cwd: project, env });
    const provider = nextProvider([
      { calls: [{ name: 'question', input: QUESTION_INPUT }] },
      { text: 'Using SQLite.' },
    ]);
    useProvider(client, provider);
    const meta = await client.createSession({});

    const asked: string[] = [];
    const off = client.bus.on('question.request', ({ callId, req }) => {
      asked.push(req.text);
      expect(req.options).toEqual(['Postgres', 'SQLite']);
      client.answerQuestion(callId, { selected: ['SQLite'] });
    });
    await client.prompt(meta.id, 'set up storage');
    off();

    expect(asked).toEqual(['Which database?']);
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain('[Database] Which database?');
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain('→ SQLite');
  });

  test('interrupting the turn abandons the pending question', async () => {
    const client = await createLocalClient({ cwd: project, env });
    useProvider(client, nextProvider([{ calls: [{ name: 'question', input: QUESTION_INPUT }] }]));
    const meta = await client.createSession({});

    const cancelled: string[] = [];
    const offCancel = client.bus.on('question.cancel', ({ callId }) => cancelled.push(callId));
    let requested = '';
    const offRequest = client.bus.on('question.request', ({ callId }) => {
      requested = callId;
      client.interrupt(meta.id);
    });
    await client.prompt(meta.id, 'set up storage');
    offRequest();
    offCancel();

    expect(requested).not.toBe('');
    expect(cancelled).toEqual([requested]);
  });
});

describe('question dialog on the virtual terminal', () => {
  test('the user picks an option with the keyboard and the reply is streamed', async () => {
    const provider = nextProvider([
      { calls: [{ name: 'question', input: QUESTION_INPUT }] },
      { text: 'Using Postgres.' },
    ]);
    registry.registerInstance(provider);

    const term = new VirtualTerm(110, 32);
    const exit = openTui({
      cwd: project,
      model: `${provider.id}/model`,
      term,
      caps: { trueColor: false, color256: false, images: 'none', osc8: false, mouse: false, screenReader: false },
      tui: {},
      env,
      stderr: { write: () => {} },
    });

    const waitFor = async (check: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timed out waiting for ${what}`);
    };

    await waitFor(() => term.text().trim().length > 0, 'first frame');
    term.feedText('set up storage');
    term.feedKey('enter');

    await waitFor(() => term.text().includes('Which database?'), 'question dialog');
    expect(term.text()).toContain('Postgres');
    term.feedKey('space'); // select the focused option (Postgres)
    term.feedKey('enter'); // submit

    await waitFor(() => term.text().includes('Using Postgres.'), 'streamed reply after the answer');
    // The dialog is gone: the unchosen option is no longer on screen.
    expect(term.text()).not.toContain('SQLite');

    term.feedKey('ctrl+c');
    expect(await exit).toBe(0);
  }, 20_000);
});
