/**
 * boxlite — the cloud computers jobs run on. The only file that knows BoxLite's API.
 */
export interface Boxes {
  /** Create a computer that can reach only `hosts`, with `key` added to requests to `keyHost` outside it. */
  create(name: string, opts: { key: string; keyHost: string; hosts: string[]; lifeSeconds: number }): Promise<string>;
  /** Run a bash script and wait for it. */
  run(id: string, script: string, env?: Record<string, string>): Promise<string>;
  /** Names and ids of every computer that is still up. */
  list(): Promise<Array<{ id: string; name: string; up: boolean }>>;
  /** False when it is still being removed and needs another try. */
  remove(id: string): Promise<boolean>;
}

/** The provider has no computer free now: wait and try again, it is not the job's fault. */
export class BoxesBusy extends Error {}

const SPEC = { image: 'base', cpus: 1, memory_mib: 2048, disk_size_gb: 10 };
const API = 'https://api.boxlite.ai/v1';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function boxlite(key: string | undefined, fetchFn: Fetch = fetch): Boxes {
  async function call(method: string, path: string, body?: unknown, ms = 60_000): Promise<{ status: number; data: any }> {
    const res = await fetchFn(API + path, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* an empty or plain reply: the status says enough */
    }
    return { status: res.status, data };
  }
  const must = (what: string, r: { status: number; data: any }): any => {
    if (r.status < 300) return r.data;
    if (r.status === 429 || r.status === 402 || r.status >= 500) throw new BoxesBusy(`${what}: ${r.status}`);
    throw new Error(`${what}: ${r.status}`);
  };
  return {
    async create(name, opts) {
      const data = must('create', await call('POST', '/boxes', {
        name,
        ...SPEC,
        // Written into the request outside the computer, so code inside never sees it.
        secrets: [{ name: 'job', value: opts.key, hosts: [opts.keyHost], headers: { Authorization: 'Bearer {value}' } }],
        network: { outbound: { mode: 'enabled', allow_net: opts.hosts }, inbound: { mode: 'disabled' } },
        // BoxLite counts a program in the background as idle, so this is the longest a job may take.
        auto_stop: opts.lifeSeconds,
        auto_delete: 60,
      }, 120_000));
      return String(data.box_id);
    },
    async run(id, script, env) {
      const data = must('run', await call('POST', `/boxes/${id}/exec`, {
        command: 'bash', args: ['-c', script], sync: true, timeout_seconds: 30, max_output_bytes: 65_536, ...(env ? { env } : {}),
      }));
      return String(data.stdout ?? '');
    },
    async list() {
      const all: any[] = [];
      let page = '';
      do {
        const data = must('list', await call('GET', `/boxes?pageSize=100${page && `&pageToken=${encodeURIComponent(page)}`}`));
        all.push(...(data.boxes ?? []));
        page = data.next_page_token ?? '';
      } while (page !== '' && all.length < 1000);
      return all.map((b) => ({ id: String(b.box_id), name: String(b.name ?? ''), up: b.status === 'running' }));
    },
    async remove(id) {
      const { status } = await call('DELETE', `/boxes/${id}?force=true`);
      return status < 300 || status === 404;
    },
  };
}
