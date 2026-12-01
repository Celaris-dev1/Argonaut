/**
 * compaction — keeps a session inside its model's context window.
 *
 * Two entry points:
 *
 *  - `maybeCompact` runs once per turn. It measures how much of the primary
 *    model's context window the transcript would occupy and, when the *free*
 *    space drops below `compaction.bufferPct` (default 15%), summarizes the
 *    older half of the conversation with the hidden `compaction` agent on the
 *    small model chain.
 *  - `compactNow` is the explicit `/compact` path: it always summarizes, and
 *    accepts an optional `focus` hint that is passed to the summarizer.
 *
 * The summary is persisted as a `system` message carrying the `compaction`
 * agent tag, so the transcript itself becomes the compacted artifact — no
 * side tables, and a forked session inherits the compaction for free. The last
 * `compaction.keepTokens` (default 15k) tokens of the transcript are always
 * kept verbatim, and project rules are re-injected into the summary so the
 * model does not lose its instructions after the older turns are dropped.
 *
 * Events: `loop.compact` is emitted with phase `pre` before the summarizer
 * runs and phase `post` once the compacted transcript is written.
 */

import type { Message, Part, SessionMeta, Usage } from './types.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { ResolvedModel, PromptRequest, StreamDelta } from '../providers/interface.ts';
import type { SessionStore } from '../storage/sessions.ts';
import type { EventBus } from './event-bus.ts';
import { ArgoError, Codes } from './errors.ts';
import { newId } from '../lib/id.ts';

/* ------------------------------------------------------------------ */
/* tuning                                                              */
/* ------------------------------------------------------------------ */

/** Default share of the context window reserved as headroom, in percent. */
const DEFAULT_BUFFER_PCT = 15;

/** Default number of trailing tokens kept verbatim. */
const DEFAULT_KEEP_TOKENS = 15_000;

/** Rough chars-per-token ratio (matches context-builder). */
const CHARS_PER_TOKEN = 4;

/** Upper bound on the summary length we ask the model for. */
const SUMMARY_MAX_TOKENS = 2_000;

/** Per-model deadline for the summarizer, in ms. */
const SUMMARY_TIMEOUT_MS = 60_000;

/** Agent tag written onto the summary message. */
const COMPACTION_AGENT = 'compaction';

/** Marker heading used to recognise a previously written summary. */
const SUMMARY_HEADING = '## Compacted conversation summary';

/** Fallback context window when the model descriptor is unusable. */
const FALLBACK_CONTEXT = 128_000;

const SUMMARY_SYSTEM = [
  'You are the compaction agent for a coding assistant.',
  'You receive the older portion of a conversation and must rewrite it as a',
  'dense, self-contained briefing for another assistant that will continue the',
  'work without seeing the original messages.',
  '',
  'Preserve, in this order of importance:',
  '  1. the user\'s goals, constraints and explicit preferences;',
  '  2. decisions already made and the reasons behind them;',
  '  3. files created or modified, with their paths and what changed;',
  '  4. commands run and their meaningful results (pass/fail, key errors);',
  '  5. open questions, unfinished work and known pitfalls.',
  '',
  'Drop pleasantries, redundant tool chatter and anything recoverable by',
  're-reading a file. Write compact prose with short bullet lists. Never invent',
  'facts that are not in the transcript.',
].join('\n');

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

export interface CompactionArgs {
  sessionId: string;
  store: SessionStore;
  chain: ResolvedModel[];
  cfg: LoadedConfig;
  bus: EventBus;
}

export interface CompactNowArgs extends CompactionArgs {
  /** Optional hint telling the summarizer what to prioritise. */
  focus?: string;
}

/**
 * Compact the session if the free context is below the configured buffer.
 *
 * @returns `true` when a compaction was performed, `false` when the transcript
 *          already fits comfortably (or there is nothing worth compacting).
 */
export async function maybeCompact(args: CompactionArgs): Promise<boolean> {
  const settings = resolveSettings(args.cfg);
  const messages = await args.store.getMessages(args.sessionId);
  if (messages.length === 0) return false;

  const contextWindow = contextWindowOf(args.chain);
  const used = approxTokens(messages);
  const free = contextWindow - used;
  const threshold = Math.floor((contextWindow * settings.bufferPct) / 100);

  if (free >= threshold) return false;

  // Nothing to gain when the whole transcript already fits in the keep window.
  const keep = settings.keepTokens;
  if (used <= keep) return false;

  const split = splitIndex(messages, keep);
  if (split <= 0) return false;

  await runCompaction(args, messages, split, settings.keepTokens, undefined);
  return true;
}

