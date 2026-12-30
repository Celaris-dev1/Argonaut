/**
 * TUI exit test: boots the real `openTui` on a virtual terminal with the real
 * client, core loop and tools, and a scripted provider. Covers the contract's
 * three checks: the prompt renders, a submitted prompt streams the model's reply,
 * and a scripted `edit` raises the permission dialog, which applies the edit once
 * approved. Offline and deterministic.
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

const PROVIDER_ID = 'tuiexit';
const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-tui-exit-'));
  project = join(root, 'math-bug');
  await cp(FIXTURE, project, { recursive: true });
  env = { HOME: root, ARGO_HOME: join(root, 'argo'), ARGO_KEYCHAIN_PASS: 'test-pass' };
});

afterAll(async () => {
  await removeDir(root);
});

/** Poll `check` every 10 ms until it returns true, or fail after `ms`. */
async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('openTui end to end', () => {
  test('renders, streams a reply, and applies an approved edit', async () => {
    const provider = new FakeProvider(PROVIDER_ID, [
      { calls: [{ name: 'read', input: { path: 'src/math.ts' } }] },
      {
        calls: [
          {
            name: 'edit',
            input: { path: 'src/math.ts', old: 'return a * b;', new: 'return a + b;' },
          },
        ],
      },
      { text: 'Fixed add() to sum its arguments.' },
    ]);
    registry.registerInstance(provider);

    const term = new VirtualTerm(110, 32);
    const stderr: string[] = [];
    const exit = openTui({
      cwd: project,
      model: `${PROVIDER_ID}/model`,
      term,
      caps: { trueColor: false, color256: false, images: 'none', osc8: false, mouse: false, screenReader: false },
      tui: {},
      env,
      stderr: { write: (s: string) => stderr.push(s) },
    });

    // 1. The prompt renders.
    await waitFor(() => term.text().trim().length > 0, 'first frame');

    // 2. Submitting a prompt streams the reply into the timeline.
    term.feedText('fix the bug in src/math.ts');
    term.feedKey('enter');

    // 3. Each permission dialog the turn raises is approved once (read, then the edit).
    const dialogOpen = (): boolean => term.text().includes('Permission required');
    // The request's first detail line, e.g. "Read file" or "Edit file".
    const dialogTitle = (): string | null => {
      const lines = term.text().split('\n');
      const at = lines.findIndex((l) => l.includes('Permission required'));
      return at < 0 ? null : (lines[at + 1] ?? '').replace(/[│┌┐└┘─]/g, '').trim();
    };
    const applied = async (): Promise<boolean> =>
      (await readFile(join(project, 'src/math.ts'), 'utf8')).includes('a + b');
    let approvals = 0;
    while (!(await applied())) {
      await waitFor(() => dialogOpen() || applied(), 'permission dialog or applied edit');
      if (!dialogOpen()) break;
      expect(term.text()).toContain('Allow once');
      const before = dialogTitle();
      term.feedKey('y');
      approvals += 1;
      // The next request may open at once, so wait for the title to change.
      await waitFor(() => dialogTitle() !== before || applied(), 'next permission request');
    }
    await waitFor(applied, 'edit applied');
    expect(approvals).toBeGreaterThanOrEqual(1);
    await waitFor(() => term.text().includes('Fixed add()'), 'streamed reply');

    expect(await readFile(join(project, 'src/math.ts'), 'utf8')).toContain('return a + b;');
    expect(provider.requests.length).toBe(3);

    term.feedKey('ctrl+c');
    expect(await exit).toBe(0);
    expect(stderr.join('')).toBe('');
  }, 20_000);
});
