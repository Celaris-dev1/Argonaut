import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildCloudPayload, cloudMain, isSecretPath } from '../src/cli/cloud.ts';
import type { ArgoFetch } from '../src/providers/argo.ts';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'argonaut-cloud-'));
}

function envFor(home: string): NodeJS.ProcessEnv {
  return { HOME: home, ARGO_HOME: join(home, 'argo') };
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

/** A repo with a committed file + tracked .env, then uncommitted changes. */
function repoWithChanges(): string {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  writeFileSync(join(dir, '.env'), 'API_KEY=original-secret-value\n');
  writeFileSync(join(dir, 'config.ts'), 'export const apiKey = "placeholder";\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n');
  writeFileSync(join(dir, '.env'), 'API_KEY=rotated-secret-value\n');
  writeFileSync(join(dir, 'config.ts'), 'export const apiKey = "sk-live-1234567890";\n');
  writeFileSync(join(dir, 'new.txt'), 'brand new file\n');
  writeFileSync(join(dir, 'notes.pem'), '-----BEGIN PRIVATE KEY-----\nnope\n');
  mkdirSync(join(dir, '.argonaut'));
  writeFileSync(join(dir, '.argonaut', 'goal.json'), JSON.stringify({ objective: 'ship it', steps: ['a'] }));
  return dir;
}

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(status: number, body: string, captured: Captured[]): ArgoFetch {
  return async (url, init) => {
    captured.push({ url, headers: init.headers, body: init.body ?? '' });
    return { status, text: async () => body };
  };
}

describe('cloud handoff packaging', () => {
  test('isSecretPath covers env/keys/credentials but allows .env.example', () => {
    expect(isSecretPath('.env')).toBe(true);
    expect(isSecretPath('apps/web/.env.local')).toBe(true);
    expect(isSecretPath('.env.example')).toBe(false);
    expect(isSecretPath('certs/prod.pem')).toBe(true);
    expect(isSecretPath('id_ed25519')).toBe(true);
    expect(isSecretPath('.aws/credentials')).toBe(true);
    expect(isSecretPath('src/secret-utils.ts')).toBe(true);
    expect(isSecretPath('src/index.ts')).toBe(false);
  });

  test('payload has branch/status/diff/goal, excludes secrets, redacts assignments', () => {
    const dir = repoWithChanges();
    const payload = buildCloudPayload(dir, { prompt: 'finish this', env: envFor(tmp()) });
    expect(payload.kind).toBe('argonaut.cloud-handoff');
    expect(payload.prompt).toBe('finish this');
    expect(payload.goal).toEqual({ objective: 'ship it', steps: ['a'] });
    expect(payload.goalSource).toBe('.argonaut/goal.json');
    expect(payload.git.isRepo).toBe(true);
    expect(payload.git.branch).toBe('main');
    expect(payload.git.head).toMatch(/^[0-9a-f]{40}$/);
    expect(payload.git.diff).toContain('+world');
    expect(payload.git.status).toContain('a.txt');
    expect(payload.git.untrackedFiles).toEqual([
      { path: 'new.txt', content: 'brand new file\n', truncated: false },
    ]);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('rotated-secret-value');
    expect(serialized).not.toContain('sk-live-1234567890');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(payload.git.diff).toContain('[redacted]');
    expect(payload.git.excludedSecretCount).toBeGreaterThanOrEqual(2); // .env + notes.pem
    expect(payload.git.redactionCount).toBeGreaterThanOrEqual(1);
  });

  test('diff is capped with a truncation flag', () => {
    const dir = tmp();
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    writeFileSync(join(dir, 'big.txt'), 'small\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'init');
    writeFileSync(join(dir, 'big.txt'), `${'x'.repeat(300_000)}\n`);
    const payload = buildCloudPayload(dir, { prompt: 'go', env: envFor(tmp()) });
    expect(payload.git.diffTruncated).toBe(true);
    expect(payload.git.diff.length).toBe(200_000);
  });

  test('non-git directory packages prompt/goal only', () => {
    const dir = tmp();
    const payload = buildCloudPayload(dir, { prompt: 'just do it', env: envFor(tmp()) });
    expect(payload.git.isRepo).toBe(false);
    expect(payload.prompt).toBe('just do it');
    expect(payload.goal).toBeNull();
  });
});

describe('cloudMain', () => {
  test('--dry-run prints summary, sends nothing, writes nothing, needs no token', async () => {
    const dir = repoWithChanges();
    const captured: Captured[] = [];
    let out = '';
    let err = '';
    const code = await cloudMain(['--dry-run', 'finish', 'this'], {
      cwd: dir,
      env: envFor(tmp()),
      out: (s) => (out += s),
      err: (s) => (err += s),
      fetchFn: fakeFetch(200, '{}', captured),
      token: null,
    });
    expect(code).toBe(0);
    expect(captured).toHaveLength(0);
    expect(out).toContain('branch: main');
    expect(out).toContain('excluded secret paths:');
    expect(out).toContain('Dry run: nothing sent, nothing written.');
    expect(out).not.toContain('rotated-secret-value');
    expect(err).toBe('');
    expect(existsSync(join(dir, '.argonaut', 'cloud-handoff.json'))).toBe(false);
  });

  test('POSTs payload with Bearer token to the Argo endpoint', async () => {
    const dir = repoWithChanges();
    const captured: Captured[] = [];
    let out = '';
    const code = await cloudMain(['finish this'], {
      cwd: dir,
      env: envFor(tmp()),
      out: (s) => (out += s),
      err: () => {},
      fetchFn: fakeFetch(201, JSON.stringify({ id: 'handoff-1', url: 'https://argoai.top/cloud/handoff-1' }), captured),
      token: 'cli-token-123',
    });
    expect(code).toBe(0);
    expect(out).toContain('Cloud handoff sent.');
    expect(out).toContain('handoff-1');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://argoai.top/cli/cloud-handoff');
    expect(captured[0]?.headers.Authorization).toBe('Bearer cli-token-123');
    const body = JSON.parse(captured[0]?.body ?? '{}') as {
      prompt: string;
      goal: { objective: string };
      git: { branch: string; diff: string };
    };
    expect(body.prompt).toBe('finish this');
    expect(body.goal.objective).toBe('ship it');
    expect(body.git.branch).toBe('main');
    expect(captured[0]?.body).not.toContain('cli-token-123');
    expect(captured[0]?.body).not.toContain('rotated-secret-value');
  });

  test('404 says beta not enabled and packages payload locally', async () => {
    const dir = repoWithChanges();
    let err = '';
    const code = await cloudMain(['finish this'], {
      cwd: dir,
      env: envFor(tmp()),
      out: () => {},
      err: (s) => (err += s),
      fetchFn: fakeFetch(404, 'not found', []),
      token: 'cli-token-123',
    });
    expect(code).toBe(1);
    expect(err).toContain('beta is not enabled server-side yet');
    expect(err).toContain('.argonaut/cloud-handoff.json');
    const packaged = readFileSync(join(dir, '.argonaut', 'cloud-handoff.json'), 'utf8');
    const payload = JSON.parse(packaged) as { prompt: string; git: { branch: string } };
    expect(payload.prompt).toBe('finish this');
    expect(payload.git.branch).toBe('main');
    expect(packaged).not.toContain('cli-token-123');
    expect(packaged).not.toContain('rotated-secret-value');
  });

  test('no sign-in gives a clear login error and does not fetch', async () => {
    const dir = repoWithChanges();
    const captured: Captured[] = [];
    let err = '';
    // token omitted: loads via loadSignIn(getKeychain(env)) against an empty home.
    const code = await cloudMain(['finish this'], {
      cwd: dir,
      env: envFor(tmp()),
      out: () => {},
      err: (s) => (err += s),
      fetchFn: fakeFetch(200, '{}', captured),
    });
    expect(code).toBe(1);
    expect(captured).toHaveLength(0);
    expect(err).toContain('argonaut login');
    expect(existsSync(join(dir, '.argonaut', 'cloud-handoff.json'))).toBe(true);
  });

  test('401 asks for a fresh login; network failure is graceful', async () => {
    const dir = repoWithChanges();
    let err = '';
    const code = await cloudMain(['go'], {
      cwd: dir,
      env: envFor(tmp()),
      out: () => {},
      err: (s) => (err += s),
      fetchFn: fakeFetch(401, '{"error":"bad token"}', []),
      token: 'stale',
    });
    expect(code).toBe(1);
    expect(err).toContain('argonaut login');

    let err2 = '';
    const code2 = await cloudMain(['go'], {
      cwd: dir,
      env: envFor(tmp()),
      out: () => {},
      err: (s) => (err2 += s),
      fetchFn: async () => {
        throw new Error('socket hang up');
      },
      token: 'tok',
    });
    expect(code2).toBe(1);
    expect(err2).toContain('could not reach Argo');
    expect(err2).toContain('.argonaut/cloud-handoff.json');
  });

  test('goal-only handoff works; no prompt and no goal is a usage error', async () => {
    const dir = repoWithChanges();
    const captured: Captured[] = [];
    const code = await cloudMain([], {
      cwd: dir,
      env: envFor(tmp()),
      out: () => {},
      err: () => {},
      fetchFn: fakeFetch(200, '{}', captured),
      token: 'tok',
    });
    expect(code).toBe(0);
    expect(JSON.parse(captured[0]?.body ?? '{}').prompt).toBeNull();

    let err = '';
    const bare = tmp();
    const code2 = await cloudMain(['--dry-run'], {
      cwd: bare,
      env: envFor(tmp()),
      out: () => {},
      err: (s) => (err += s),
      token: null,
    });
    expect(code2).toBe(2);
    expect(err).toContain('.argonaut/goal.json');
  });

  test('--help and unknown options', async () => {
    let out = '';
    expect(await cloudMain(['--help'], { cwd: tmp(), env: envFor(tmp()), out: (s) => (out += s), err: () => {} })).toBe(0);
    expect(out).toContain('Usage: argonaut cloud');
    let err = '';
    expect(
      await cloudMain(['--nope'], { cwd: tmp(), env: envFor(tmp()), out: () => {}, err: (s) => (err += s) }),
    ).toBe(2);
    expect(err).toContain('unknown option');
  });
});