/**
 * Compact the session unconditionally (`/compact`).
 *
 * Unlike {@link maybeCompact} this always summarizes the older portion, even
 * when the transcript is small — the user asked for it. When there is nothing
 * older than the keep window the call is a no-op.
 */
export async function compactNow(args: CompactNowArgs): Promise<void> {
  const settings = resolveSettings(args.cfg);
  const messages = await args.store.getMessages(args.sessionId);
  if (messages.length === 0) return;

  const split = splitIndex(messages, settings.keepTokens);
  if (split <= 0) return;

  await runCompaction(args, messages, split, settings.keepTokens, args.focus);
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

interface Settings {
  bufferPct: number;
  keepTokens: number;
}

function resolveSettings(cfg: LoadedConfig): Settings {
  const raw = cfg.config.compaction ?? {};

  let bufferPct = DEFAULT_BUFFER_PCT;
  if (typeof raw.bufferPct === 'number' && Number.isFinite(raw.bufferPct)) {
    // Clamp to a sane band: 0 would compact on every turn, >100 never.
    bufferPct = Math.min(100, Math.max(0, raw.bufferPct));
  }

  let keepTokens = DEFAULT_KEEP_TOKENS;
  if (typeof raw.keepTokens === 'number' && Number.isFinite(raw.keepTokens) && raw.keepTokens > 0) {
    keepTokens = Math.floor(raw.keepTokens);
  }

  return { bufferPct, keepTokens };
}

function contextWindowOf(chain: ResolvedModel[]): number {
  for (const resolved of chain) {
    const context = resolved?.model?.context;
    if (typeof context === 'number' && Number.isFinite(context) && context > 0) {
      return Math.floor(context);
    }
  }
  return FALLBACK_CONTEXT;
}

/* ------------------------------------------------------------------ */
/* token accounting                                                    */
/* ------------------------------------------------------------------ */

function partText(part: Part): string {
  switch (part.type) {
    case 'text':
      return part.text;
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
    case 'image':
      return '';
    default:
      return '';
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function messageText(message: Message): string {
  let out = '';
  for (const part of message.parts) out += partText(part);
  return out;
}

function tokensOf(message: Message): number {
  return Math.ceil(messageText(message).length / CHARS_PER_TOKEN);
}

function approxTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) total += tokensOf(message);
  return total;
}

/* ------------------------------------------------------------------ */
/* windowing                                                           */
/* ------------------------------------------------------------------ */

/**
 * Index of the first message that must be kept verbatim: walk backwards until
 * `keepTokens` worth of transcript has been accumulated. Always leaves at
 * least one message in the kept tail and at least one in the summarized head.
 */
function splitIndex(messages: Message[], keepTokens: number): number {
  let used = 0;
  let index = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = tokensOf(messages[i]!);
    if (used + cost > keepTokens && index < messages.length) break;
    used += cost;
    index = i;
  }
  // Never summarize everything: keep at least the final message.
  if (index >= messages.length) index = messages.length - 1;
  // Never keep everything: there must be a head to summarize.
  if (index <= 0) return 0;
  return index;
}

/**
 * A kept tail must not begin with an orphaned tool result: providers reject a
 * `tool` message whose `tool_call` fell into the summarized head. We walk the
 * split forward past such messages so the tail starts on a clean boundary.
 */
function alignSplit(messages: Message[], split: number): number {
  let index = split;
  while (index < messages.length && isOrphanedHead(messages[index]!)) index++;
  return index >= messages.length ? split : index;
}

function isOrphanedHead(message: Message): boolean {
  if (message.role === 'tool') return true;
  if (message.parts.length === 0) return true;
  return message.parts.every((p) => p.type === 'tool_result');
}

/* ------------------------------------------------------------------ */
/* summarisation                                                       */
/* ------------------------------------------------------------------ */

async function runCompaction(
  args: CompactionArgs,
  messages: Message[],
  rawSplit: number,
  keepTokens: number,
  focus: string | undefined,
): Promise<void> {
  const split = alignSplit(messages, rawSplit);
  if (split <= 0 || split >= messages.length) return;

  const head = messages.slice(0, split);
  const tail = messages.slice(split);

  const keptTokens = approxTokens(tail);
  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'pre', keptTokens });

  const summary = await summarize(args, head, focus);
  const rules = projectRules(args.cfg);

  const summaryMessage = buildSummaryMessage(args.sessionId, summary, rules, messages);

  await args.store.appendMessage(summaryMessage);

  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'post', keptTokens });
}

