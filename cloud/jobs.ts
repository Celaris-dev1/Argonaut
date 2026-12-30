/**
 * jobs — who may run a cloud job, when it gets a computer, and what became of it.
 *
 * One instance owns every job, so nothing is counted twice. It never waits for a job:
 * the computer reports back by itself, and `tick` runs once a minute to catch the ones that did not.
 */
import { hostsFor, START, TAIL } from './box-script.ts';
import { BoxesBusy, type Boxes } from './boxlite.ts';
import type { JobOwner } from './key.ts';

export type JobState = 'waiting' | 'starting' | 'working' | 'done' | 'time' | 'failed' | 'stopped';

export interface JobView {
  id: string;
  state: JobState;
  project: string;
  prompt: string;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  files: number;
  summary: string;
  /** How many jobs get a computer before this one, while it waits. */
  ahead?: number;
}

export interface NewJob {
  id: string;
  uid: string;
  email: string;
  paid: boolean;
  project: string;
  prompt: string;
  model: string;
  languages: string[];
}

/** What the scheduler needs from its surroundings; tests pass their own. */
export interface World {
  sql(query: string, ...values: Array<string | number | null>): Array<Record<string, any>>;
  boxes: Boxes;
  /** A key that can use the models as the person who started the job, and nothing else. */
  mint(owner: JobOwner): Promise<string>;
  /** Forget the uploaded project. */
  forget(id: string): Promise<void>;
  now(): number;
  wake(at: number): Promise<void>;
}

export const PLANS = {
  free: { together: 1, seconds: 30 * 60 },
  paid: { together: 3, seconds: 2 * 60 * 60 },
};
/** Computers for everyone together. BoxLite gives us 30; the rest can be reserved for one person with `reserve`. */
export const MAX_BOXES = 25;
export const MAX_WAITING = 3;
export const MAX_A_DAY = 30;
export const KEEP_MS = 7 * 86_400_000;
const MINUTE = 60_000;
/** Time the computer has beyond the job's own limit to send its result. */
const GRACE_S = 180;
const MAX_TRIES = 3;
const BOX_PREFIX = 'argonaut-job-';
const RUNNING = `('starting','working')`;

export const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class Refused extends Error {}

export class Jobs {
  private pumping: Promise<void> | null = null;
  private again = false;

