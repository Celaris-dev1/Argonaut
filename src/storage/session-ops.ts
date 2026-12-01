import type { FilePart, ImagePart, Message, Part, SessionMeta, Usage } from '../core/types.ts';
import { ArgoError } from '../core/errors.ts';
import { newId } from '../lib/id.ts';

/**
 * Session export / import / resolution (contract §7).
 *
 * The store is consumed structurally (a narrow `SessionOpsStore` surface) so this
 * module works against the real `SessionStore` and against test doubles alike.
 */

export interface SessionOpsStore {
  create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta>;
  appendMessage(m: Message): Promise<void>;
  appendPart(messageId: string, part: Part): Promise<void>;
  getMessages(sessionId: string): Promise<Message[]>;
  list(projectDir: string, opts?: { archived?: boolean }): Promise<SessionMeta[]>;
  rename(id: string, title: string): Promise<void>;
  archive(id: string): Promise<void>;
  delete(id: string): Promise<void>;
  fork(id: string): Promise<SessionMeta>;
  children(parentId: string): Promise<SessionMeta[]>;
  markRead(sessionId: string, path: string, hash: string): Promise<void>;
  readHash(sessionId: string, path: string): Promise<string | null>;
}

const EXPORT_FORMAT = 'argonaut.session';
const EXPORT_VERSION = 1;

const ERR_NOT_FOUND = 'session.not_found';
const ERR_EXPORT_FORMAT = 'session.export_format';
const ERR_IMPORT_INVALID = 'session.import_invalid';

interface ExportEnvelope {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: number;
  session: SessionMeta;
  messages: Message[];
}

function opsError(code: string, message: string, cause?: unknown): ArgoError {
  return new ArgoError(code, message, cause);
}

/* ------------------------------------------------------------------ */
/* binary payload encoding                                             */
/* ------------------------------------------------------------------ */

/**
 * JSON has no byte type. `Uint8Array` payloads (file/image `data`) are tagged
 * with a single `$u8` key holding base64 so they survive export → import
 * unchanged instead of degrading into `{"0":1,"1":2,...}` objects.
 */
function encodeBinary(value: unknown): unknown {
  return JSON.stringify(value, (_key, v) => {
    if (v instanceof Uint8Array) return { $u8: Buffer.from(v).toString('base64') };
    return v;
  });
}

function decodeBinary<T>(text: string): T {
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

/* ------------------------------------------------------------------ */
/* candidate gathering                                                 */
/* ------------------------------------------------------------------ */

/**
 * `SessionStore.list` is scoped to a project directory, but resolution has no
 * cwd parameter. Collect from the empty scope (test doubles / global stores),
 * the current working directory, and — when the store exposes its `db` — a
 * direct query, then de-duplicate by id.
 */
async function collectSessions(store: SessionOpsStore): Promise<SessionMeta[]> {
  const seen = new Map<string, SessionMeta>();

  const absorb = (list: SessionMeta[] | undefined): void => {
    for (const s of list ?? []) if (s && typeof s.id === 'string' && !seen.has(s.id)) seen.set(s.id, s);
  };

  const scopes: string[] = [''];
  const cwd = typeof process !== 'undefined' ? process.cwd() : '';
  if (cwd) scopes.push(cwd);

  for (const scope of scopes) {
    for (const archived of [false, true]) {
      try {
        absorb(await store.list(scope, { archived }));
      } catch {
        /* scope unsupported by this store — ignore */
      }
    }
  }

  const db = (store as unknown as { db?: { query?: <T>(sql: string, p?: unknown[]) => T[] } }).db;
  if (db && typeof db.query === 'function') {
    try {
      const rows = db.query<Record<string, unknown>>('SELECT * FROM sessions');
      absorb(rows.map(rowToMeta));
    } catch {
      /* no sessions table — ignore */
    }
  }

  return [...seen.values()];
}

function rowToMeta(row: Record<string, unknown>): SessionMeta {
  const meta: SessionMeta = {
    id: String(row.id),
    projectDir: String(row.project_dir ?? ''),
    title: String(row.title ?? ''),
    agent: String(row.agent ?? 'build'),
    model: String(row.model ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    archived: Number(row.archived ?? 0) !== 0,
  };
  if (row.parent_id != null) meta.parentId = String(row.parent_id);
  if (row.fork_of != null) meta.forkOf = String(row.fork_of);
  return meta;
}

function byRecency(a: SessionMeta, b: SessionMeta): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
}

/* ------------------------------------------------------------------ */
/* formatting helpers                                                  */
/* ------------------------------------------------------------------ */

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
  };
}

