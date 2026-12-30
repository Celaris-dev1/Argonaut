import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cloudMain, isSecretPath, parseCloudArgs, snapshot, toBranch } from '../src/cli/cloud.ts';

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'argonaut-cloud-test-'));
  made.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A project with a commit, then uncommitted work, ignored files and secrets. */
function project(): string {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  writeFileSync(join(dir, 'gone.txt'), 'old\n');
  writeFileSync(join(dir, 'tool.py'), '');
  writeFileSync(join(dir, '.env'), 'KEY=committed\n');
  writeFileSync(join(dir, '.gitignore'), 'build/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n');
  rmSync(join(dir, 'gone.txt'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'src', 'secret-utils.ts'), 'export {};\n');
  writeFileSync(join(dir, 'server.pem'), 'private\n');
  writeFileSync(join(dir, 'build', 'out.js'), 'x\n');
  return dir;
}

/** What the cloud computer does with a bundle: open it, change files, make a patch. */
function inCloud(bundle: Uint8Array, change: (dir: string) => void): { files: string[]; patch: Uint8Array } {
  const dir = tmp();
  writeFileSync(join(dir, 'project.bundle'), bundle);
  const ref = git(dir, 'bundle', 'list-heads', 'project.bundle').trim().split(' ')[1]!;
  git(dir, 'init', '-q', '-b', 'main', 'p');
  const p = join(dir, 'p');
  git(p, 'config', 'core.autocrlf', 'false');
  git(p, 'fetch', '-q', '../project.bundle', ref);
  git(p, 'reset', '-q', '--hard', 'FETCH_HEAD');
  expect(git(p, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  const files = git(p, 'ls-files').trim().split('\n');
  change(p);
  git(p, 'add', '-A');
  const r = spawnSync('git', ['diff', '--cached', '--binary', 'HEAD'], { cwd: p });
  return { files, patch: new Uint8Array(r.stdout) };
}

describe('what is sent', () => {
  test('secret files stay, code and examples go', () => {
    for (const p of ['.env', 'apps/web/.env.local', 'certs/prod.pem', 'id_ed25519', '.aws/credentials', 'config/secrets.yaml', 'credentials.json', '.npmrc'])
      expect(isSecretPath(p)).toBe(true);
    for (const p of ['.env.example', 'src/secret-utils.ts', 'credentials_form.py', 'src/index.ts']) expect(isSecretPath(p)).toBe(false);
  });

  test('the files as they are now, without history, ignored files and secrets', () => {
    const dir = project();
    const before = git(dir, 'status', '--porcelain');
    const shot = snapshot(dir);
    expect(shot.secrets.sort()).toEqual(['.env', 'server.pem']);
    expect(git(dir, 'status', '--porcelain')).toBe(before);
    expect(git(dir, 'for-each-ref', 'refs/argonaut')).toBe('');
    const { files } = inCloud(shot.bundle, () => {});
    expect(files.sort()).toEqual(['.gitignore', 'a.txt', 'src/secret-utils.ts', 'tool.py']);
    expect(shot.files).toBe(4);
    expect(shot.languages).toEqual(['python']);
    // The new secret file is not in the local commit either; the committed one still is.
    const kept = git(dir, 'ls-tree', '-r', '--name-only', shot.commit).trim().split('\n');
    expect(kept).toContain('.env');
    expect(kept).not.toContain('server.pem');
  });

  test('without uncommitted work it is just the last commit', () => {
    const dir = project();
    git(dir, 'checkout', '-q', '.');
    git(dir, 'clean', '-fdq');
    expect(snapshot(dir).commit).toBe(git(dir, 'rev-parse', 'HEAD').trim());
  });

  test('from a folder inside the project, all of it is sent', () => {
    const dir = project();
    expect(snapshot(join(dir, 'src')).files).toBe(4);
  });

  test('needs a git project with a commit', () => {
    const dir = tmp();
    expect(() => snapshot(dir)).toThrow('git init');
    git(dir, 'init', '-q');
    expect(() => snapshot(dir)).toThrow('Commit your files');
  });
});

describe('arguments', () => {
  test('commands and tasks', () => {
    expect(parseCloudArgs([])).toEqual({ kind: 'list' });
    expect(parseCloudArgs(['pull'])).toEqual({ kind: 'pull', id: undefined });
    expect(parseCloudArgs(['stop', '7f3a9c21'])).toEqual({ kind: 'stop', id: '7f3a9c21' });
    expect(parseCloudArgs(['--', 'watch 7f3a'])).toEqual({ kind: 'watch', id: '7f3a' });
    expect(parseCloudArgs(['stop', 'using', 'tabs'])).toMatchObject({ kind: 'start', prompt: 'stop using tabs' });
    expect(parseCloudArgs(['stop tabs'])).toMatchObject({ kind: 'start', prompt: 'stop tabs' });
    expect(parseCloudArgs(['fix it', '--model', 'x', '-n'])).toEqual({ kind: 'start', prompt: 'fix it', model: 'x', dryRun: true });
    expect(parseCloudArgs(['--nope'])).toMatchObject({ kind: 'wrong' });
    expect(parseCloudArgs(['--dry-run'])).toMatchObject({ kind: 'wrong' });
  });
});

/** A server with one job that does what `change` does. */
function cloud(change: (dir: string) => void) {
  const calls: Array<{ method: string; path: string; auth: string }> = [];
  const state = { job: null as any, result: new Uint8Array(), polls: 0, spec: null as any };
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname.replace('/cli/cloud/jobs', '');
    const headers = new Headers(init.headers);
    calls.push({ method: init.method!, path, auth: headers.get('authorization')! });
    if (init.method === 'POST' && path === '') {
      state.spec = JSON.parse(Buffer.from(headers.get('x-argonaut-job')!, 'base64').toString());
      const { patch } = inCloud(new Uint8Array(init.body as Uint8Array), change);
      state.result = new Uint8Array([...new TextEncoder().encode('{"summary":"Did \\u001b[2Jit."}\n'), ...patch]);
      state.job = { id: '7f3a9c21', state: 'working', project: 'p', prompt: state.spec.prompt, createdAt: 1, startedAt: Date.now() - 65_000, endedAt: null, files: 0, summary: '' };
      return Response.json({ job: state.job }, { status: 201 });
    }
    if (path === '') return Response.json({ jobs: state.job ? [state.job] : [] });
    if (path.endsWith('/log')) {
      const log = ['one\n', 'one\ntwo\n', ''][state.polls++]!;
      if (log === '') state.job = { ...state.job, state: 'done', endedAt: Date.now(), files: 2, summary: 'Did it.' };
      return Response.json({ job: state.job, log });
    }
    if (path.endsWith('/result')) return new Response(state.result);
    if (path.endsWith('/stop')) state.job = { ...state.job, state: 'stopped', endedAt: Date.now() };
    return state.job ? Response.json({ job: state.job }) : Response.json({ error: { message: 'There is no cloud job.' } }, { status: 404 });
  };
  return { calls, state, fetchFn };
}

async function run(argv: string[], cwd: string, over: object): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const env = { HOME: tmp(), ARGO_HOME: tmp() };
  const code = await cloudMain(argv, { cwd, env, token: 'agt_x', out: (s) => (out += s), err: (s) => (err += s), sleep: async () => {}, ...over });
  return { code, out, err };
}

