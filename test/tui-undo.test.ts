/**
 * /undo and /redo in the TUI: an edit turn is rolled back on screen and on disk,
 * and redo brings the prompt, the reply and the file change back. Offline, on the
 * virtual terminal with the fake provider.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openTui } from '../src/tui/main.ts';
import { VirtualTerm } from '../src/tui/term/virtual.ts';
import { registry } from '../src/providers/interface.ts';
import { FakeProvider } from '../src/testkit/fake-provider.ts';
import { removeDir } from './remove-dir.ts';

const PROVIDER_ID = 'tuiundo';
const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-tui-undo-'));
  project = join(root, 'math-bug');
  await cp(FIXTURE, project, { recursive: true });
  env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass' };
});

afterAll(async () => {
  await removeDir(root);
});

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('TUI /undo and /redo', () => {
  test('undo removes the edited turn from the screen and the disk; redo restores it', async () => {
    const provider = new FakeProvider(PROVIDER_ID, [
      { calls: [{ name: 'read', input: { path: 'src/math.ts' } }] },
      { calls: [{ name: 'edit', input: { path: 'src/math.ts', old: 'return a * b;', new: 'return a + b;' } }] },
      { text: 'Fixed add() to sum its arguments.' },
    ]);
    registry.registerInstance(provider);

    const term = new VirtualTerm(110, 32);
    const exit = openTui({
      cwd: project,
      model: `${PROVIDER_ID}/model`,
      term,
      caps: { trueColor: false, color256: false, images: 'none', osc8: false, mouse: false, screenReader: false },
      tui: {},
      env,
      stderr: { write: () => {} },
    });

    const mathFile = join(project, 'src/math.ts');
    // Git removes a file before it writes the restored one, so a read can fall in between.
    const readMath = (): Promise<string> => readFile(mathFile, 'utf8').catch(() => '');
    const isApplied = async (): Promise<boolean> => (await readMath()).includes('a + b');
    const original = await readFile(mathFile, 'utf8');

    await waitFor(() => term.text().trim().length > 0, 'first frame');
    term.feedText('fix the bug in src/math.ts');
    term.feedKey('enter');

    // Approve each permission request the turn raises until the edit is on disk.
    const dialogOpen = (): boolean => term.text().includes('Permission required');
    const dialogDetail = (): string => (/\b(Read|Edit) file\b/.exec(term.text())?.[0] ?? '');
    while (!(await isApplied())) {
      await waitFor(() => dialogOpen() || isApplied(), 'permission dialog or applied edit');
      if (!dialogOpen()) break;
      const before = dialogDetail();
      term.feedKey('y');
      // The next request may open at once, so wait for the dialog to change.
      await waitFor(() => !dialogOpen() || dialogDetail() !== before || isApplied(), 'next permission request');
    }
    await waitFor(() => term.text().includes('Fixed add()'), 'streamed reply');

    term.feedText('/undo');
    term.feedKey('enter');
    await waitFor(async () => (await readMath()) === original, 'undo restores the file');
    await waitFor(() => !term.text().includes('fix the bug in src/math.ts'), 'undo removes the prompt from the screen');
    expect(term.text()).not.toContain('Fixed add()');

    term.feedText('/redo');
    term.feedKey('enter');
    await waitFor(isApplied, 'redo re-applies the file');
    await waitFor(() => term.text().includes('fix the bug in src/math.ts'), 'redo restores the prompt on screen');
    await waitFor(() => term.text().includes('Fixed add()'), 'redo restores the reply on screen');

    term.feedKey('ctrl+c');
    expect(await exit).toBe(0);
  }, 20_000);
});
