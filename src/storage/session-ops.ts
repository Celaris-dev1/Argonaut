import type { Message, Part, SessionMeta, Usage } from '../core/types.ts';
import { ArgoError } from '../core/errors.ts';
import { newId } from '../lib/id.ts';

/**
 * Session export / import / resolution.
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
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toISOString();
}

function fence(text: string, lang = ''): string {
  // Pick a fence long enough to survive backticks inside the payload.
  let ticks = '```';
  while (text.includes(ticks)) ticks += '`';
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function partToMarkdown(part: Part): string {
  switch (part.type) {
    case 'text':
      return part.text;
    case 'reasoning':
      return `> _reasoning${part.effort ? ` (${part.effort})` : ''}_\n>\n${part.text
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n')}`;
    case 'tool_call':
      return `**tool call** \`${part.name}\` (${part.id})\n\n${fence(
        JSON.stringify(part.input, null, 2),
        'json',
      )}`;
    case 'tool_result': {
      const head = `**tool result** (${part.callId})${part.isError ? ' — error' : ''}`;
      const body = part.output.spilledToFile
        ? `${part.output.text}\n\n_spilled to: ${part.output.spilledToFile}_`
        : part.output.text;
      return `${head}\n\n${fence(body)}`;
    }
    case 'file':
      return `**file** \`${part.path}\` (${part.mime})${part.blobHash ? ` — blob ${part.blobHash}` : ''}`;
    case 'image':
      return `**image** (${part.mime})${part.blobHash ? ` — blob ${part.blobHash}` : ''}`;
    case 'patch':
      return `**patch**\n\n${fence(part.patchText, 'diff')}`;
    default:
      return '';
  }
}

function messageToMarkdown(m: Message): string {
  const lines: string[] = [];
  const meta: string[] = [`id: ${m.id}`, `at: ${fmtTime(m.createdAt)}`];
  if (m.model) meta.push(`model: ${m.model}`);
  if (m.agent) meta.push(`agent: ${m.agent}`);
  if (m.usage) meta.push(`usage: ${m.usage.input}in/${m.usage.output}out`);
  if (typeof m.costUsd === 'number') meta.push(`cost: ${fmtUsd(m.costUsd)}`);
  lines.push(`## ${m.role}`);
  lines.push('');
  lines.push(`<sub>${meta.join(' · ')}</sub>`);
  lines.push('');
  for (const part of m.parts) {
    const rendered = partToMarkdown(part);
    if (rendered) {
      lines.push(rendered);
      lines.push('');
    }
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
  header.push('');
  header.push(
    `**totals** — messages: ${messages.length} · tokens: ${usage.input}in/${usage.output}out · cost: ${fmtUsd(cost)}`,
  );
  header.push('');
  header.push('---');
  header.push('');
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
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

/** Export a session (metadata + full transcript) as markdown or JSON. */
export async function exportSession(
  store: SessionOpsStore,
  id: string,
  format: 'markdown' | 'json',
): Promise<string> {
  if (format !== 'markdown' && format !== 'json') {
    throw opsError('session.export_format', `unsupported export format: ${String(format)}`);
  }
  const meta = await findById(store, id);
  if (!meta) throw opsError('session.not_found', `session not found: ${id}`);
  const messages = await store.getMessages(meta.id);
  return format === 'json' ? toJson(meta, messages) : toMarkdown(meta, messages);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw opsError('session.import_invalid', `invalid or missing field: ${field}`);
  }
  return v;
}

function optStr(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw opsError('session.import_invalid', `invalid field: ${field}`);
  return v;
}

function num(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw opsError('session.import_invalid', `invalid or missing field: ${field}`);
  }
  return v;
}

function normalizeUsage(v: unknown): Usage | undefined {
  if (!isRecord(v)) return undefined;
  const pick = (k: string): number => (typeof v[k] === 'number' && Number.isFinite(v[k]) ? (v[k] as number) : 0);
  return {
    input: pick('input'),
    output: pick('output'),
    cacheRead: pick('cacheRead'),
    cacheWrite: pick('cacheWrite'),
    reasoning: pick('reasoning'),
  };
}

const PART_TYPES = new Set([
  'text',
  'reasoning',
  'tool_call',
  'tool_result',
  'file',
  'image',
  'patch',
]);

