import type { Db } from './db.ts';
import type { Message, Part, SessionMeta, Usage } from '../core/types.ts';
import { newId } from '../lib/id.ts';
import { ArgoError } from '../core/errors.ts';

/**
 * SessionStore — persistence for sessions, messages, parts and the per-session
 * "read set" that gates `write`/`edit` (a file must have been read in the
 * session before it may be modified, and the recorded hash detects staleness).
 *
 * The table shapes mirror `storage/migrations.ts` so the store works whether or
 * not `Db.migrate()` has run; `session_reads` is store-owned and created here.
 */

const ERR_NOT_FOUND = 'session.not_found';
const ERR_MESSAGE_NOT_FOUND = 'message.not_found';
const ERR_EXISTS = 'session.exists';

interface SessionRow {
  id: string;
  project_dir: string;
  title: string;
  parent_id: string | null;
  agent: string;
  model: string;
  created_at: number;
  updated_at: number;
  archived: number;
  fork_of: string | null;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  created_at: number;
  usage_json: string | null;
  cost_usd: number | null;
  model: string | null;
  agent: string | null;
  parent_message_id: string | null;
  removed_at: number | null;
}

interface PartRow {
  message_id: string;
  json: string;
}

/* ------------------------------------------------------------------ */
/* serialisation                                                       */
/* ------------------------------------------------------------------ */

/**
 * Parts may carry binary payloads (`Uint8Array`); JSON has no byte type, so
 * they are tagged and base64-encoded on the way in and revived on the way out.
 */
function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v instanceof Uint8Array) return { $u8: Buffer.from(v).toString('base64') };
    return v;
  });
}

function decodeJson<T>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      typeof (v as Record<string, unknown>).$u8 === 'string' &&
      Object.keys(v as Record<string, unknown>).length === 1
    ) {
      return new Uint8Array(Buffer.from((v as { $u8: string }).$u8, 'base64'));
    }
    return v;
  }) as T;
}

