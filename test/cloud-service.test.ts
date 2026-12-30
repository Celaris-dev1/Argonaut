import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { hostsFor, START } from '../cloud/box-script.ts';
import { boxlite, BoxesBusy } from '../cloud/boxlite.ts';
import { openKey, sealKey } from '../cloud/key.ts';
import { Jobs, MAX_A_DAY, MAX_BOXES, MAX_WAITING, type NewJob } from '../cloud/jobs.ts';

/** A provider in memory, a clock that only moves when told, and a real SQLite database. */
function world() {
  const db = new Database(':memory:');
  const up = new Map<string, { name: string; up: boolean; key: string; life: number }>();
  const keys = new Map<string, any>();
  const w = {
    db, up, keys, clock: 1_000_000_000_000, fail: null as Error | null, removes: true, wakes: [] as number[], forgotten: [] as string[], env: {} as any,
  };
  let n = 0;
  const jobs = new Jobs({
    sql: (q, ...v) => db.query(q).all(...v) as any[],
    boxes: {
      async create(name, o) {
        if (w.fail) throw w.fail;
        const id = `box${++n}`;
        up.set(id, { name, up: true, key: o.key, life: o.lifeSeconds });
        return id;
      },
      async run(_id, _script, env) {
        if (env) w.env = env;
        return 'log line\n';
      },
      list: async () => [...up].map(([id, b]) => ({ id, name: b.name, up: b.up })),
      remove: async (id) => (w.removes ? up.delete(id) || true : false),
    },
    mint: async (owner) => {
      const key = await sealKey('s', owner);
      keys.set(key, owner);
      return key;
    },
    forget: async (id) => void w.forgotten.push(id),
    now: () => w.clock,
    wake: async (at) => void w.wakes.push(at),
  });
  let i = 0;
  const add = (uid: string, over: Partial<NewJob> = {}) => {
    w.clock += 1;
    return jobs.create({ id: (++i).toString(16).padStart(8, '0'), uid, email: '', paid: false, project: 'p', prompt: 'do it', model: '', languages: [], ...over });
  };
  return { w, jobs, add };
}

