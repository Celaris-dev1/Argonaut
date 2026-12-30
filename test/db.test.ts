import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db, SCHEMA_VERSION } from '../src/storage/db';
import { MIGRATIONS } from '../src/storage/migrations';
import { ArgoError } from '../src/core/errors';
import { removeDir } from './remove-dir.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-db-'));
});
afterEach(async () => {
  await removeDir(dir);
});

describe('Db', () => {
  test('SCHEMA_VERSION matches highest migration', () => {
    expect(SCHEMA_VERSION).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.version);
  });

  test('several first starts at the same moment all open the database', async () => {
    const script = join(dir, 'open.ts');
    await Bun.write(
      script,
      `import { Db } from ${JSON.stringify(join(import.meta.dir, '../src/storage/db.ts'))};
       const db = new Db(process.argv[2]!);
       db.migrate();
       db.close();`,
    );
    const path = join(dir, 'data', 'test.db');
    const starts = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, script, path], { stdout: 'ignore', stderr: 'pipe' }),
    );
    const errors = await Promise.all(starts.map((p) => new Response(p.stderr).text()));
    expect(errors.join('')).toBe('');
    expect(await Promise.all(starts.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0, 0]);
  }, 30_000);

  test('migrate creates all contract tables and WAL mode', () => {
    const db = new Db(join(dir, 'data', 'test.db'));
    db.migrate();
    const tables = db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .map((r) => r.name);
    for (const t of [
      'sessions',
      'messages',
      'parts',
      'permissions',
      'todos',
      'snapshots_index',
      'migrations',
    ]) {
      expect(tables).toContain(t);
    }
    const mode = db.get<{ journal_mode: string }>('PRAGMA journal_mode');
    expect(mode?.journal_mode).toBe('wal');
    db.close();
  });

  test('migrate is idempotent', () => {
    const db = new Db(join(dir, 'test.db'));
    db.migrate();
    const v1 = db.version();
    db.migrate();
    db.migrate();
    expect(db.version()).toBe(v1);
    expect(v1).toBe(SCHEMA_VERSION);
    db.close();
  });

  test('migrations recorded with version and name', () => {
    const db = new Db(':memory:');
    db.migrate();
    const rows = db.query<{ version: number; name: string }>(
      'SELECT version, name FROM migrations ORDER BY version',
    );
    expect(rows.map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(rows[0]!.name).toBe('initial-schema');
    db.close();
  });

  test('exec/query/get roundtrip with params', () => {
    const db = new Db(':memory:');
    db.migrate();
    db.exec(
      `INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['ses_1', '/proj', 't', 'build', 'm', 1, 1],
    );
    const row = db.get<{ id: string; title: string }>(
      'SELECT id, title FROM sessions WHERE id = ?',
      ['ses_1'],
    );
    expect(row?.title).toBe('t');
    expect(db.get('SELECT id FROM sessions WHERE id = ?', ['nope'])).toBeUndefined();
    expect(db.query<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')[0]!.n).toBe(1);
    db.close();
  });

  test('foreign keys enforced with cascade delete', () => {
    const db = new Db(':memory:');
    db.migrate();
    db.exec(
      `INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at)
       VALUES ('ses_1','/p','','build','',1,1)`,
    );
    db.exec(
      `INSERT INTO messages (id, session_id, role, created_at)
       VALUES ('msg_1','ses_1','user',1)`,
    );
    db.exec(
      `INSERT INTO parts (message_id, idx, type, json)
       VALUES ('msg_1',0,'text','{}')`,
    );
    db.exec(`DELETE FROM sessions WHERE id='ses_1'`);
    expect(db.query('SELECT * FROM messages')).toHaveLength(0);
    expect(db.query('SELECT * FROM parts')).toHaveLength(0);
    db.close();
  });

  test('transaction rolls back on throw', () => {
    const db = new Db(':memory:');
    db.migrate();
    expect(() =>
      db.transaction(() => {
        db.exec(
          `INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at)
           VALUES ('ses_x','/p','','build','',1,1)`,
        );
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.query('SELECT * FROM sessions')).toHaveLength(0);
    db.close();
  });

  test('errors are ArgoError with db.error code', () => {
    const db = new Db(':memory:');
    expect(() => db.exec('SELECT * FROM missing_table')).toThrow(ArgoError);
    let caught: unknown;
    try {
      db.query('SELECT nope FROM nothing');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ArgoError);
    expect((caught as ArgoError).code).toBe('db.error');
    db.close();
  });

  test('schema columns match the contract shape', () => {
    const db = new Db(':memory:');
    db.migrate();
    const cols = (t: string) =>
      db.query<{ name: string }>(`PRAGMA table_info(${t})`).map((r) => r.name);
    expect(cols('sessions')).toEqual(
      expect.arrayContaining([
        'id','project_dir','title','parent_id','agent','model',
        'created_at','updated_at','archived','fork_of',
      ]),
    );
    expect(cols('messages')).toEqual(
      expect.arrayContaining([
        'id','session_id','role','created_at','usage_json','cost_usd',
        'model','agent','parent_message_id',
      ]),
    );
    expect(cols('parts')).toEqual(
      expect.arrayContaining(['message_id','idx','type','json']),
    );
    expect(cols('permissions')).toEqual(
      expect.arrayContaining(['id','session_id','action','pattern','effect','created_at']),
    );
    expect(cols('todos')).toEqual(
      expect.arrayContaining(['session_id','idx','todo_id','json']),
    );
    expect(cols('snapshots_index')).toEqual(
      expect.arrayContaining(['id','session_id','created_at','message_id']),
    );
    db.close();
  });

  test('message role is constrained', () => {
    const db = new Db(':memory:');
    db.migrate();
    db.exec(
      `INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at)
       VALUES ('s','/p','','build','',1,1)`,
    );
    expect(() =>
      db.exec(
        `INSERT INTO messages (id, session_id, role, created_at) VALUES ('m','s','bogus',1)`,
      ),
    ).toThrow(ArgoError);
    db.close();
  });

  test('parts keep insertion order per message', () => {
    const db = new Db(':memory:');
    db.migrate();
    db.exec(
      `INSERT INTO sessions (id, project_dir, title, agent, model, created_at, updated_at)
       VALUES ('s','/p','','build','',1,1)`,
    );
    db.exec(`INSERT INTO messages (id, session_id, role, created_at) VALUES ('m','s','user',1)`);
    for (const i of [2, 0, 1]) {
      db.exec(`INSERT INTO parts (message_id, idx, type, json) VALUES ('m', ?, 'text', '{}')`, [i]);
    }
    const order = db
      .query<{ idx: number }>('SELECT idx FROM parts WHERE message_id=? ORDER BY idx', ['m'])
      .map((r) => r.idx);
    expect(order).toEqual([0, 1, 2]);
    db.close();
  });

  test('version is 0 before migrate and does not throw', () => {
    const db = new Db(':memory:');
    expect(db.version()).toBe(0);
    db.close();
  });

  test('exec accepts an empty params array', () => {
    const db = new Db(':memory:');
    db.migrate();
    db.exec('SELECT 1', []);
    expect(db.get<{ '1': number }>('SELECT 1 AS "1"')?.['1']).toBe(1);
    db.close();
  });

  test('creates parent directories for file db', () => {
    const path = join(dir, 'a', 'b', 'c', 'db.sqlite');
    const db = new Db(path);
    db.migrate();
    expect(db.version()).toBe(SCHEMA_VERSION);
    db.close();
  });

  test('persisted db retains schema across reopen', () => {
    const path = join(dir, 'persist.db');
    const a = new Db(path);
    a.migrate();
    a.close();
    const b = new Db(path);
    b.migrate();
    expect(b.version()).toBe(SCHEMA_VERSION);
    expect(
      b.query("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'"),
    ).toHaveLength(1);
    b.close();
  });
});
