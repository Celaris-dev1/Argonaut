/**
 * End to end, as a user would run it: `argonaut login` against the loopback Argo
 * stub, then a plain `argonaut run -p` that fixes the math-bug fixture. Two real
 * CLI processes; nothing leaves loopback.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { startArgoStub } from '../src/testkit/argo-stub';
import type { ArgoStub } from '../src/testkit/argo-stub';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');

let root: string;
let project: string;
let stub: ArgoStub;
let env: Record<string, string>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-e2e-'));
  project = join(root, 'math-bug');
  await cp(FIXTURE, project, { recursive: true });
  stub = startArgoStub({ pendingPolls: 1 });
  env = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    ARGO_HOME: join(root, 'argo'),
    ARGO_KEYCHAIN_PASS: 'test-pass',
    ARGONAUT_BASE_URL: stub.url,
    ARGONAUT_NO_BROWSER: '1',
  };
});

afterAll(async () => {
  stub.close();
  await rm(root, { recursive: true, force: true });
});

async function cli(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

describe('argo end to end', () => {
  test('login, then a plain run fixes the math bug through the Argo provider', async () => {
    const login = await cli(['login'], root);
    expect(login.err).toBe('');
    expect(login.out).toContain('Signed in');

    // Tool progress goes to stderr; the answer is the result on stdout.
    const run = await cli(['run', '-p', 'fix the bug in src/math.ts'], project);
    expect(run.err).toContain('[tool] edit');
    expect(run.code).toBe(0);
    expect(run.out).toContain('Fixed add()');
    expect(await readFile(join(project, 'src', 'math.ts'), 'utf8')).toContain('return a + b;');

    const chat = stub.records.filter((r) => r.path === '/v1/chat/completions');
    expect(chat.length).toBeGreaterThanOrEqual(2);
    expect(chat.every((r) => r.verified)).toBe(true);
  }, 30_000);

  test('whoami and logout work from the command line', async () => {
    const who = await cli(['whoami'], root);
    expect(who.out).toContain('plan: pro');
    const out = await cli(['logout'], root);
    expect(out.out).toContain('Signed out');
    // Signed out, whoami shows the free anon plan instead of erroring.
    const after = await cli(['whoami'], root);
    expect(after.code).toBe(0);
    expect(after.out).toContain('plan: anon');
    expect(after.out).toContain('Qwen 10M/day, Astra 5M/day');
  }, 30_000);
});