describe('cloud jobs', () => {
  test('a job gets a computer, a key of its own, and everything is cleaned up at the end', async () => {
    const { w, jobs, add } = world();
    const job = await add('ann', { model: 'argo/x', prompt: 'fix "it" $HOME' });
    expect(job.state).toBe('working');
    expect(w.env).toMatchObject({ JOB: job.id, MODEL: 'argo/x', PROMPT: 'fix "it" $HOME', SECONDS_LEFT: '1800' });
    const { key } = [...w.up.values()][0]!;
    expect(w.keys.get(key)).toEqual({ uid: 'ann', email: '', job: job.id, exp: w.clock + 1_980_000 });
    expect(await jobs.byKey(job.id, key)).toBe(job.id);
    expect(await jobs.byKey(job.id, 'ajt_other')).toBeNull();

    await jobs.finished(job.id, 'done', 4, 'Fixed.');
    expect(jobs.get('ann', job.id)).toMatchObject({ state: 'done', files: 4, summary: 'Fixed.' });
    expect(w.up.size).toBe(0);
    expect(w.forgotten).toEqual([job.id]);
    expect(await jobs.byKey(job.id, key)).toBeNull();
    await jobs.finished(job.id, 'failed', 0, 'late'); // A second report changes nothing.
    expect(jobs.get('ann', job.id)!.state).toBe('done');
  });

  test('one job at a time for free, three when paid, and the next starts by itself', async () => {
    const { jobs, add } = world();
    const first = await add('ann');
    const second = await add('ann');
    expect(second).toMatchObject({ state: 'waiting', ahead: 0 });
    expect((await add('bob')).state).toBe('working');
    for (let i = 0; i < 3; i++) expect((await add('pat', { paid: true })).state).toBe('working');
    expect((await add('pat', { paid: true })).state).toBe('waiting');
    await jobs.finished(first.id, 'done', 0, '');
    expect(jobs.get('ann', second.id)!.state).toBe('working');
  });

  test('never more computers than allowed, also when many people start at once', async () => {
    const { w, jobs, add } = world();
    const all = await Promise.all(Array.from({ length: MAX_BOXES + 5 }, (_, i) => add(`p${i}`)));
    expect(w.up.size).toBe(MAX_BOXES);
    const waiting = all.map((j, i) => jobs.get(`p${i}`, j.id)!).filter((j) => j.state === 'waiting');
    expect(waiting.map((j) => j.ahead)).toEqual([0, 1, 2, 3, 4]);
  });

  test('reserved computers are there even when all the shared ones are taken', async () => {
    const { w, jobs, add } = world();
    jobs.reserve('own', 5);
    for (let i = 0; i < MAX_BOXES; i++) await add(`p${i}`);
    expect((await add('late')).state).toBe('waiting');
    for (let i = 0; i < 5; i++) expect((await add('own')).state).toBe('working');
    expect(w.env.SECONDS_LEFT).toBe('7200');
    expect((await add('own')).state).toBe('waiting');
    expect(w.up.size).toBe(MAX_BOXES + 5);
    expect(jobs.list('late')[0]!.state).toBe('waiting');
  });

  test('refuses too many waiting jobs and too many in a day', async () => {
    const { w, jobs, add } = world();
    for (let i = 0; i <= MAX_WAITING; i++) await add('ann');
    await expect(add('ann')).rejects.toThrow('waiting');
    for (let i = 0; i < MAX_A_DAY; i++) await jobs.finished((await add('bob')).id, 'done', 0, '');
    await expect(add('bob')).rejects.toThrow('a day');
    w.clock += 86_400_001;
    expect((await add('bob')).state).toBe('working');
  });

  test('people cannot see or stop the jobs of others', async () => {
    const { jobs, add } = world();
    const job = await add('ann');
    expect(jobs.get('bob', job.id)).toBeNull();
    expect(await jobs.stop('bob', job.id)).toBeNull();
    expect(await jobs.log('bob', job.id)).toBe('');
    expect(jobs.list('bob')).toEqual([]);
    expect(jobs.get('ann', '%%%%')).toBeNull();
    expect((await jobs.stop('ann', job.id.slice(0, 8)))!.state).toBe('stopped');
  });

  test('a busy provider keeps jobs waiting; a broken start is tried three times', async () => {
    const { w, jobs, add } = world();
    w.fail = new BoxesBusy('429');
    const job = await add('ann');
    for (let i = 0; i < 5; i++) await jobs.tick();
    expect(jobs.get('ann', job.id)!.state).toBe('waiting');
    w.fail = new Error('400');
    for (let i = 0; i < 3; i++) await jobs.tick();
    expect(jobs.get('ann', job.id)).toMatchObject({ state: 'failed', summary: 'The cloud computer did not start.' });
    w.fail = null;
    expect((await add('ann')).state).toBe('working');
  });

  test('the minute check ends jobs that ran too long or lost their computer, and strays', async () => {
    const { w, jobs, add } = world();
    const late = await add('ann');
    const lost = await add('bob');
    w.up.set('stray', { name: 'argonaut-job-ffffffff', up: true, key: '', life: 0 });
    w.up.set('mine', { name: 'something-else', up: true, key: '', life: 0 });
    [...w.up.values()].find((b) => b.name.endsWith(lost.id))!.up = false;
    w.clock += 120_000;
    await jobs.tick();
    expect(jobs.get('bob', lost.id)!.state).toBe('failed');
    expect(jobs.get('ann', late.id)!.state).toBe('working');
    expect(w.up.has('stray')).toBe(false);
    w.clock += 32 * 60_000;
    await jobs.tick();
    expect(jobs.get('ann', late.id)).toMatchObject({ state: 'failed' });
    expect([...w.up.keys()]).toEqual(['mine']);
  });

  test('a computer that is slow to go away is removed later', async () => {
    const { w, jobs, add } = world();
    const job = await add('ann');
    w.removes = false;
    await jobs.finished(job.id, 'done', 0, '');
    expect(w.up.size).toBe(1);
    w.removes = true;
    await jobs.tick();
    expect(w.up.size).toBe(0);
  });

  test('switched off, nothing new starts', async () => {
    const { jobs, add } = world();
    jobs.set('off', '1');
    await expect(add('ann')).rejects.toThrow('paused');
    jobs.set('off', '0');
    expect((await add('ann')).state).toBe('working');
  });

  test('old jobs are forgotten after a week', async () => {
    const { w, jobs, add } = world();
    const job = await add('ann');
    await jobs.stop('ann', job.id);
    w.clock += 8 * 86_400_000;
    await jobs.tick();
    expect(jobs.list('ann')).toEqual([]);
  });
});

