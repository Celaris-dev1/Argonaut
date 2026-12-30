/**
 * A model's thinking, on its way in and back out again.
 *
 * Models that think between tool calls expect to see that thinking again with the results. Without
 * it they work everything out anew at each step, which is slower and costs more, and some providers
 * refuse the request. There is no standard for it, so it goes back the way it came, and only to the
 * model it came from.
 */
import type { Message, ReasoningPart } from '../core/types.ts';
import { HttpStatusError } from '../lib/http.ts';

/** Where a provider puts thinking: in one of two fields, or as parts of the content (Mistral). */
export type ThoughtField = NonNullable<ReasoningPart['field']>;

interface Delta {
  content?: unknown;
  reasoning?: unknown;
  reasoning_content?: unknown;
}

/** The thinking and the text in one piece of a reply. */
export function readDelta(delta: Delta): { thoughts?: { text: string; field: ThoughtField }; text: string } {
  for (const field of ['reasoning', 'reasoning_content'] as const) {
    const value = delta[field];
    if (typeof value === 'string' && value.length > 0) return { thoughts: { text: value, field }, text: textOf(delta.content) };
  }
  if (Array.isArray(delta.content)) {
    const thinking = delta.content.map((part) => (part?.type === 'thinking' ? textOf(part.thinking) : '')).join('');
    if (thinking) return { thoughts: { text: thinking, field: 'thinking' }, text: textOf(delta.content) };
  }
  return { text: textOf(delta.content) };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('');
}

/** What to add to an assistant message so that `model` ("provider/model") sees its thinking again. */
export function thoughtsFor(message: Message, model: string, text: string): Record<string, unknown> {
  if (message.model?.split('#')[0] !== model) return {};
  const parts = message.parts.filter((p): p is ReasoningPart => p.type === 'reasoning' && p.field !== undefined && p.text !== '');
  const field = parts[0]?.field;
  if (field === undefined) return {};
  const thoughts = parts.map((p) => p.text).join('');
  if (field !== 'thinking') return { [field]: thoughts };
  return { content: [{ type: 'thinking', thinking: [{ type: 'text', text: thoughts }] }, ...(text ? [{ type: 'text', text }] : [])] };
}

/** Models whose provider refused to be sent thinking. They are not sent any for the rest of the process. */
const refused = new Set<string>();

export function acceptsThoughts(model: string): boolean {
  return !refused.has(model);
}

/** Whether a request failed because of the thinking in it, and should be sent again without. */
export function refusesThoughts(model: string, err: unknown): boolean {
  if (!(err instanceof HttpStatusError) || (err.status !== 400 && err.status !== 422) || refused.has(model)) return false;
  if (!/reasoning|thinking/i.test(err.body)) return false;
  refused.add(model);
  return true;
}