function sumUsage(messages: Message[]): Usage {
  return messages.reduce((acc, m) => (m.usage ? addUsage(acc, m.usage) : acc), emptyUsage());
}

function sumCost(messages: Message[]): number {
  return messages.reduce((acc, m) => acc + (typeof m.costUsd === 'number' ? m.costUsd : 0), 0);
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts) : d.toISOString();
}

function fence(text: string, lang = ''): string {
  // Pick a fence longer than any run of backticks inside the payload.
  let ticks = '```';
  while (text.includes(ticks)) ticks += '`';
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function attachmentToMarkdown(part: FilePart | ImagePart): string {
  if (part.type === 'file') {
    return `**file** \`${part.path}\` (${part.mime})${part.blobHash ? ` — blob ${part.blobHash}` : ''}`;
  }
  return `**image** (${part.mime})${part.blobHash ? ` — blob ${part.blobHash}` : ''}`;
}

function partToMarkdown(part: Part): string {
  switch (part.type) {
    case 'text':
      return part.text;
    case 'reasoning': {
      const quoted = part.text
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
      return `> _reasoning${part.effort ? ` (${part.effort})` : ''}_\n>\n${quoted}`;
    }
    case 'tool_call':
      return `**tool call** \`${part.name}\` (${part.id})\n\n${fence(JSON.stringify(part.input, null, 2), 'json')}`;
    case 'tool_result': {
      const head = `**tool result** (${part.callId})${part.isError ? ' — error' : ''}`;
      const body = part.output.spilledToFile
        ? `${part.output.text}\n\n_spilled to: ${part.output.spilledToFile}_`
        : part.output.text;
      const attachments = (part.output.attachments ?? []).map(attachmentToMarkdown);
      return [head, '', fence(body), ...attachments].join('\n');
    }
    case 'file':
      return attachmentToMarkdown(part);
    case 'image':
      return attachmentToMarkdown(part);
    case 'patch':
      return `**patch**\n\n${fence(part.patchText, 'diff')}`;
    default:
      return '';
  }
}

function messageToMarkdown(m: Message): string {
  const meta: string[] = [`id: ${m.id}`, `at: ${fmtTime(m.createdAt)}`];
  if (m.model) meta.push(`model: ${m.model}`);
  if (m.agent) meta.push(`agent: ${m.agent}`);
  if (m.usage) meta.push(`usage: ${m.usage.input}in/${m.usage.output}out`);
  if (typeof m.costUsd === 'number') meta.push(`cost: ${fmtUsd(m.costUsd)}`);

  const lines: string[] = [`## ${m.role}`, '', `<sub>${meta.join(' · ')}</sub>`, ''];
  for (const part of m.parts) {
    const rendered = partToMarkdown(part);
    if (rendered) lines.push(rendered, '');
  }
  return lines.join('\n').trimEnd();
}

function toMarkdown(meta: SessionMeta, messages: Message[]): string {
  const usage = sumUsage(messages);
  const cost = sumCost(messages);

  const header: string[] = [
    `# ${meta.title || 'Untitled session'}`,
    '',
    `<sub>session: ${meta.id}</sub>`,
    '',
    '| field | value |',
    '| --- | --- |',
    `| project | ${meta.projectDir} |`,
    `| agent | ${meta.agent} |`,
    `| model | ${meta.model} |`,
    `| created | ${fmtTime(meta.createdAt)} |`,
    `| updated | ${fmtTime(meta.updatedAt)} |`,
    `| archived | ${meta.archived} |`,
  ];
  if (meta.parentId) header.push(`| parent | ${meta.parentId} |`);
  if (meta.forkOf) header.push(`| fork of | ${meta.forkOf} |`);
  header.push(
    '',
    `**totals** — messages: ${messages.length} · tokens: ${usage.input}in/${usage.output}out · cost: ${fmtUsd(cost)}`,
    '',
    '---',
    '',
  );

  const body = messages.map(messageToMarkdown).join('\n\n---\n\n');
  return `${header.join('\n')}${body}\n`;
}

function toJson(meta: SessionMeta, messages: Message[]): string {
  const envelope: ExportEnvelope = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: Date.now(),
    session: meta,
    messages,
  };
  return `${encodeBinary(envelope)}\n`;
}

