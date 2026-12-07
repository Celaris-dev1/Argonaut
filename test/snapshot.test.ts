import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotStore } from '../src/core/snapshot.ts';
import { EventBus } from '../src/core/event-bus.ts';
import { ArgoError } from '../src/core/errors.ts';

const HAS_GIT = Bun.which('git') !== null;

let root: string;
let data: string;
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-snap-'));
  data = join(root, 'data');
  work = join(root, 'project');
  await mkdir(work, { recursive: true });
  await mkdir(data, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed`);
  return out;
}

describe.skipIf(!HAS_GIT)('SnapshotStore', () => {
  test('create captures the work tree and returns metadata', async () => {
    await writeFile(join(work, 'a.txt'), 'one\n');
    const store = new SnapshotStore(data, work);
    const meta = await store.create('ses_1', 'msg_1');

    expect(meta.id.startsWith('snap_')).toBe(true);
    expect(meta.sessionId).toBe('ses_1');
    expect(meta.messageId).toBe('msg_1');
    expect(meta.createdAt).toBeGreaterThan(0);
    expect(await exists(join(data, 'snapshots', 'ses_1', '.git', 'HEAD'))).toBe(true);
  });

  test('emits snapshot.created on the bus when one is passed', async () => {
    await writeFile(join(work, 'a.txt'), 'one\n');
    const bus = new EventBus();
    const seen: Array<{ sessionId: string; snapshotId: string }> = [];
    bus.on('snapshot.created', (p) => seen.push(p));

    const meta = await new SnapshotStore(data, work, bus).create('ses_1', 'msg_1');
    expect(seen).toEqual([{ sessionId: 'ses_1', snapshotId: meta.id }]);
  });

  test('restore reverts edits, recreates deleted files and removes files created later', async () => {
    await writeFile(join(work, 'keep.txt'), 'original\n');
    await writeFile(join(work, 'gone.txt'), 'deleted later\n');
    const store = new SnapshotStore(data, work);
    const meta = await store.create('ses_1', 'msg_1');

    await writeFile(join(work, 'keep.txt'), 'edited\n');
    await rm(join(work, 'gone.txt'));
    await writeFile(join(work, 'new.txt'), 'created later\n');

    const changed = await store.restore(meta.id, { code: true });

    expect(await readFile(join(work, 'keep.txt'), 'utf8')).toBe('original\n');
    expect(await readFile(join(work, 'gone.txt'), 'utf8')).toBe('deleted later\n');
    expect(await exists(join(work, 'new.txt'))).toBe(false);
    expect(changed.sort()).toEqual(
      [join(work, 'gone.txt'), join(work, 'keep.txt'), join(work, 'new.txt')].sort(),
    );
  });

  test('restore with code:false leaves files alone', async () => {
    await writeFile(join(work, 'a.txt'), 'one\n');
    const store = new SnapshotStore(data, work);
    const meta = await store.create('ses_1', 'msg_1');
    await writeFile(join(work, 'a.txt'), 'two\n');

    const changed = await store.restore(meta.id, { code: false });
    expect(changed).toEqual([]);
    expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('two\n');
  });

  test('never touches the user repository', async () => {
    await run(work, ['init', '--quiet']);
    await run(work, ['config', 'user.email', 'me@example.invalid']);
    await run(work, ['config', 'user.name', 'Tester']);
    await writeFile(join(work, 'tracked.txt'), 'v1\n');
    await run(work, ['add', 'tracked.txt']);
    await run(work, ['commit', '-q', '-m', 'init']);
    await writeFile(join(work, 'tracked.txt'), 'v2 dirty\n');

    const headBefore = (await run(work, ['rev-parse', 'HEAD'])).trim();
    const statusBefore = await run(work, ['status', '--porcelain']);
    const indexBefore = await readFile(join(work, '.git', 'index'));

    const store = new SnapshotStore(data, work);
    const meta = await store.create('ses_1', 'msg_1');
    await writeFile(join(work, 'tracked.txt'), 'v3\n');
    await store.restore(meta.id, { code: true });

    expect((await run(work, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect(await run(work, ['status', '--porcelain'])).toBe(statusBefore);
    expect(Buffer.compare(await readFile(join(work, '.git', 'index')), indexBefore)).toBe(0);
    expect((await run(work, ['for-each-ref', 'refs/snapshots/'])).trim()).toBe('');
    expect(await readFile(join(work, 'tracked.txt'), 'utf8')).toBe('v2 dirty\n');
  });

  test('ignored files are not captured and survive a restore', async () => {
    await writeFile(join(work, '.gitignore'), 'secret.log\n');
    await writeFile(join(work, 'a.txt'), 'one\n');
    const store = new SnapshotStore(data, work);
    const meta = await store.create('ses_1', 'msg_1');

    await writeFile(join(work, 'secret.log'), 'local only\n');
    await store.restore(meta.id, { code: true });
    expect(await readFile(join(work, 'secret.log'), 'utf8')).toBe('local only\n');
  });

  test('list returns one session’s snapshots oldest first, and nothing for another session', async () => {
    await writeFile(join(work, 'a.txt'), 'one\n');
    const store = new SnapshotStore(data, work);
    const first = await store.create('ses_1', 'msg_1');
    await writeFile(join(work, 'a.txt'), 'two\n');
    const second = await store.create('ses_1', 'msg_2');

    const listed = await store.list('ses_1');
    expect(listed.map((s) => s.id)).toEqual([first.id, second.id]);
    expect(listed[1]!.messageId).toBe('msg_2');
    expect(await store.list('ses_other')).toEqual([]);
  });

  test('prune keeps the newest N and anything inside the retention window', async () => {
    const store = new SnapshotStore(data, work);
    await writeFile(join(work, 'a.txt'), '1\n');
    const a = await store.create('ses_1', 'm1');
    await writeFile(join(work, 'a.txt'), '2\n');
    const b = await store.create('ses_1', 'm2');
    await writeFile(join(work, 'a.txt'), '3\n');
    const c = await store.create('ses_1', 'm3');

    // Retention of 30 days keeps everything, so nothing is dropped.
    await store.prune(1, 30);
    expect((await store.list('ses_1')).map((s) => s.id)).toEqual([a.id, b.id, c.id]);

    // Zero retention: only the newest N survive.
    await store.prune(1, 0);
    expect((await store.list('ses_1')).map((s) => s.id)).toEqual([c.id]);
  });

  test('restoring an unknown snapshot raises snapshot.not_found', async () => {
    const store = new SnapshotStore(data, work);
    await writeFile(join(work, 'a.txt'), 'x\n');
    await store.create('ses_1', 'm1');
    const err = await store.restore('snap_doesnotexist', { code: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe('snapshot.not_found');
  });

  test('rejects session ids that could escape the snapshots directory', async () => {
    const store = new SnapshotStore(data, work);
    const err = await store.create('../evil', 'm1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe('snapshot.bad_session');
  });
});