test('a key opens only with the right secret, unchanged and in time', async () => {
  const owner = { uid: 'ann', email: 'ann@example.com', job: 'aa', exp: Date.now() + 60_000 };
  const key = await sealKey('s', owner);
  expect(key).toMatch(/^ajt_[\w-]+$/);
  expect(await openKey('s', key)).toEqual(owner);
  expect(await openKey('other', key)).toBeNull();
  expect(await openKey('', key)).toBeNull();
  expect(await openKey('s', key.slice(0, 40) + (key[40] === 'A' ? 'B' : 'A') + key.slice(41))).toBeNull();
  expect(await openKey('s', 'ajt_%%%')).toBeNull();
  expect(await openKey('s', await sealKey('s', { ...owner, exp: Date.now() - 1 }))).toBeNull();
});

test('a job reaches the registries of its own languages, never more than ten places', () => {
  for (const languages of [[], ['node'], ['java', 'rust'], ['node', 'python', 'rust', 'go', 'java'], ['nope', 'constructor']]) {
    const hosts = hostsFor(languages);
    expect(hosts.length).toBe(10);
    expect(hosts[0]).toBe('argoai.top');
  }
  expect(hostsFor(['java'])).toContain('repo1.maven.org');
  expect(hostsFor(['rust', 'go'])).toContain('proxy.golang.org');
});

describe('boxlite', () => {
  test('creates a closed computer whose key stays outside it', async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const boxes = boxlite('k', async (url, init) => {
      calls.push({ url, init });
      return new Response('{"box_id":"b1","status":"running"}', { status: 201 });
    });
    expect(await boxes.create('n', { key: 'ajt_1', keyHost: 'argoai.top', hosts: ['argoai.top'], lifeSeconds: 100 })).toBe('b1');
    const body = JSON.parse(calls[0]!.init.body);
    expect(body.network).toEqual({ outbound: { mode: 'enabled', allow_net: ['argoai.top'] }, inbound: { mode: 'disabled' } });
    expect(body.secrets).toEqual([{ name: 'job', value: 'ajt_1', hosts: ['argoai.top'], headers: { Authorization: 'Bearer {value}' } }]);
    expect(JSON.stringify({ ...body, secrets: null })).not.toContain('ajt_1');
  });

  test('reads every page of the list', async () => {
    const boxes = boxlite('k', async (url) =>
      Response.json(url.includes('pageToken=b') ? { boxes: [{ box_id: '2', name: 'y', status: 'stopped' }], next_page_token: null } : { boxes: [{ box_id: '1', name: 'x', status: 'running' }], next_page_token: 'b' }),
    );
    expect(await boxes.list()).toEqual([{ id: '1', name: 'x', up: true }, { id: '2', name: 'y', up: false }]);
  });

  test('tells a full provider from a wrong request', async () => {
    const answer = (status: number) => boxlite('k', async () => new Response('{}', { status }));
    await expect(answer(429).list()).rejects.toBeInstanceOf(BoxesBusy);
    await expect(answer(503).list()).rejects.toBeInstanceOf(BoxesBusy);
    await expect(answer(400).list()).rejects.not.toBeInstanceOf(BoxesBusy);
    expect(await answer(409).remove('b')).toBe(false);
    expect(await answer(404).remove('b')).toBe(true);
  });
});

test.skipIf(process.platform === 'win32')('the script for the computer is valid shell', async () => {
  const inner = /<<'MAIN'\n([\s\S]*?)\nMAIN\n/.exec(START)![1]!;
  for (const script of [START, inner]) {
    const p = Bun.spawn(['bash', '-n'], { stdin: new Blob([script]), stderr: 'pipe' });
    expect(await new Response(p.stderr).text()).toBe('');
  }
});
