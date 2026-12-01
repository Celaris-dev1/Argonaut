import type { Message } from './types';
import type { PromptRequest, ResolvedModel, StreamDelta } from '../providers/interface';
import type { SessionStore } from '../storage/sessions';
import { newId } from '../lib/id';

/**
 * Title / summary generation.
 *
 * Both helpers run on the *small* model chain (hidden `title` / `summary`
 * agents). They are deliberately dependency-free at runtime: everything they
 * need from the rest of the system arrives as a `ResolvedModel[]` and a
 * `SessionStore`, so the module can be exercised offline with fakes.
 */

const TITLE_MAX_CHARS = 60;
const FALLBACK_TITLE_MAX_CHARS = 60;
const TITLE_MAX_TOKENS = 64;
const SUMMARY_MAX_TOKENS = 512;
const TITLE_TIMEOUT_MS = 30_000;
const SUMMARY_TIMEOUT_MS = 60_000;
const TRANSCRIPT_LIMIT = 6_000;
const TOOL_RESULT_PREVIEW = 200;
const SUMMARY_FALLBACK_MAX_CHARS = 800;

const TITLE_SYSTEM = [
  'You name coding sessions.',
  'Read the conversation and reply with a title of at most six words.',
  'Reply with the title only: no quotes, no markdown, no trailing punctuation, no "Title:" prefix.',
].join(' ');

const SUMMARY_SYSTEM = [
  'You summarize coding sessions for a developer who is resuming work later.',
  'Capture the goal, what was changed, what was decided, and what is still open.',
  'Write plain prose in at most 150 words. No headings, no bullet lists, no preamble.',
].join(' ');

/* ------------------------------------------------------------------ */
/* internal helpers                                                    */
/* ------------------------------------------------------------------ */

function partText(part: Message['parts'][number]): string {
  switch (part.type) {
    case 'text':
      return part.text;
    case 'tool_call':
      return `[called ${part.name}]`;
    case 'tool_result': {
      const body = part.output?.text ?? '';
      const preview = body.length > TOOL_RESULT_PREVIEW ? `${body.slice(0, TOOL_RESULT_PREVIEW)}…` : body;
      return `[result] ${preview}`;
    }
    case 'patch':
      return '[applied patch]';
    case 'file':
      return `[file ${part.path}]`;
    case 'image':
      return '[image]';
    case 'reasoning':
      return '';
    default:
      return '';
  }
}

function messageText(message: Message): string {
  const chunks: string[] = [];
  for (const part of message.parts) {
    const text = partText(part);
    if (text) chunks.push(text);
  }
  return chunks.join('\n').trim();
}

function roleLabel(message: Message): string {
  switch (message.role) {
    case 'user':
      return 'User';
    case 'assistant':
      return 'Assistant';
    case 'tool':
      return 'Tool';
    default:
      return 'System';
  }
}

/** Flatten a conversation into a compact transcript, keeping head + tail. */
function buildTranscript(messages: Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const text = messageText(message);
    if (!text) continue;
    lines.push(`${roleLabel(message)}: ${text}`);
  }
  const full = lines.join('\n\n');
  if (full.length <= TRANSCRIPT_LIMIT) return full;

  const half = Math.floor((TRANSCRIPT_LIMIT - 32) / 2);
  const head = full.slice(0, half);
  const tail = full.slice(full.length - half);
  return `${head}\n\n[… transcript truncated …]\n\n${tail}`;
}

function firstUserText(messages: Message[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = messageText(message);
    if (text) return text;
  }
  return '';
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > Math.floor(max / 3) ? cut.slice(0, space) : cut).trim();
}