/**
 * Ask the small model chain for a summary of `head`. Falls back to a
 * deterministic excerpt when every model fails, so compaction never blocks a
 * turn on a flaky provider.
 */
async function summarize(
  args: CompactionArgs,
  head: Message[],
  focus: string | undefined,
): Promise<string> {
  const transcript = renderTranscript(head);
  if (transcript.trim() === '') return '';

  const prompt = buildPrompt(transcript, focus);

  for (const resolved of args.chain) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS);
    try {
      const request: PromptRequest = {
        model: resolved.model.id,
        messages: [userMessage(args.sessionId, prompt)],
        system: [SUMMARY_SYSTEM],
        tools: [],
        maxTokens: SUMMARY_MAX_TOKENS,
        signal: controller.signal,
        cacheHints: false,
      };
      if (resolved.variant !== undefined) request.variant = resolved.variant;

      let text = '';
      for await (const delta of resolved.provider.stream(request) as AsyncIterable<StreamDelta>) {
        if (delta.type === 'text' && typeof delta.text === 'string') {
          text += delta.text;
        } else if (delta.type === 'error') {
          throw new ArgoError(
            Codes.ProviderHttp,
            `compaction summarizer failed: ${delta.error ?? 'unknown error'}`,
          );
        } else if (delta.type === 'done') {
          break;
        }
      }

      const trimmed = text.trim();
      if (trimmed.length > 0) return trimmed;
    } catch {
      // Try the next model in the chain.
    } finally {
      clearTimeout(timer);
    }
  }

  return fallbackSummary(head);
}

function buildPrompt(transcript: string, focus: string | undefined): string {
  const parts = [
    'Summarize the following older portion of a conversation.',
    'The messages after it are kept verbatim and will follow your summary.',
  ];
  if (focus !== undefined && focus.trim() !== '') {
    parts.push('', `Focus especially on: ${focus.trim()}`);
  }
  parts.push('', '--- BEGIN TRANSCRIPT ---', transcript, '--- END TRANSCRIPT ---');
  return parts.join('\n');
}

function renderTranscript(messages: Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const body = messageText(message).trim();
    if (body === '') continue;
    lines.push(`[${message.role}] ${body}`);
  }
  return lines.join('\n\n');
}

/** Deterministic last-resort summary: a clipped transcript excerpt. */
function fallbackSummary(head: Message[]): string {
  const transcript = renderTranscript(head);
  const collapsed = transcript.replace(/\s+/g, ' ').trim();
  const limit = 4_000;
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit)}…`;
}

/* ------------------------------------------------------------------ */
/* summary message                                                     */
/* ------------------------------------------------------------------ */

function projectRules(cfg: LoadedConfig): string[] {
  const rules = cfg.config.permissions?.rules ?? [];
  const managed = cfg.config.permissions?.managed_denies ?? [];
  const out: string[] = [];
  for (const rule of [...rules, ...managed]) {
    if (!rule || typeof rule.action !== 'string' || typeof rule.pattern !== 'string') continue;
    out.push(`${rule.effect} ${rule.action}(${rule.pattern})`);
  }
  return out;
}

function buildSummaryMessage(
  sessionId: string,
  summary: string,
  rules: string[],
  source: Message[],
): Message {
  const blocks: string[] = [SUMMARY_HEADING];

  if (summary.trim() !== '') {
    blocks.push(summary.trim());
  } else {
    blocks.push('(no summary available)');
  }

  if (rules.length > 0) {
    blocks.push('', '### Project rules (re-injected after compaction)', ...rules.map((r) => `- ${r}`));
  }

  const text = blocks.join('\n');

  const usage: Usage = {
    input: 0,
    output: Math.ceil(text.length / CHARS_PER_TOKEN),
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  };

  const message: Message = {
    id: newId('msg'),
    sessionId,
    role: 'system',
    parts: [{ type: 'text', text }],
    createdAt: Date.now(),
    usage,
    agent: COMPACTION_AGENT,
  };

  const last = source[source.length - 1];
  if (last !== undefined) message.parentMessageId = last.id;

  return message;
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

/* ------------------------------------------------------------------ */
/* re-exports for the loop (kept internal to the module surface)       */
/* ------------------------------------------------------------------ */

/** Session metadata is not needed by compaction; the type import keeps the
 *  public signature honest for callers that pass a full session object. */
export type { SessionMeta };
