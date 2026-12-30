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
import { ArgoError } from '../core/errors';
import { MIGRATIONS } from './migrations';

/** Module-local error code (contract Codes has no db entry). */
const DB_ERROR = 'db.error';

/** Current schema version = highest applied migration version. */
export const SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, m) => Math.max(max, m.version),
  0,
);

/** How long to wait for another Argonaut that is writing. */
const BUSY_MS = 5000;

const isBusy = (e: unknown): boolean => String((e as { code?: string }).code).startsWith('SQLITE_BUSY');

export class Db {
  private db: Database;
  private migrated = false;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    try {
      this.db = new Database(path, { create: true });
      // First, so that everything after it waits for another Argonaut instead of failing.
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS};`);
      this.useWal();
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec(`CREATE TABLE IF NOT EXISTS migrations (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )`);
    } catch (e) {
      throw new ArgoError(DB_ERROR, `failed to open database at ${path}`, e);
    }
  }

  /** Switching a new file to WAL does not honour busy_timeout when another process does the same. */
  private useWal(): void {
    const deadline = Date.now() + BUSY_MS;
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        return;
      } catch (e) {
        if (!isBusy(e) || Date.now() > deadline) throw e;
        Bun.sleepSync(20);
      }
    }
  }

  /** Run a statement (DDL/DML). Params optional. */
  exec(sql: string, params?: unknown[]): void {
    try {
      if (params && params.length > 0) {
        this.db.run(sql, bindings(params));
      } else {
        this.db.exec(sql);
      }
    } catch (e) {
      throw new ArgoError(DB_ERROR, `exec failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Return all rows for a query. */
  query<T>(sql: string, params?: unknown[]): T[] {
    try {
      return this.db.prepare(sql).all(...bindings(params)) as T[];
    } catch (e) {
      throw new ArgoError(DB_ERROR, `query failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Return the first row for a query, or undefined. */
  get<T>(sql: string, params?: unknown[]): T | undefined {
    try {
      const row = this.db.prepare(sql).get(...bindings(params));
      return (row === null || row === undefined) ? undefined : (row as T);
    } catch (e) {
      throw new ArgoError(DB_ERROR, `get failed: ${sql.slice(0, 80)}`, e);
    }
  }

  /** Run fn inside a transaction; rolls back on throw. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Apply pending migrations in order. Each migration runs in its own
   * transaction and is recorded in `migrations` before commit. The write lock is taken
   * before looking, so two first starts at once do not both apply one.
   */
  migrate(): void {
    if (this.migrated) return;
    const isApplied = (version: number): boolean =>
      this.get('SELECT 1 FROM migrations WHERE version = ?', [version]) !== undefined;

    for (const m of MIGRATIONS) {
      if (isApplied(m.version)) continue;
      const apply = this.db.transaction(() => {
        if (isApplied(m.version)) return;
        this.exec(m.sql);
        this.exec(
          'INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, ?)',
          [m.version, m.name, Date.now()],
        );
      });
      try {
        apply.immediate();
      } catch (e) {
        throw new ArgoError(
          DB_ERROR,
          `migration ${m.version} (${m.name}) failed`,
          e,
        );
      }
    }
    this.migrated = true;
  }

  /** Highest applied migration version (0 if none). */
  version(): number {
    const exists = this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='migrations'`,
    );
    if (!exists?.n) return 0;
    const row = this.get<{ v: number }>(
      `SELECT COALESCE(MAX(version), 0) AS v FROM migrations`,
    );
    return row?.v ?? 0;
  }

  close(): void {
    this.db.close();
  }
}

/** A value SQLite can bind as a parameter. */
type Binding = string | number | bigint | boolean | null | Uint8Array;

/**
 * Parameters as SQLite binds them. Callers pass JSON-able values; `undefined`
 * binds as NULL. The cast is the one boundary where unknown values enter SQLite.
 */
function bindings(params: unknown[] | undefined): Binding[] {
  return (params ?? []).map((p): Binding => (p === undefined ? null : (p as Binding)));
}