/** bun:sqlite rejects `undefined`; booleans are stored as integers. */
function params(values: unknown[]): unknown[] {
  return values.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

function toMeta(row: SessionRow): SessionMeta {
  const meta: SessionMeta = {
    id: row.id,
    projectDir: row.project_dir,
    title: row.title,
    agent: row.agent,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: row.archived !== 0,
  };
  if (row.parent_id !== null) meta.parentId = row.parent_id;
  if (row.fork_of !== null) meta.forkOf = row.fork_of;
  return meta;
}

function toMessage(row: MessageRow, parts: Part[]): Message {
  const msg: Message = {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as Message['role'],
    parts,
    createdAt: row.created_at,
  };
  if (row.usage_json !== null) msg.usage = decodeJson<Usage>(row.usage_json);
  if (row.cost_usd !== null) msg.costUsd = row.cost_usd;
  if (row.model !== null) msg.model = row.model;
  if (row.agent !== null) msg.agent = row.agent;
  if (row.parent_message_id !== null) msg.parentMessageId = row.parent_message_id;
  return msg;
}

/* ------------------------------------------------------------------ */
/* store                                                               */
/* ------------------------------------------------------------------ */

export class SessionStore {
  constructor(private db: Db) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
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
        session_id        TEXT NOT NULL,
        role              TEXT NOT NULL,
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
        message_id TEXT NOT NULL,
        idx        INTEGER NOT NULL,
        type       TEXT NOT NULL,
        json       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_parts_message ON parts(message_id, idx);

      CREATE TABLE IF NOT EXISTS session_reads (
        session_id TEXT NOT NULL,
        path       TEXT NOT NULL,
        hash       TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, path)
      );
    `);
    // Migration 2 adds `removed_at`; add it here too so a store opened without
    // `Db.migrate()` has the same shape.
    const cols = this.db.query<{ name: string }>('PRAGMA table_info(messages)');
    if (!cols.some((c) => c.name === 'removed_at')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN removed_at INTEGER');
    }
  }

  /* -------------------------------------------------------------- sessions */

  async create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta> {
    const existing = this.db.get<{ id: string }>('SELECT id FROM sessions WHERE id = ?', [meta.id]);
    if (existing) throw new ArgoError(ERR_EXISTS, `session already exists: ${meta.id}`);

    const now = Date.now();
    this.db.exec(
      `INSERT INTO sessions
        (id, project_dir, title, parent_id, agent, model, created_at, updated_at, archived, fork_of)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params([
        meta.id,
        meta.projectDir,
        meta.title,
        meta.parentId,
        meta.agent,
        meta.model,
        now,
        now,
        meta.archived,
        meta.forkOf,
      ]),
    );

    return { ...meta, createdAt: now, updatedAt: now, archived: meta.archived === true };
  }

  /** One session by id, or `undefined` when it does not exist. */
  async get(id: string): Promise<SessionMeta | undefined> {
    const row = this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [id]);
    return row ? toMeta(row) : undefined;
  }

  async list(projectDir: string, opts?: { archived?: boolean }): Promise<SessionMeta[]> {
    const archived = opts?.archived === true ? 1 : 0;
    const rows = this.db.query<SessionRow>(
      `SELECT * FROM sessions
        WHERE project_dir = ? AND archived = ?
        ORDER BY updated_at DESC, created_at DESC, id DESC`,
      [projectDir, archived],
    );
    return rows.map(toMeta);
  }

  async rename(id: string, title: string): Promise<void> {
    this.requireSession(id);
    this.db.exec('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?', [title, Date.now(), id]);
  }

  async setModel(id: string, model: string): Promise<void> {
    this.requireSession(id);
    this.db.exec('UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?', [model, Date.now(), id]);
  }

  async archive(id: string): Promise<void> {
    this.requireSession(id);
    this.db.exec('UPDATE sessions SET archived = 1, updated_at = ? WHERE id = ?', [Date.now(), id]);
  }

  async delete(id: string): Promise<void> {
    this.requireSession(id);
    this.db.exec(
      'DELETE FROM parts WHERE message_id IN (SELECT id FROM messages WHERE session_id = ?)',
      [id],
    );
    this.db.exec('DELETE FROM messages WHERE session_id = ?', [id]);
    this.db.exec('DELETE FROM session_reads WHERE session_id = ?', [id]);
    this.db.exec('DELETE FROM sessions WHERE id = ?', [id]);
  }

  async fork(id: string): Promise<SessionMeta> {
    const source = this.requireSession(id);
    const now = Date.now();
    const forkId = newId('ses');
    const title = `${source.title} (fork)`;

    this.db.exec(
      `INSERT INTO sessions
        (id, project_dir, title, parent_id, agent, model, created_at, updated_at, archived, fork_of)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      params([forkId, source.projectDir, title, id, source.agent, source.model, now, now, id]),
    );

    // Copy the conversation so the fork continues from the same point, remapping
    // message ids (and any parentMessageId links) onto the new session.
    const messages = await this.getMessages(id);
    const idMap = new Map<string, string>();
    for (const m of messages) idMap.set(m.id, newId('msg'));

    for (const m of messages) {
      const copy: Message = {
        ...m,
        id: idMap.get(m.id)!,
        sessionId: forkId,
        parts: m.parts.map((p) => ({ ...p })),
      };
      if (m.parentMessageId !== undefined) {
        const mapped = idMap.get(m.parentMessageId);
        if (mapped !== undefined) copy.parentMessageId = mapped;
        else delete copy.parentMessageId;
      }
      this.insertMessage(copy);
    }

    return {
      id: forkId,
      projectDir: source.projectDir,
      title,
      parentId: id,
      agent: source.agent,
      model: source.model,
      createdAt: now,
      updatedAt: now,
      archived: false,
      forkOf: id,
    };
  }

  async children(parentId: string): Promise<SessionMeta[]> {
    const rows = this.db.query<SessionRow>(
      'SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at ASC, id ASC',
      [parentId],
    );
    return rows.map(toMeta);
  }

  /* -------------------------------------------------------------- messages */

  async appendMessage(m: Message): Promise<void> {
    this.insertMessage(m);
    this.touch(m.sessionId);
  }

  async appendPart(messageId: string, part: Part): Promise<void> {
    const row = this.db.get<{ session_id: string }>('SELECT session_id FROM messages WHERE id = ?', [
      messageId,
    ]);
    if (!row) throw new ArgoError(ERR_MESSAGE_NOT_FOUND, `message not found: ${messageId}`);

    const next = this.db.get<{ n: number | null }>(
      'SELECT MAX(idx) AS n FROM parts WHERE message_id = ?',
      [messageId],
    );
    const idx = (next?.n ?? -1) + 1;

    this.db.exec('INSERT INTO parts (message_id, idx, type, json) VALUES (?, ?, ?, ?)', [
      messageId,
      idx,
      part.type,
      encodeJson(part),
    ]);
    this.touch(row.session_id);
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    const rows = this.db.query<MessageRow>(
      `SELECT * FROM messages
        WHERE session_id = ? AND removed_at IS NULL
        ORDER BY created_at ASC, rowid ASC`,
      [sessionId],
    );
    if (rows.length === 0) return [];

    const partRows = this.db.query<PartRow>(
      `SELECT p.message_id AS message_id, p.json AS json
         FROM parts p
         JOIN messages m ON m.id = p.message_id
        WHERE m.session_id = ? AND m.removed_at IS NULL
        ORDER BY p.rowid_seq ASC`,
      [sessionId],
    );

    const byMessage = new Map<string, Part[]>();
    for (const pr of partRows) {
      const part = decodeJson<Part>(pr.json);
      const list = byMessage.get(pr.message_id);
      if (list) list.push(part);
      else byMessage.set(pr.message_id, [part]);
    }

    return rows.map((r) => toMessage(r, byMessage.get(r.id) ?? []));
  }

  /**
   * Hide the message `messageId` and every message after it, in conversation
   * order. Nothing is deleted yet: the ids are returned so `restoreMessages` can
   * bring them back for /redo. Returns `[]` when the message is not in the
   * session's active conversation.
   */
  async removeFrom(sessionId: string, messageId: string): Promise<string[]> {
    const active = this.db.query<{ id: string }>(
      `SELECT id FROM messages
        WHERE session_id = ? AND removed_at IS NULL
        ORDER BY created_at ASC, rowid ASC`,
      [sessionId],
    );
    const at = active.findIndex((r) => r.id === messageId);
    if (at === -1) return [];
    const ids = active.slice(at).map((r) => r.id);
    const now = Date.now();
    for (const id of ids) {
      this.db.exec('UPDATE messages SET removed_at = ? WHERE id = ?', [now, id]);
    }
    this.touch(sessionId);
    return ids;
  }

  /** Bring back messages hidden by `removeFrom`. */
  async restoreMessages(sessionId: string, messageIds: string[]): Promise<void> {
    for (const id of messageIds) {
      this.db.exec(
        'UPDATE messages SET removed_at = NULL WHERE session_id = ? AND id = ?',
        [sessionId, id],
      );
    }
    if (messageIds.length > 0) this.touch(sessionId);
  }

  /** Delete hidden messages for good; called once they can no longer be redone. */
  async purgeRemoved(sessionId: string): Promise<void> {
    this.db.exec(
      `DELETE FROM parts WHERE message_id IN
         (SELECT id FROM messages WHERE session_id = ? AND removed_at IS NOT NULL)`,
      [sessionId],
    );
    this.db.exec('DELETE FROM messages WHERE session_id = ? AND removed_at IS NOT NULL', [sessionId]);
  }

  /* -------------------------------------------------------------- read set */

  async markRead(sessionId: string, path: string, hash: string): Promise<void> {
    this.db.exec(
      `INSERT INTO session_reads (session_id, path, hash, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, path) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at`,
      [sessionId, path, hash, Date.now()],
    );
  }

  async readHash(sessionId: string, path: string): Promise<string | null> {
    const row = this.db.get<{ hash: string }>(
      'SELECT hash FROM session_reads WHERE session_id = ? AND path = ?',
      [sessionId, path],
    );
    return row ? row.hash : null;
  }

  /* --------------------------------------------------------------- helpers */

  private insertMessage(m: Message): void {
    this.db.exec(
      `INSERT INTO messages
        (id, session_id, role, created_at, usage_json, cost_usd, model, agent, parent_message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params([
        m.id,
        m.sessionId,
        m.role,
        m.createdAt,
        m.usage === undefined ? null : encodeJson(m.usage),
        m.costUsd,
        m.model,
        m.agent,
        m.parentMessageId,
      ]),
    );

    m.parts.forEach((part, idx) => {
      this.db.exec('INSERT INTO parts (message_id, idx, type, json) VALUES (?, ?, ?, ?)', [
        m.id,
        idx,
        part.type,
        encodeJson(part),
      ]);
    });
  }

  private touch(sessionId: string): void {
    this.db.exec('UPDATE sessions SET updated_at = ? WHERE id = ?', [Date.now(), sessionId]);
  }

  private requireSession(id: string): SessionMeta {
    const row = this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [id]);
    if (!row) throw new ArgoError(ERR_NOT_FOUND, `session not found: ${id}`);
    return toMeta(row);
  }
}