function normalizePart(raw: unknown, index: number): Part {
  if (!isRecord(raw)) throw opsError('session.import_invalid', `part ${index} is not an object`);
  const type = str(raw.type, `parts[${index}].type`);
  if (!PART_TYPES.has(type)) {
    throw opsError('session.import_invalid', `part ${index} has unknown type: ${type}`);
  }
  switch (type) {
    case 'text':
      return { type: 'text', text: str(raw.text, `parts[${index}].text`) };
    case 'reasoning': {
      const part: Part = { type: 'reasoning', text: str(raw.text, `parts[${index}].text`) };
      const effort = optStr(raw.effort, `parts[${index}].effort`);
      if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max') {
        part.effort = effort;
      }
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
      const part: Part = {
        type: 'tool_result',
        callId: str(raw.callId, `parts[${index}].callId`),
        output: {
          text: typeof output.text === 'string' ? output.text : '',
          ...(typeof output.spilledToFile === 'string' ? { spilledToFile: output.spilledToFile } : {}),
          ...(typeof output.truncated === 'boolean' ? { truncated: output.truncated } : {}),
        },
      };
      if (typeof raw.isError === 'boolean') part.isError = raw.isError;
      return part;
    }
    case 'file':
      return {
        type: 'file',
        path: str(raw.path, `parts[${index}].path`),
        mime: str(raw.mime, `parts[${index}].mime`),
        ...(typeof raw.blobHash === 'string' ? { blobHash: raw.blobHash } : {}),
      };
    case 'image':
      return {
        type: 'image',
        mime: str(raw.mime, `parts[${index}].mime`),
        ...(typeof raw.blobHash === 'string' ? { blobHash: raw.blobHash } : {}),
      };
    case 'patch':
      return { type: 'patch', patchText: str(raw.patchText, `parts[${index}].patchText`) };
    default:
      throw opsError('session.import_invalid', `unhandled part type: ${type}`);
  }
}

const ROLES = new Set(['user', 'assistant', 'system', 'tool']);

function normalizeMessage(raw: unknown, index: number, sessionId: string): Message {
  if (!isRecord(raw)) throw opsError('session.import_invalid', `message ${index} is not an object`);
  const role = str(raw.role, `messages[${index}].role`);
  if (!ROLES.has(role)) throw opsError('session.import_invalid', `message ${index} has unknown role: ${role}`);
  const partsRaw = Array.isArray(raw.parts) ? raw.parts : [];
  const message: Message = {
    id: optStr(raw.id, `messages[${index}].id`) ?? newId('msg'),
    sessionId,
    role: role as Message['role'],
    parts: partsRaw.map((p, i) => normalizePart(p, i)),
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
  const usage = normalizeUsage(raw.usage);
  if (usage) message.usage = usage;
  if (typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd)) message.costUsd = raw.costUsd;
  const model = optStr(raw.model, `messages[${index}].model`);
  if (model) message.model = model;
  const agent = optStr(raw.agent, `messages[${index}].agent`);
  if (agent) message.agent = agent;
  const parent = optStr(raw.parentMessageId, `messages[${index}].parentMessageId`);
  if (parent) message.parentMessageId = parent;
  return message;
}

function parseEnvelope(data: string): ExportEnvelope {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch (err) {
    throw opsError('session.import_invalid', 'import payload is not valid JSON', err);
  }
  if (!isRecord(raw)) throw opsError('session.import_invalid', 'import payload must be an object');
  if (raw.format !== EXPORT_FORMAT) {
    throw opsError('session.import_invalid', `unsupported payload format: ${String(raw.format)}`);
  }
  if (typeof raw.version !== 'number' || raw.version > EXPORT_VERSION) {
    throw opsError('session.import_invalid', `unsupported payload version: ${String(raw.version)}`);
  }
  if (!isRecord(raw.session)) throw opsError('session.import_invalid', 'missing session metadata');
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
 * Import a session from an export payload. The imported session always gets a
 * fresh id so it can coexist with the original; message ids are preserved.
 */
export async function importSession(store: SessionOpsStore, data: string): Promise<SessionMeta> {
  const envelope = parseEnvelope(data);
  const now = Date.now();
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
  for (const message of envelope.messages) {
    await store.appendMessage({ ...message, sessionId: created.id });
  }
  // Keep the original timestamps on the record where the store allows it.
  const meta: SessionMeta = {
    ...created,
    createdAt: envelope.session.createdAt || created.createdAt,
    updatedAt: envelope.session.updatedAt || now,
  };
  return meta;
}

async function findById(store: SessionOpsStore, id: string): Promise<SessionMeta | null> {
  const all = await store.list('', { archived: true });
  return all.find((s) => s.id === id) ?? null;
}

/**
 * Resolve a session from a CLI argument.
 *
 * - `undefined` / `''` / `'latest'` → most recently updated session
 * - exact session id
 * - unique title match (exact, then case-insensitive, then prefix)
 */
export async function resolveSession(
  store: SessionOpsStore,
  arg?: string,
): Promise<SessionMeta | null> {
  const all = await store.list('', { archived: true });
  const live = all.filter((s) => !s.archived);
  const pool = live.length > 0 ? live : all;
  const byRecency = (a: SessionMeta, b: SessionMeta): number => b.updatedAt - a.updatedAt;

  const needle = (arg ?? '').trim();
  if (needle === '' || needle === 'latest') {
    return [...pool].sort(byRecency)[0] ?? null;
  }

  const exactId = all.find((s) => s.id === needle);
  if (exactId) return exactId;

  const exactTitle = pool.filter((s) => s.title === needle);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) return [...exactTitle].sort(byRecency)[0];

  const lower = needle.toLowerCase();
  const ciTitle = pool.filter((s) => s.title.toLowerCase() === lower);
  if (ciTitle.length > 0) return [...ciTitle].sort(byRecency)[0];

  const prefix = pool.filter((s) => s.title.toLowerCase().startsWith(lower));
  if (prefix.length > 0) return [...prefix].sort(byRecency)[0];

  return null;
}