/* ------------------------------------------------------------------ */
/* export                                                              */
/* ------------------------------------------------------------------ */

/** Export a session (metadata + full transcript) as markdown or JSON. */
export async function exportSession(
  store: SessionOpsStore,
  id: string,
  format: 'markdown' | 'json',
): Promise<string> {
  if (format !== 'markdown' && format !== 'json') {
    throw opsError(ERR_EXPORT_FORMAT, `unsupported export format: ${String(format)}`);
  }
  const meta = (await collectSessions(store)).find((s) => s.id === id);
  if (!meta) throw opsError(ERR_NOT_FOUND, `session not found: ${id}`);
  const messages = await store.getMessages(meta.id);
  return format === 'json' ? toJson(meta, messages) : toMarkdown(meta, messages);
}

/* ------------------------------------------------------------------ */
/* import                                                              */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw opsError(ERR_IMPORT_INVALID, `invalid or missing field: ${field}`);
  }
  return v;
}

function optStr(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw opsError(ERR_IMPORT_INVALID, `invalid field: ${field}`);
  return v;
}

function num(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw opsError(ERR_IMPORT_INVALID, `invalid or missing field: ${field}`);
  }
  return v;
}

function normalizeUsage(v: unknown): Usage | undefined {
  if (!isRecord(v)) return undefined;
  const pick = (k: string): number =>
    typeof v[k] === 'number' && Number.isFinite(v[k]) ? (v[k] as number) : 0;
  return {
    input: pick('input'),
    output: pick('output'),
    cacheRead: pick('cacheRead'),
    cacheWrite: pick('cacheWrite'),
    reasoning: pick('reasoning'),
  };
}

const PART_TYPES = new Set(['text', 'reasoning', 'tool_call', 'tool_result', 'file', 'image', 'patch']);
const ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const EFFORTS = new Set(['low', 'medium', 'high', 'max']);

function normalizeBytes(v: unknown): Uint8Array | undefined {
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v) && v.every((n) => typeof n === 'number')) return new Uint8Array(v);
  return undefined;
}

function normalizeAttachment(raw: unknown, index: number): FilePart | ImagePart {
  if (!isRecord(raw)) throw opsError(ERR_IMPORT_INVALID, `attachment ${index} is not an object`);
  const type = str(raw.type, `attachments[${index}].type`);
  if (type === 'file') {
    const part: FilePart = {
      type: 'file',
      path: str(raw.path, `attachments[${index}].path`),
      mime: str(raw.mime, `attachments[${index}].mime`),
    };
    if (typeof raw.blobHash === 'string') part.blobHash = raw.blobHash;
    const data = normalizeBytes(raw.data);
    if (data) part.data = data;
    return part;
  }
  if (type === 'image') {
    const part: ImagePart = { type: 'image', mime: str(raw.mime, `attachments[${index}].mime`) };
    if (typeof raw.blobHash === 'string') part.blobHash = raw.blobHash;
    const data = normalizeBytes(raw.data);
    if (data) part.data = data;
    return part;
  }
  throw opsError(ERR_IMPORT_INVALID, `attachment ${index} has unknown type: ${type}`);
}

