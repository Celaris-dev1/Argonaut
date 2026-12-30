/**
 * transcript — shared rules for what the model sees of a session.
 *
 * The stored transcript is the full record. The *live* transcript is the part that
 * still reaches the model: the newest compaction summary and everything after it,
 * with old tool output cleared. Context building and compaction both measure the
 * live transcript, so they must agree on it; that is why it lives here.
 */
import type { Message, Part, ToolResultPart } from './types.ts';

/** Rough chars-per-token ratio. */
export const CHARS_PER_TOKEN = 4;

/** Agent tag written onto a compaction summary message. */
export const COMPACTION_AGENT = 'compaction';

/** Heading that identifies a compaction summary inside the transcript. */
export const SUMMARY_HEADING = '## Compacted conversation summary';

/** Tool output kept verbatim, counted back from the newest. */
export const KEEP_OUTPUT_TOKENS = 40_000;

/**
 * Old tool output is cleared in steps of this size. Clearing a little on every call
 * would change the start of the prompt each time and defeat provider prompt caches.
 */
export const CLEAR_STEP_TOKENS = 20_000;

/** Stands in for tool output that was cleared. */
export const CLEARED_OUTPUT = '[old tool output cleared to save context; run the tool again if you need it]';

/** Outputs smaller than this are never worth clearing. */
const MIN_CLEARED_CHARS = 400;

/** Nominal cost of one image, which has no text to measure. */
const IMAGE_TOKENS = 1_200;

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export function partText(part: Part): string {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return part.text;
    case 'tool_call':
      return `${part.name}(${safeJson(part.input)})`;
    case 'tool_result':
      return part.output?.text ?? '';
    case 'patch':
      return part.patchText;
    case 'file':
      return part.path;
    default:
      return '';
  }
}

export function messageText(message: Message): string {
  let out = '';
  for (const part of message.parts) out += partText(part);
  return out;
}

export function tokensOf(message: Message): number {
  let images = 0;
  for (const part of message.parts) {
    if (part.type === 'image') images += 1;
    if (part.type === 'tool_result') {
      images += part.output?.attachments?.filter((a) => a.type === 'image').length ?? 0;
    }
  }
  return Math.ceil(messageText(message).length / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

export function approxTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) total += tokensOf(message);
  return total;
}

export function isSummaryMessage(message: Message): boolean {
  if (message.role !== 'system' || message.agent !== COMPACTION_AGENT) return false;
  return message.parts.some((p) => p.type === 'text' && p.text.startsWith(SUMMARY_HEADING));
}

/** The newest compaction summary (if any) and everything after it. */
export function liveMessages(messages: Message[]): Message[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isSummaryMessage(messages[i]!)) return messages.slice(i);
  }
  return messages;
}

/** A message that cannot open a transcript: a tool result without its call, or nothing at all. */
export function isOrphaned(message: Message): boolean {
  if (message.role === 'tool' || message.parts.length === 0) return true;
  return message.parts.every((p) => p.type === 'tool_result');
}

/**
 * Clear the oldest tool outputs once there is a full step of them beyond the newest
 * `KEEP_OUTPUT_TOKENS`. The result depends only on the messages, and stays the same
 * until another step's worth has accumulated. Skill text is instructions, so it stays.
 */
export function clearOldOutputs(messages: Message[]): Message[] {
  const names = new Map<string, string>();
  let total = 0;
  const cost = (part: ToolResultPart): number => Math.ceil((part.output?.text ?? '').length / CHARS_PER_TOKEN);
  const clearable = (part: Part): part is ToolResultPart =>
    part.type === 'tool_result' &&
    (part.output?.text ?? '').length >= MIN_CLEARED_CHARS &&
    names.get(part.callId) !== 'skill';

  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') names.set(part.id, part.name);
      else if (clearable(part)) total += cost(part);
    }
  }

  const steps = Math.floor((total - KEEP_OUTPUT_TOKENS) / CLEAR_STEP_TOKENS);
  if (steps <= 0) return messages;

  let left = steps * CLEAR_STEP_TOKENS;
  let done = false;
  return messages.map((message) => {
    if (done || !message.parts.some(clearable)) return message;
    const parts = message.parts.map((part): Part => {
      if (done || !clearable(part)) return part;
      if (cost(part) > left) {
        done = true;
        return part;
      }
      left -= cost(part);
      return { ...part, output: { text: CLEARED_OUTPUT } };
    });
    return { ...message, parts };
  });
}
