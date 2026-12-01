/**
 * sqlite-db module (contract §0).
 *
 * Thin wrapper over `bun:sqlite` providing:
 *  - WAL journal mode + sane pragmas
 *  - `exec` / `query` / `get` primitives
 *  - versioned, transactional migrations recorded in a `migrations` table
 *
 * Schema ownership: sessions, messages, parts, permissions, todos,
 * snapshots_index (see ./migrations.ts).
 */
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import { MIGRATIONS } from './migrations';

/** Current schema version = highest applied migration version. */
export const SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, m) => Math.max(max, m.version),
  0,
);

export class Db {
  private db: Database;
  private migrated = false;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    try {
      this.db = new Database(path, { create: true });
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    } catch (e) {
      throw new ArgoError(Codes.DbError, `failed to open database at ${path}`, e);
    }
  }

  /** Run a statement (DDL/DML). Params optional. */
  exec(sql: string, params?: unknown[]): void {
    try {
      if (params && params.length > 0) {
        this.db.run(sql, params as SQLiteParameters);
      } else {
        this.db.exec(sql);
      }
    } catch (e) {
      throw new ArgoError(Codes.DbError, `exec failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Return all rows for a query. */
  query<T>(sql: string, params?: unknown[]): T[] {
    try {
      return this.db.prepare(sql).all(params ?? []) as T[];
    } catch (e) {
      throw new ArgoError(Codes.DbError, `query failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Return the first row for a query, or undefined. */
  get<T>(sql: string, params?: unknown[]): T | undefined {
    try {
      return this.db.prepare(sql).get(params ?? []) as T | undefined;
    } catch (e) {
      throw new ArgoError(Codes.DbError, `get failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Run fn inside a transaction; rolls back on throw. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Apply pending migrations in order. Each migration runs in its own
   * transaction and is recorded in `migrations` before commit.
   */
  migrate(): void {
    if (this.migrated) return;
    this.exec(`CREATE TABLE IF NOT EXISTS migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )`);

    const applied = new Set(
      this.query<{ version: number }>('SELECT version FROM migrations').map(
        (r) => r.version,
      ),
    );

    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      const apply = this.db.transaction(() => {
        this.exec(m.sql);
        this.exec(
          'INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, ?)',
          [m.version, m.name, Date.now()],
        );
      });
      try {
        apply();
      } catch (e) {
        throw new ArgoError(
          Codes.DbError,
          `migration ${m.version} (${m.name}) failed`,
          e,
        );
      }
    }
    this.migrated = true;
  }

  /** Highest applied migration version (0 if none). */
  version(): number {
    const row = this.get<{ v: number }>(
      `SELECT COALESCE(MAX(version), 0) AS v FROM migrations`,
    );
    return row?.v ?? 0;
  }

  close(): void {
    this.db.close();
  }
}
