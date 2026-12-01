import type { PermissionReply } from '../permissions/engine';

/**
 * Events produced by the bidirectional `--input-format stream-json` reader.
 *
 * The shape is declared by the shared contract; the alias itself stays
 * module-private so that the module only exports `readStreamJsonInput`.
 */
type StreamJsonInputEvent =
  | { type: 'user'; text: string }
  | { type: 'interrupt' }
  | { type: 'permission_reply'; requestId: string; reply: PermissionReply };

const PERMISSION_REPLIES: ReadonlySet<string> = new Set(['once', 'always', 'reject']);

/**
 * Read newline-delimited JSON from `readable` and yield normalized input
 * events. Lines that are blank or not valid JSON are ignored so a single
 * malformed line never tears down a long-lived session.
 */
export async function* readStreamJsonInput(
  readable: NodeJS.ReadableStream,
): AsyncIterable<StreamJsonInputEvent> {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of iterateChunks(readable)) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });

    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const event = parseLine(line);
      if (event) yield event;
      newline = buffer.indexOf('\n');
    }
  }

  // Flush any multi-byte sequence still held by the decoder, then the final
  // line if the producer did not terminate it with a newline.
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const event = parseLine(buffer);
    if (event) yield event;
  }
}

/** Iterate chunks from either an async-iterable stream or an event emitter. */
async function* iterateChunks(
  readable: NodeJS.ReadableStream,
): AsyncIterable<string | Uint8Array> {
  const candidate = readable as unknown as {
    [Symbol.asyncIterator]?: () => AsyncIterator<string | Uint8Array>;
  };

  if (typeof candidate[Symbol.asyncIterator] === 'function') {
    for await (const chunk of readable as AsyncIterable<string | Uint8Array>) {
      yield chunk;
    }
    return;
  }

  yield* eventChunks(readable);
}

/** Fallback for stream-like objects that only expose `data`/`end`/`error`. */
async function* eventChunks(
  readable: NodeJS.ReadableStream,
): AsyncIterable<string | Uint8Array> {
  const queue: Array<string | Uint8Array> = [];
  let ended = false;
  let failure: unknown = null;
  let wake: (() => void) | null = null;

  const notify = (): void => {
    const resolve = wake;
    wake = null;
    if (resolve) resolve();
  };

  readable.on('data', (chunk: string | Uint8Array) => {
    queue.push(chunk);
    notify();
  });
  readable.on('end', () => {
    ended = true;
    notify();
  });
  readable.on('error', (err: unknown) => {
    failure = err;
    ended = true;
    notify();
  });

  while (true) {
    const next = queue.shift();
    if (next !== undefined) {
      yield next;
      continue;
    }
    if (failure !== null) throw failure;
    if (ended) return;
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }
}

function parseLine(rawLine: string): StreamJsonInputEvent | null {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;

  switch (record.type) {
    case 'user':
      return parseUser(record);
    case 'interrupt':
      return { type: 'interrupt' };
    case 'permission_reply':
      return parsePermissionReply(record);
    default:
      return null;
  }
}

function parseUser(record: Record<string, unknown>): StreamJsonInputEvent | null {
  if (typeof record.text === 'string') {
    return { type: 'user', text: record.text };
  }

  const message = record.message;
  if (message && typeof message === 'object' && !Array.isArray(message)) {
    const text = extractText((message as Record<string, unknown>).content);
    if (text !== null) return { type: 'user', text };
  }

  const text = extractText(record.content);
  if (text !== null) return { type: 'user', text };

  return null;
}

function parsePermissionReply(record: Record<string, unknown>): StreamJsonInputEvent | null {
  const requestId =
    typeof record.requestId === 'string'
      ? record.requestId
      : typeof record.request_id === 'string'
        ? record.request_id
        : null;
  if (requestId === null || requestId.length === 0) return null;

  const reply = record.reply;
  if (typeof reply !== 'string' || !PERMISSION_REPLIES.has(reply)) return null;

  return { type: 'permission_reply', requestId, reply: reply as PermissionReply };
}

/**
 * Extract plain text from a string, or from an array of content blocks
 * (Anthropic/Claude-style `{type:'text', text}` blocks are supported).
 */
function extractText(value: unknown): string | null {
  if (typeof value === 'string') return value;

  if (!Array.isArray(value)) return null;

  const pieces: string[] = [];
  for (const block of value) {
    if (typeof block === 'string') {
      pieces.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const entry = block as Record<string, unknown>;
    if ((entry.type === 'text' || entry.type === 'input_text') && typeof entry.text === 'string') {
      pieces.push(entry.text);
    }
  }

  return pieces.length > 0 ? pieces.join('\n') : null;
}