function normalizePart(raw: unknown, index: number): Part {
  if (!isRecord(raw)) throw opsError(ERR_IMPORT_INVALID, `part ${index} is not an object`);
  const type = str(raw.type, `parts[${index}].type`);
  if (!PART_TYPES.has(type)) {
    throw opsError(ERR_IMPORT_INVALID, `part ${index} has unknown type: ${type}`);
  }
  switch (type) {
    case 'text':
      return { type: 'text', text: str(raw.text, `parts[${index}].text`) };
    case 'reasoning': {
      const part: Part = { type: 'reasoning', text: str(raw.text, `parts[${index}].text`) };
      const effort = optStr(raw.effort, `parts[${index}].effort`);
      if (effort !== undefined && EFFORTS.has(effort)) part.effort = effort as typeof part.effort;
      return part;
    }
    case 'tool_call':
      return {
        type: 'tool_call',
        id: str(raw.id, `parts[${index}].id`),
        name: str(raw.name, `parts[${index}].name`),
        input: isRecord(raw.input) ? raw.input : {},
      };
    case 'tool_result': {
      const output = isRecord(raw.output) ? raw.output : {};
      const normalized: Part = {
        type: 'tool_result',
        callId: str(raw.callId, `parts[${index}].callId`),
        output: {
          text: typeof output.text === 'string' ? output.text : '',
          ...(typeof output.spilledToFile === 'string' ? { spilledToFile: output.spilledToFile } : {}),
          ...(typeof output.truncated === 'boolean' ? { truncated: output.truncated } : {}),
        },
      };
      if (Array.isArray(output.attachments) && output.attachments.length > 0) {
        normalized.output.attachments = output.attachments.map((a, i) =>
          normalizeAttachment(a, i),
        );
      }
      if (typeof raw.isError === 'boolean') normalized.isError = raw.isError;
      return normalized;
    }
    case 'file': {
      const part: FilePart = {
        type: 'file',
        path: str(raw.path, `parts[${index}].path`),
        mime: str(raw.mime, `parts[${index}].mime`),
      };
      if (typeof raw.blobHash === 'string') part.blobHash = raw.blobHash;
      const data = normalizeBytes(raw.data);
      if (data) part.data = data;
      return part;
    }
    case 'image': {
      const part: ImagePart = { type: 'image', mime: str(raw.mime, `parts[${index}].mime`) };
      if (typeof raw.blobHash === 'string') part.blobHash = raw.blobHash;
      const data = normalizeBytes(raw.data);
      if (data) part.data = data;
      return part;
    }
    case 'patch':
      return { type: 'patch', patchText: str(raw.patchText, `parts[${index}].patchText`) };
    default:
      throw opsError(ERR_IMPORT_INVALID, `unhandled part type: ${type}`);
  }
}

/**
 * Normalize a message, keeping its original id (when present) so that
 * `parentMessageId` links can be remapped onto the freshly minted ids during
 * import. Missing ids fall back to a fresh `msg_*`.
 */
function normalizeMessage(raw: unknown, index: number, sessionId: string): Message {
  if (!isRecord(raw)) throw opsError(ERR_IMPORT_INVALID, `message ${index} is not an object`);
  const role = str(raw.role, `messages[${index}].role`);
  if (!ROLES.has(role)) {
    throw opsError(ERR_IMPORT_INVALID, `message ${index} has unknown role: ${role}`);
  }
  const partsRaw = Array.isArray(raw.parts) ? raw.parts : [];
  const message: Message = {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : newId('msg'),
    sessionId,
    role: role as Message['role'],
    parts: partsRaw.map((p, i) => normalizePart(p, i)),
    createdAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
  const usage = normalizeUsage(raw.usage);
  if (usage) message.usage = usage;
  if (typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd)) message.costUsd = raw.costUsd;
  const model = optStr(raw.model, `messages[${index}].model`);
  if (model) message.model = model;
  const agent = optStr(raw.agent, `messages[${index}].agent`);
  if (agent) message.agent = agent;
  const parentMessageId = optStr(raw.parentMessageId, `messages[${index}].parentMessageId`);
  if (parentMessageId) message.parentMessageId = parentMessageId;
  return message;
}

