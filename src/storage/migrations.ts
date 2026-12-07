/**
 * Schema migrations for the Argonaut sqlite database.
 *
 * Each migration is applied exactly once, inside a transaction, and recorded
 * in the `migrations` table with its version number. Migrations must be
 * append-only: never edit an applied migration, always add a new one.
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial-schema',
    sql: `
      CREATE TABLE IF NOT EXISTS sessions (
        id          TEXT PRIMARY KEY,
        project_dir TEXT NOT NULL,
        title       TEXT NOT NULL DEFAULT '',
        parent_id   TEXT,
        agent       TEXT NOT NULL DEFAULT 'build',
        model       TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        archived    INTEGER NOT NULL DEFAULT 0,
        fork_of     TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_dir, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent  ON sessions(parent_id);

      CREATE TABLE IF NOT EXISTS messages (
        id                TEXT PRIMARY KEY,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role              TEXT NOT NULL CHECK (role IN ('user','assistant','system','tool')),
        created_at        INTEGER NOT NULL,
        usage_json        TEXT,
        cost_usd          REAL,
        model             TEXT,
        agent             TEXT,
        parent_message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at, id);

      CREATE TABLE IF NOT EXISTS parts (
        rowid_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        idx        INTEGER NOT NULL,
        type       TEXT NOT NULL,
        json       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_parts_message ON parts(message_id, idx);

      CREATE TABLE IF NOT EXISTS permissions (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        action     TEXT NOT NULL,
        pattern    TEXT NOT NULL,
        effect     TEXT NOT NULL CHECK (effect IN ('allow','ask','deny')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_permissions_session ON permissions(session_id, created_at);

      CREATE TABLE IF NOT EXISTS todos (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        idx        INTEGER NOT NULL,
        todo_id    TEXT NOT NULL,
        json       TEXT NOT NULL,
        PRIMARY KEY (session_id, todo_id)
      );

      CREATE TABLE IF NOT EXISTS snapshots_index (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        message_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots_index(session_id, created_at);
    `,
  },
  {
    // Rewind marks messages as removed instead of deleting them, so /redo can
    // bring them back. Purged once the redo history for the session is gone.
    version: 2,
    name: 'messages-removed-at',
    sql: `ALTER TABLE messages ADD COLUMN removed_at INTEGER;`,
  },
];