describe('a job from start to branch', () => {
  test('start, watch, pull; the working folder is never touched', async () => {
    const dir = project();
    const status = git(dir, 'status', '--porcelain');
    const server = cloud((p) => {
      writeFileSync(join(p, 'a.txt'), 'hello\ncloud\n');
      writeFileSync(join(p, 'pic.bin'), new Uint8Array([0, 1, 2, 255]));
    });
    const go = (...argv: string[]) => run(argv, dir, { fetchFn: server.fetchFn });

    const started = await go('make it better\nplease', '--model', 'qwen');
    expect(started).toMatchObject({ code: 0, err: '' });
    expect(started.out).toContain('Not sent: .env, server.pem.');
    expect(started.out).toContain('Started cloud job 7f3a9c21');
    expect(server.state.spec).toMatchObject({ prompt: 'make it better\nplease', model: 'argo/qwen' });
    expect(server.calls[0]!.auth).toBe('Bearer agt_x');

    expect((await go('list')).out).toContain('7f3a9c21  working      1 min       make it better please');
    expect((await go('pull', '7f3a9c21')).err).toContain('still working');
    const watched = await go('watch');
    expect(watched.out).toStartWith('one\ntwo\nCloud job 7f3a9c21: done\n\nDid it.');
    expect(watched.out).toContain('2 files changed');

    const pulled = await go('pull');
    expect(pulled.out).toBe('Did it.\n\n2 files changed, on branch argonaut/cloud-7f3a9c21\n');
    expect(git(dir, 'show', 'argonaut/cloud-7f3a9c21:a.txt')).toBe('hello\ncloud\n');
    expect(git(dir, 'log', '--format=%s', 'argonaut/cloud-7f3a9c21').trim().split('\n')).toEqual(['make it better', 'Uncommitted work', 'init']);
    expect((await go('pull')).out).toContain('argonaut/cloud-7f3a9c21-2');
    expect(git(dir, 'status', '--porcelain')).toBe(status);
    expect(git(dir, 'branch', '--show-current').trim()).toBe('main');

    // In another project the changes land in a file instead.
    const other = project();
    const elsewhere = await run(['pull'], other, { fetchFn: server.fetchFn });
    expect(elsewhere.out).toContain('argonaut-cloud-7f3a9c21.patch');
    expect(readFileSync(join(other, 'argonaut-cloud-7f3a9c21.patch'), 'utf8')).toContain('+cloud');
  }, 30_000); // dozens of git commands, slow on a busy Windows machine

  test('stop, and nothing to pull', async () => {
    const dir = project();
    const server = cloud(() => {});
    const go = (...argv: string[]) => run(argv, dir, { fetchFn: server.fetchFn });
    await go('x y');
    expect((await go('stop')).out).toBe('Stopped cloud job 7f3a9c21.\n');
    expect((await go('stop')).err).toContain('No cloud job is running');
    expect((await go('pull')).err).toContain('No cloud job has changes');
  });

  test('a patch cannot write into .git or outside the project', () => {
    const dir = project();
    git(dir, 'update-ref', 'refs/argonaut/cloud/aaaa', 'HEAD');
    for (const path of ['.git/hooks/pre-commit', '../outside.txt']) {
      const patch = `diff --git a/${path} b/${path}\nnew file mode 100755\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
      expect(() => toBranch(dir, {}, { id: 'aaaa', prompt: 'x' }, new TextEncoder().encode(patch))).toThrow();
    }
    expect(existsSync(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
  });
});

describe('messages', () => {
  test('signed out, server refusals, no server, dry run', async () => {
    const dir = project();
    const never = async (): Promise<Response> => {
      throw new Error('must not be called');
    };
    expect((await run(['x y'], dir, { token: null, fetchFn: never })).err).toContain('argonaut login');
    expect((await run(['x y', '--dry-run'], dir, { token: null, fetchFn: never })).out).toStartWith('Would send 4 files');
    const full = async () => Response.json({ error: { message: 'You already have 3 cloud jobs waiting.' } }, { status: 429 });
    expect(await run(['x y'], dir, { fetchFn: full })).toMatchObject({ code: 1, err: 'argonaut cloud: You already have 3 cloud jobs waiting.\n' });
    expect((await run(['list'], dir, { fetchFn: never })).err).toContain('Could not reach');
    expect((await run(['--nope'], dir, { fetchFn: never })).code).toBe(2);
  });
});