  constructor(private readonly w: World) {
    w.sql(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, email TEXT NOT NULL, paid INTEGER NOT NULL, project TEXT NOT NULL,
      prompt TEXT NOT NULL, model TEXT NOT NULL, languages TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, started INTEGER,
      ended INTEGER, box TEXT, key_hash TEXT, tries INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '')`);
    w.sql('CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  setting(name: string): string | undefined {
    return this.w.sql('SELECT value FROM settings WHERE name = ?', name)[0]?.value;
  }

  set(name: string, value: string): void {
    this.w.sql('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', name, value);
  }

  /** Give a person computers of their own, outside the shared ones. 0 takes them back. */
  reserve(uid: string, computers: number): void {
    this.set(`reserved:${uid}`, String(computers));
  }

  private reserved(uid: string): number {
    return Number(this.setting(`reserved:${uid}`) ?? 0);
  }

  /** Throws a message for the person when they cannot start another job now. */
  check(uid: string): void {
    if (this.setting('off') === '1') throw new Refused('Cloud jobs are paused right now. Try again later.');
    const count = (where: string, ...values: number[]): number =>
      this.w.sql(`SELECT COUNT(*) AS n FROM jobs WHERE uid = ? AND ${where}`, uid, ...values)[0]!.n;
    if (count(`state = 'waiting'`) >= MAX_WAITING) throw new Refused(`You already have ${MAX_WAITING} cloud jobs waiting.`);
    if (this.reserved(uid) === 0 && count('created > ?', this.w.now() - 86_400_000) >= MAX_A_DAY) throw new Refused(`You can start ${MAX_A_DAY} cloud jobs a day.`);
  }

  async create(job: NewJob): Promise<JobView> {
    this.check(job.uid);
    this.w.sql(
      `INSERT INTO jobs (id, uid, email, paid, project, prompt, model, languages, state, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)`,
      job.id, job.uid, job.email, job.paid || this.reserved(job.uid) > 0 ? 1 : 0, job.project, job.prompt, job.model, job.languages.join(' '), this.w.now(),
    );
    await this.pump();
    return this.view(this.row(job.uid, job.id)!);
  }

  list(uid: string): JobView[] {
    return this.w
      .sql('SELECT * FROM jobs WHERE uid = ? AND created > ? ORDER BY created DESC LIMIT 20', uid, this.w.now() - KEEP_MS)
      .map((r) => this.view(r));
  }

  get(uid: string, id: string): JobView | null {
    const row = this.row(uid, id);
    return row ? this.view(row) : null;
  }

  async log(uid: string, id: string): Promise<string> {
    const row = this.row(uid, id);
    if (row?.state !== 'working' || !row.box) return '';
    return this.w.boxes.run(row.box, TAIL).catch(() => '');
  }

  async stop(uid: string, id: string): Promise<JobView | null> {
    const row = this.row(uid, id);
    if (!row) return null;
    if (row.ended === null) await this.end(row, 'stopped', 0, '');
    return this.view(this.row(uid, id)!);
  }

  /** The running job a computer's key belongs to. */
  async byKey(id: string, key: string): Promise<string | null> {
    const row = this.w.sql(`SELECT id FROM jobs WHERE id = ? AND key_hash = ? AND state IN ${RUNNING}`, id, await sha256(key))[0];
    return row ? row.id : null;
  }

  async finished(id: string, state: 'done' | 'time' | 'failed', files: number, summary: string): Promise<void> {
    const row = this.w.sql(`SELECT * FROM jobs WHERE id = ? AND state IN ${RUNNING}`, id)[0];
    if (row) await this.end(row, state, files, summary);
  }

  counts(): Record<string, number> {
    return Object.fromEntries(this.w.sql('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state').map((r) => [r.state, r.n]));
  }

  /** Runs once a minute while anything is going on. */
  async tick(): Promise<void> {
    const now = this.w.now();
    const boxes = await this.w.boxes.list().catch(() => null);
    for (const row of this.w.sql(`SELECT * FROM jobs WHERE state IN ${RUNNING}`)) {
      const late = now > row.started + (PLANS[row.paid ? 'paid' : 'free'].seconds + GRACE_S) * 1000;
      const box = boxes?.find((b) => b.name === BOX_PREFIX + row.id);
      if (late) await this.end(row, 'failed', 0, 'The job ran out of time and could not send its work back.');
      else if (row.state === 'starting' && now - row.started > 3 * MINUTE) this.retry(row, 'The cloud computer did not start.');
      else if (row.state === 'working' && boxes && !box?.up && now - row.started > MINUTE)
        await this.end(row, 'failed', 0, 'The cloud computer stopped before the job was done.');
    }
    // Computers whose job is over or unknown, for example because the reply to `create` was lost.
    for (const box of boxes ?? []) {
      if (!box.name.startsWith(BOX_PREFIX)) continue;
      const row = this.w.sql('SELECT state, started FROM jobs WHERE id = ?', box.name.slice(BOX_PREFIX.length))[0];
      if (!row || !['starting', 'working'].includes(row.state)) await this.w.boxes.remove(box.id).catch(() => false);
    }
    for (const row of this.w.sql('SELECT id FROM jobs WHERE ended IS NOT NULL AND ended < ?', now - KEEP_MS))
      this.w.sql('DELETE FROM jobs WHERE id = ?', row.id);
    await this.pump();
    if (boxes?.some((b) => b.name.startsWith(BOX_PREFIX))) await this.w.wake(now + MINUTE);
  }

  /** Give free computers to the oldest jobs whose owner is under their limit. */
  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      // First, so that a job is picked up again if this instance dies while starting it.
      if (this.w.sql('SELECT 1 FROM jobs WHERE ended IS NULL LIMIT 1').length > 0) await this.w.wake(this.w.now() + MINUTE);
      do {
        this.again = false;
        for (let row = this.next(); row; row = this.next()) if (!(await this.start(row))) break;
      } while (this.again);
    })();
    try {
      await this.pumping;
    } finally {
      this.pumping = null;
    }
  }

  private next(): Record<string, any> | undefined {
    if (this.setting('off') === '1') return undefined;
    const running = this.w.sql(`SELECT uid FROM jobs WHERE state IN ${RUNNING}`);
    const shared = running.filter((r) => this.reserved(r.uid) === 0).length;
    return this.w.sql(`SELECT * FROM jobs WHERE state = 'waiting' ORDER BY created`).find((r) => {
      const own = this.reserved(r.uid);
      const mine = running.filter((o) => o.uid === r.uid).length;
      return own > 0 ? mine < own : shared < MAX_BOXES && mine < PLANS[r.paid ? 'paid' : 'free'].together;
    });
  }

  /** False when no computer is to be had now, so the others wait too. */
  private async start(row: Record<string, any>): Promise<boolean> {
    const started = this.w.now();
    const { seconds } = PLANS[row.paid ? 'paid' : 'free'];
    const key = await this.w.mint({ uid: row.uid, email: row.email, job: row.id, exp: started + (seconds + GRACE_S) * 1000 });
    this.w.sql(`UPDATE jobs SET state = 'starting', started = ?, key_hash = ?, tries = tries + 1 WHERE id = ?`, started, await sha256(key), row.id);
    let box: string | undefined;
    try {
      box = await this.w.boxes.create(BOX_PREFIX + row.id, { key, keyHost: 'argoai.top', hosts: hostsFor(row.languages.split(' ')), lifeSeconds: seconds + 2 * GRACE_S });
      this.w.sql('UPDATE jobs SET box = ? WHERE id = ?', box, row.id);
      await this.w.boxes.run(box, START, { JOB: row.id, MODEL: row.model, PROMPT: row.prompt, SECONDS_LEFT: String(seconds) });
    } catch (e) {
      const mine = this.w.sql('SELECT * FROM jobs WHERE id = ?', row.id)[0];
      if (box) await this.w.boxes.remove(box).catch(() => false);
      if (mine?.state === 'starting') this.retry(mine, 'The cloud computer did not start.', e instanceof BoxesBusy);
      return false;
    }
    this.w.sql(`UPDATE jobs SET state = 'working' WHERE id = ? AND state = 'starting'`, row.id);
    // Stopped while it was starting.
    if (this.w.sql('SELECT ended FROM jobs WHERE id = ?', row.id)[0]?.ended !== null) await this.w.boxes.remove(box).catch(() => false);
    return true;
  }

  private retry(row: Record<string, any>, why: string, busy = false): void {
    if (busy || row.tries < MAX_TRIES)
      this.w.sql(`UPDATE jobs SET state = 'waiting', started = NULL, box = NULL, key_hash = NULL, tries = ? WHERE id = ?`, busy ? row.tries - 1 : row.tries, row.id);
    else this.w.sql(`UPDATE jobs SET state = 'failed', ended = ?, key_hash = NULL, summary = ? WHERE id = ?`, this.w.now(), why, row.id);
  }

  private async end(row: Record<string, any>, state: JobState, files: number, summary: string): Promise<void> {
    this.w.sql('UPDATE jobs SET state = ?, ended = ?, files = ?, summary = ?, key_hash = NULL WHERE id = ?', state, this.w.now(), files, summary, row.id);
    await this.w.forget(row.id).catch(() => {});
    // A computer that is still being removed is caught by the next tick.
    if (row.box) await this.w.boxes.remove(row.box).catch(() => false);
    await this.w.wake(this.w.now() + MINUTE);
    await this.pump();
  }

  private row(uid: string, id: string): Record<string, any> | undefined {
    if (!/^[0-9a-f]{4,8}$/.test(id)) return undefined;
    const rows = this.w.sql(`SELECT * FROM jobs WHERE uid = ? AND id LIKE ? LIMIT 2`, uid, `${id}%`);
    return rows.length === 1 ? rows[0] : undefined;
  }

  private view(r: Record<string, any>): JobView {
    const view: JobView = {
      id: r.id, state: r.state, project: r.project, prompt: r.prompt, createdAt: r.created, startedAt: r.started,
      endedAt: r.ended, files: r.files, summary: r.summary,
    };
    if (r.state === 'waiting') view.ahead = this.w.sql(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'waiting' AND created < ?`, r.created)[0]!.n;
    return view;
  }
}
