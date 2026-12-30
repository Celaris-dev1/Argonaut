/**
 * worker — the web side of cloud jobs, at argoai.top/cli/cloud/.
 *
 * People use their `argonaut login` token. A cloud computer uses its job's key, which opens
 * nothing but that job's project and result here, and the models at /v1.
 */
import { DurableObject } from 'cloudflare:workers';

import { boxlite } from './boxlite.ts';
import { Jobs, randomHex, Refused, sha256, type NewJob } from './jobs.ts';
import { sealKey } from './key.ts';

interface Store {
  get(key: string): Promise<{ body: ReadableStream; size: number } | null>;
  put(key: string, body: ReadableStream | null): Promise<unknown>;
  delete(key: string): Promise<void>;
}
interface Env {
  PAYMENTS: { get(key: string): Promise<string | null> };
  FILES: Store;
  JOBS: { idFromName(name: string): unknown; get(id: unknown): any };
  SITE: { fetch(request: Request): Promise<Response> };
  OPS_KEY: string;
  /** Shared with the site, which opens the keys sealed here. */
  CLOUD_JOBS_SECRET: string;
}

const MAX_PROJECT = 25_000_000;
const MAX_RESULT = 11_000_000;
const BASE = '/cli/cloud';
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const no = (message: string, status: number): Response => json({ error: { message } }, status);
const decode = (header: string | null): any => {
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header ?? ''), (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
};

export class CloudJobs extends DurableObject {
  private readonly jobs: Jobs;