function parseEnvelope(data: string): ExportEnvelope {
  let raw: unknown;
  try {
    raw = decodeBinary<unknown>(data);
  } catch (err) {
    throw opsError(ERR_IMPORT_INVALID, 'import payload is not valid JSON', err);
  }
  if (!isRecord(raw)) throw opsError(ERR_IMPORT_INVALID, 'import payload must be an object');
  if (raw.format !== EXPORT_FORMAT) {
    throw opsError(ERR_IMPORT_INVALID, `unsupported payload format: ${String(raw.format)}`);
  }
  if (typeof raw.version !== 'number' || raw.version > EXPORT_VERSION) {
    throw opsError(ERR_IMPORT_INVALID, `unsupported payload version: ${String(raw.version)}`);
  }
  if (!isRecord(raw.session)) throw opsError(ERR_IMPORT_INVALID, 'missing session metadata');

  const s = raw.session;
  const session: SessionMeta = {
    id: str(s.id, 'session.id'),
    projectDir: str(s.projectDir, 'session.projectDir'),
    title: typeof s.title === 'string' ? s.title : 'Imported session',
    agent: typeof s.agent === 'string' && s.agent ? s.agent : 'build',
    model: typeof s.model === 'string' && s.model ? s.model : 'unknown',
    createdAt: num(s.createdAt, 'session.createdAt'),
    updatedAt: num(s.updatedAt, 'session.updatedAt'),
    archived: s.archived === true,
  };
  const parentId = optStr(s.parentId, 'session.parentId');
  if (parentId) session.parentId = parentId;
  const forkOf = optStr(s.forkOf, 'session.forkOf');
  if (forkOf) session.forkOf = forkOf;

  const messagesRaw = Array.isArray(raw.messages) ? raw.messages : [];
  return {
    format: EXPORT_FORMAT,
    version: raw.version,
    exportedAt: typeof raw.exportedAt === 'number' ? raw.exportedAt : Date.now(),
    session,
    messages: messagesRaw.map((m, i) => normalizeMessage(m, i, session.id)),
  };
}

/**
 * Import a session from an export payload.
 *
 * The session always receives a fresh id (and fresh message ids) so importing
 * the same payload twice never collides with the original. `parentMessageId`
 * links are remapped onto the new ids.
 */
export async function importSession(store: SessionOpsStore, data: string): Promise<SessionMeta> {
  const envelope = parseEnvelope(data);
  const created = await store.create({
    id: newId('ses'),
    projectDir: envelope.session.projectDir,
    title: envelope.session.title,
    agent: envelope.session.agent,
    model: envelope.session.model,
    archived: envelope.session.archived,
    ...(envelope.session.parentId ? { parentId: envelope.session.parentId } : {}),
    ...(envelope.session.forkOf ? { forkOf: envelope.session.forkOf } : {}),
  });

  // Fresh ids per message, with a map so parent links follow the copies.
  const idMap = new Map<string, string>();
  for (const message of envelope.messages) idMap.set(message.id, newId('msg'));

  for (const message of envelope.messages) {
    const copy: Message = {
      ...message,
      id: idMap.get(message.id)!,
      sessionId: created.id,
    };
    if (message.parentMessageId !== undefined) {
      const mapped = idMap.get(message.parentMessageId);
      if (mapped !== undefined) copy.parentMessageId = mapped;
      else delete copy.parentMessageId;
    }
    await store.appendMessage(copy);
  }

  return {
    ...created,
    createdAt: envelope.session.createdAt || created.createdAt,
    updatedAt: envelope.session.updatedAt || created.updatedAt,
  };
}

/* ------------------------------------------------------------------ */
/* resolution                                                          */
/* ------------------------------------------------------------------ */

/**
 * Resolve a session from a CLI argument (`-c` / `-r`).
 *
 * - `undefined` / `''` / `'latest'` → most recently updated session
 * - exact session id (archived sessions included)
 * - unique title match: exact, then case-insensitive, then prefix
 *
 * Returns `null` when nothing matches.
 */
export async function resolveSession(
  store: SessionOpsStore,
  arg?: string,
): Promise<SessionMeta | null> {
  const all = await collectSessions(store);
  const live = all.filter((s) => !s.archived);
  const pool = live.length > 0 ? live : all;

  const needle = (arg ?? '').trim();
  if (needle === '' || needle === 'latest') {
    return [...pool].sort(byRecency)[0] ?? null;
  }

  const exactId = all.find((s) => s.id === needle);
  if (exactId) return exactId;

  const exactTitle = pool.filter((s) => s.title === needle).sort(byRecency);
  if (exactTitle.length > 0) return exactTitle[0] ?? null;

  const lower = needle.toLowerCase();
  const ciTitle = pool.filter((s) => s.title.toLowerCase() === lower).sort(byRecency);
  if (ciTitle.length > 0) return ciTitle[0] ?? null;

  const prefix = pool.filter((s) => s.title.toLowerCase().startsWith(lower)).sort(byRecency);
  if (prefix.length > 0) return prefix[0] ?? null;

  return null;
}