/** Turn a raw model reply into a single clean title line. */
function sanitizeTitle(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';

  let title = firstLine;
  let previous = '';
  while (previous !== title) {
    previous = title;
    title = title.replace(/^[\s#>*_\-–—]+/, '');
    title = title.replace(/^(?:session\s+)?title\s*[:=-]\s*/i, '');
    title = title.replace(/^["'`“”‘’«»]+/, '');
  }
  title = title.replace(/["'`“”‘’«»*_]+$/, '');
  title = title.replace(/[.,;:!?]+$/, '');
  title = collapse(title);
  return clip(title, TITLE_MAX_CHARS);
}

function fallbackTitle(messages: Message[]): string {
  const text = collapse(firstUserText(messages));
  if (!text) return '';
  return clip(text, FALLBACK_TITLE_MAX_CHARS);
}

function userMessage(sessionId: string, text: string): Message {
  return {
    id: newId('msg'),
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: Date.now(),
  };
}

/**
 * Drain a provider stream into a single string.
 *
 * A terminal `done` ends the stream; an `error` delta (or a `done` carrying
 * `finishReason: 'error'`) rejects so the caller can fall through to the next
 * model in the chain.
 */
async function collectText(stream: AsyncIterable<StreamDelta>): Promise<string> {
  let text = '';
  for await (const delta of stream) {
    switch (delta.type) {
      case 'text':
        if (delta.text) text += delta.text;
        break;
      case 'error':
        throw new Error(delta.error ?? 'provider error');
      case 'done':
        if (delta.finishReason === 'error') throw new Error('provider reported an error finish reason');
        return text;
      default:
        break;
    }
  }
  return text;
}

/**
 * A promise that rejects as soon as `signal` aborts. Racing the provider
 * stream against it means the per-model deadline is honoured even when a
 * provider ignores the abort signal and never settles.
 */
function abortRejection(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let listener: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    const fail = (): void => reject(new Error('aborted'));
    if (signal.aborted) {
      fail();
      return;
    }
    listener = fail;
    signal.addEventListener('abort', fail, { once: true });
  });
  // The stream may win the race, leaving this rejection unobserved.
  promise.catch(() => {});
  return {
    promise,
    dispose: () => {
      if (listener) signal.removeEventListener('abort', listener);
    },
  };
}

/**
 * Stream a completion from the first model in `chain` that answers.
 * Returns the concatenated text; throws when every model fails.
 */
async function streamText(
  chain: ResolvedModel[],
  messages: Message[],
  system: string[],
  maxTokens: number,
  timeoutMs: number,
): Promise<string> {
  if (chain.length === 0) throw new Error('no models available');

  let lastError: unknown;
  for (const resolved of chain) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const aborted = abortRejection(controller.signal);
    try {
      const request: PromptRequest = {
        model: resolved.model.id,
        variant: resolved.variant,
        messages,
        system,
        tools: [],
        maxTokens,
        signal: controller.signal,
        cacheHints: false,
      };

      const text = await Promise.race([
        collectText(resolved.provider.stream(request) as AsyncIterable<StreamDelta>),
        aborted.promise,
      ]);

      if (text.trim().length > 0) return text;
      lastError = new Error('empty completion');
    } catch (error) {
      lastError = error;
    } finally {
      aborted.dispose();
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('title generation failed');
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

/** Optional knobs; both helpers keep working with the 3-arg contract form. */
interface TitleOptions {
  /** Per-model deadline in ms before falling through to the next model. */
  timeoutMs?: number;
}

/**
 * Generate a short human-readable title for a session and persist it via
 * `store.rename`. Never throws for model failures — it degrades to a title
 * derived from the first user message.
 */
export async function generateTitle(
  sessionId: string,
  smallChain: ResolvedModel[],
  store: SessionStore,
  opts: TitleOptions = {},
): Promise<string> {
  const messages = await store.getMessages(sessionId);
  const transcript = buildTranscript(messages);

  let title = '';
  if (transcript.length > 0) {
    try {
      const raw = await streamText(
        smallChain,
        [userMessage(sessionId, `Conversation:\n\n${transcript}\n\nTitle:`)],
        [TITLE_SYSTEM],
        TITLE_MAX_TOKENS,
        opts.timeoutMs ?? TITLE_TIMEOUT_MS,
      );
      title = sanitizeTitle(raw);
    } catch {
      title = '';
    }
  }

  if (!title) title = fallbackTitle(messages);
  if (!title) title = 'Untitled session';

  await store.rename(sessionId, title);
  return title;
}

/**
 * Produce a prose summary of a session (used by compaction and `/summary`).
 * Falls back to a transcript excerpt when the small chain is unavailable.
 */
export async function generateSummary(
  sessionId: string,
  smallChain: ResolvedModel[],
  store: SessionStore,
  opts: TitleOptions = {},
): Promise<string> {
  const messages = await store.getMessages(sessionId);
  const transcript = buildTranscript(messages);
  if (transcript.length === 0) return '';

  try {
    const raw = await streamText(
      smallChain,
      [userMessage(sessionId, `Conversation:\n\n${transcript}\n\nSummary:`)],
      [SUMMARY_SYSTEM],
      SUMMARY_MAX_TOKENS,
      opts.timeoutMs ?? SUMMARY_TIMEOUT_MS,
    );
    const summary = raw.trim();
    if (summary.length > 0) return summary;
  } catch {
    /* fall through to excerpt */
  }

  return clip(collapse(transcript), SUMMARY_FALLBACK_MAX_CHARS);
}
