import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db, SCHEMA_VERSION } from '../src/storage/db';
import { MIGRATIONS } from '../src/storage/migrations';
import { ArgoError } from '../src/core/errors';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-db-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Db', () => {
  test('SCHEMA_VERSION matches highest migration', () => {
    expect(SCHEMA_VERSION).toBe(MIGRATIONS[MIGRATIONS.length - 1].version);
  });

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
    expect(rows[0].name).toBe('initial-schema');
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
    expect(db.query('SELECT COUNT(*) AS n FROM sessions')[0].n).toBe(1);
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
    try {
      db.query('SELECT nope FROM nothing');
      expect.unreachable();
    } catch (e) {
      expect((e as ArgoError).code).toBe('db.error');
    }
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