  constructor(ctx: any, env: Env) {
    super(ctx, env as any);
    const setting = (name: string): string | undefined => ctx.storage.sql.exec('SELECT value FROM settings WHERE name = ?', name).toArray()[0]?.value;
    this.jobs = new Jobs({
      sql: (query, ...values) => ctx.storage.sql.exec(query, ...values).toArray(),
      boxes: boxlite(undefined, (url, init) => {
        const key = setting('boxlite');
        return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${key}` } });
      }),
      mint: (owner) => sealKey(env.CLOUD_JOBS_SECRET, owner),
      forget: (id) => env.FILES.delete(`project/${id}`),
      now: () => Date.now(),
      wake: async (at) => {
        const set: number | null = await ctx.storage.getAlarm();
        if (set === null || set < Date.now() || set > at) await ctx.storage.setAlarm(at);
      },
    });
  }

  override alarm(): Promise<void> {
    return this.jobs.tick();
  }

  // Errors lose their class on the way out, so a refusal travels as a value.
  async create(job: NewJob): Promise<unknown> {
    try {
      return { job: await this.jobs.create(job) };
    } catch (e) {
      if (e instanceof Refused) return { refused: e.message };
      throw e;
    }
  }
  check(uid: string): string | null {
    if (!this.jobs.setting('boxlite')) return 'Cloud jobs are not open yet.';
    try {
      this.jobs.check(uid);
      return null;
    } catch (e) {
      if (e instanceof Refused) return e.message;
      throw e;
    }
  }
  list(uid: string) { return this.jobs.list(uid); }
  read(uid: string, id: string) { return this.jobs.get(uid, id); }
  log(uid: string, id: string) { return this.jobs.log(uid, id); }
  stop(uid: string, id: string) { return this.jobs.stop(uid, id); }
  byKey(id: string, key: string) { return this.jobs.byKey(id, key); }
  finished(id: string, state: 'done' | 'time' | 'failed', files: number, summary: string) { return this.jobs.finished(id, state, files, summary); }
  counts() { return { ...this.jobs.counts(), off: this.jobs.setting('off') === '1', key: !!this.jobs.setting('boxlite') }; }
  set(name: string, value: string) { this.jobs.set(name, value); }
  reserve(uid: string, computers: number) { this.jobs.reserve(uid, computers); }
  /** A page to enter the BoxLite key once, so that it never passes through a chat. */
  openForm(): string {
    const token = randomHex(24);
    this.jobs.set('form', `${token} ${Date.now() + 86_400_000}`);
    return token;
  }
  formOpen(token: string): boolean {
    const [saved, until] = (this.jobs.setting('form') ?? '').split(' ');
    return token.length === 48 && token === saved && Date.now() < Number(until);
  }
  async saveKey(token: string, key: string): Promise<boolean> {
    if (!this.formOpen(token)) return false;
    try {
      await boxlite(key).list();
    } catch {
      return false;
    }
    this.jobs.set('boxlite', key);
    this.jobs.set('form', '');
    return true;
  }
}

/** The signed-in person behind a request, or null. */
async function person(request: Request, env: Env): Promise<{ uid: string; email: string } | null> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!/^agt_[0-9a-f]{64}$/.test(token)) return null;
  const rec = JSON.parse((await env.PAYMENTS.get(`cli:tok:${await sha256(token)}`)) ?? 'null');
  return rec && rec.exp > Date.now() ? { uid: String(rec.uid), email: String(rec.email ?? '') } : null;
}

async function start(request: Request, env: Env, jobs: any, who: { uid: string; email: string }): Promise<Response> {
  const spec = decode(request.headers.get('x-argonaut-job'));
  const prompt = String(spec?.prompt ?? '').trim();
  if (!prompt || prompt.length > 20_000) return no('Say what the job should do, in at most 20,000 characters.', 400);
  const size = Number(request.headers.get('content-length'));
  if (!request.body || !(size > 0)) return no('The project is missing.', 400);
  if (size > MAX_PROJECT) return no('The project is over 25 MB, which is too large for a cloud job.', 413);
  if (await env.PAYMENTS.get(`cli:ban:${who.uid}`)) return no('This account is blocked from Argonaut.', 403);
  const refused = await jobs.check(who.uid);
  if (refused) return no(refused, 429);
  const me = await env.SITE.fetch(new Request('https://argoai.top/cli/me', { headers: { authorization: request.headers.get('authorization')! } }));
  const plan = me.ok ? ((await me.json()) as { plan?: string }).plan : 'scout';

  const id = randomHex(4);
  await env.FILES.put(`project/${id}`, request.body);
  const made = await jobs.create({
    id, ...who, paid: plan === 'navigator' || plan === 'desktop', prompt,
    project: String(spec.project ?? '').slice(0, 100), model: /^argo\/[\w.:/-]{1,100}$/.test(spec.model ?? '') ? spec.model : '',
    languages: Array.isArray(spec.languages) ? spec.languages.map(String).filter((l: string) => /^[a-z]{1,12}$/.test(l)).slice(0, 10) : [],
  });
  if (!made.refused) return json(made, 201);
  await env.FILES.delete(`project/${id}`);
  return no(made.refused, 429);
}

/** Requests from a cloud computer about its own job. */
async function fromBox(request: Request, env: Env, jobs: any, id: string, what: string, key: string): Promise<Response> {
  if (!(await jobs.byKey(id, key))) return no('This job is over.', 403);
  if (what === 'project' && request.method === 'GET') {
    const file = await env.FILES.get(`project/${id}`);
    return file ? new Response(file.body) : no('Not found.', 404);
  }
  if (what !== 'result' || request.method !== 'POST') return no('Not found.', 404);
  const head = decode(request.headers.get('x-argonaut-result'));
  const size = Number(request.headers.get('content-length'));
  if (!head || !request.body || !(size > 0) || size > MAX_RESULT) return no('Bad result.', 400);
  await env.FILES.put(`result/${id}`, request.body);
  const state = head.state === 'done' || head.state === 'time' ? head.state : 'failed';
  await jobs.finished(id, state, Math.max(0, Number(head.files) || 0), String(head.summary ?? '').slice(0, 600));
  return json({ ok: true });
}

async function keyPage(request: Request, url: URL, jobs: any): Promise<Response> {
  const token = url.searchParams.get('t') ?? '';
  const page = (body: string): Response =>
    new Response(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>BoxLite key</title><style>body{font:16px system-ui;max-width:440px;margin:48px auto;padding:0 16px;color-scheme:light dark}input,button{font:inherit;width:100%;padding:12px;margin:8px 0;box-sizing:border-box}</style>${body}`,
      { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } },
    );
  if (!(await jobs.formOpen(token))) return page('<p>This link has expired.</p>');
  if (request.method !== 'POST')
    return page('<h2>BoxLite key</h2><form method="post"><input name="key" type="password" autocomplete="off" required placeholder="Paste the key"><button>Save</button></form>');
  const key = String((await request.formData()).get('key') ?? '').trim();
  const good = key.length >= 10 && key.length <= 400 && (await jobs.saveKey(token, key));
  return page(good ? '<p>Saved. You can close this page.</p>' : '<p>BoxLite did not accept that key. Go back and try again.</p>');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const jobs = env.JOBS.get(env.JOBS.idFromName('all'));
    const [, id = '', what = ''] = /^\/jobs(?:\/([0-9a-f]{4,8})(?:\/(\w+))?)?$/.exec(url.pathname.slice(BASE.length)) ?? [];
    const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();

    if (url.pathname === `${BASE}/key`) return keyPage(request, url, jobs);
    if (url.pathname === `${BASE}/ops`) {
      if (!env.OPS_KEY || bearer !== env.OPS_KEY) return no('Not found.', 404);
      const act = url.searchParams.get('do');
      if (request.method === 'POST' && (act === 'on' || act === 'off')) await jobs.set('off', act === 'off' ? '1' : '0');
      if (request.method === 'POST' && act === 'reserve') {
        const { uid, computers } = (await request.json()) as { uid: string; computers: number };
        await jobs.reserve(uid, computers);
      }
      if (request.method === 'POST' && act === 'form') return json({ url: `https://argoai.top${BASE}/key?t=${await jobs.openForm()}` });
      return json(await jobs.counts());
    }
    if (!url.pathname.startsWith(`${BASE}/jobs`) || (id === '' && url.pathname !== `${BASE}/jobs`)) return no('Not found.', 404);
    if (bearer.startsWith('ajt_')) return fromBox(request, env, jobs, id, what, bearer);

    const who = await person(request, env);
    if (!who) return no('Your Argonaut sign-in has expired. Run `argonaut login`.', 401);
    if (id === '') {
      if (request.method === 'POST') return start(request, env, jobs, who);
      return json({ jobs: await jobs.list(who.uid) });
    }
    const job = what === 'stop' && request.method === 'POST' ? await jobs.stop(who.uid, id) : await jobs.read(who.uid, id);
    if (!job) return no(`There is no cloud job ${id}.`, 404);
    if (what === 'log') return json({ job, log: await jobs.log(who.uid, id) });
    if (what === 'result') {
      const file = await env.FILES.get(`result/${job.id}`);
      return file ? new Response(file.body, { headers: { 'cache-control': 'no-store' } }) : no('This job has no result.', 404);
    }
    return json({ job });
  },
};

