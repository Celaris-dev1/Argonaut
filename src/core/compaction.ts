/**
 * compaction — keeps a session inside its model's context window.
 *
 * Two entry points:
 *
 *  - `maybeCompact` runs once per turn. It measures how much of the primary
 *    model's context window the *live* transcript occupies and, when the free
 *    space drops below `compaction.bufferPct` (default 15%), summarizes the
 *    older portion of the conversation with the hidden `compaction` agent on
 *    the small model chain.
 *  - `compactNow` is the explicit `/compact` path: it always summarizes, and
 *    accepts an optional `focus` hint that is passed to the summarizer.
 *
 * The summary is persisted as a `system` message tagged with the `compaction`
 * agent and timestamped so that it sorts immediately *before* the verbatim
 * tail. That keeps it adjacent to the recent turns, which means the
 * context-builder's tail window always retains it — no side tables, and a
 * forked session inherits the compaction for free.
 *
 * "Live transcript" means: the newest summary message plus everything after
 * it. Older messages stay on disk (so `/undo` and exports still see them) but
 * no longer count toward the context budget, which is what stops compaction
 * from re-triggering on every subsequent turn.
 *
 * The last `compaction.keepTokens` (default 15k) tokens are always kept
 * verbatim, and project permission rules are re-injected into the summary so
 * the model does not lose its instructions once the older turns are dropped.
 *
 * Events: `loop.compact` is emitted with phase `pre` before the summarizer
 * runs and phase `post` once the compacted transcript is written.
 */

import type { Message, Part, Usage } from './types.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { PromptRequest, ResolvedModel, StreamDelta } from '../providers/interface.ts';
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

/** Heading that identifies a compaction summary inside the transcript. */
const SUMMARY_HEADING = '## Compacted conversation summary';

/** Fallback context window when no model descriptor is usable. */
const FALLBACK_CONTEXT = 128_000;

/** Character budget for the deterministic fallback summary. */
const FALLBACK_SUMMARY_CHARS = 4_000;

const SUMMARY_SYSTEM = [
  'You are the compaction agent for a coding assistant.',
  'You receive the older portion of a conversation and must rewrite it as a',
  'dense, self-contained briefing for another assistant that will continue the',
  'work without seeing the original messages.',
  '',
  'Preserve, in this order of importance:',
  "  1. the user's goals, constraints and explicit preferences;",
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

/**
 * Compact the session if the free context is below the configured buffer.
 *
 * @returns `true` when a compaction was performed, `false` when the transcript
 *          already fits comfortably (or there is nothing worth compacting).
 */
export async function maybeCompact(args: {
  sessionId: string;
  store: SessionStore;
  chain: ResolvedModel[];
  cfg: LoadedConfig;
  bus: EventBus;
}): Promise<boolean> {
  const settings = resolveSettings(args.cfg);
  const all = await args.store.getMessages(args.sessionId);
  if (all.length === 0) return false;

  const live = liveMessages(all);
  const used = approxTokens(live);
  const contextWindow = contextWindowOf(args.chain);
  const free = contextWindow - used;
  const threshold = Math.floor((contextWindow * settings.bufferPct) / 100);

  if (free >= threshold) return false;

  // Nothing to gain when the live transcript already fits in the keep window.
  if (used <= settings.keepTokens) return false;

  const split = splitIndex(live, settings.keepTokens);
  if (split <= 0) return false;

  await runCompaction(args, live, split, undefined);
  return true;
}

/**
 * Compact the session unconditionally (`/compact`).
 *
 * Unlike {@link maybeCompact} this always summarizes the older portion, even
 * when the transcript is small — the user asked for it. When nothing falls
 * outside the keep window the call is a no-op.
 */
export async function compactNow(args: {
  sessionId: string;
  store: SessionStore;
  chain: ResolvedModel[];
  cfg: LoadedConfig;
  bus: EventBus;
  focus?: string;
}): Promise<void> {
  const settings = resolveSettings(args.cfg);
  const all = await args.store.getMessages(args.sessionId);
  if (all.length === 0) return;

  const live = liveMessages(all);
  const split = splitIndex(live, settings.keepTokens);
  if (split <= 0) return;

  await runCompaction(args, live, split, args.focus);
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
/* live transcript                                                     */
/* ------------------------------------------------------------------ */

function isSummaryMessage(message: Message): boolean {
  if (message.role !== 'system') return false;
  if (message.agent !== COMPACTION_AGENT) return false;
  return message.parts.some((p) => p.type === 'text' && p.text.startsWith(SUMMARY_HEADING));
}

/**
 * The portion of the transcript that still counts toward the context budget:
 * the newest compaction summary (if any) and everything after it.
 */
function liveMessages(messages: Message[]): Message[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isSummaryMessage(messages[i]!)) return messages.slice(i);
  }
  return messages;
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
 * `tool` message whose `tool_call` fell into the summarized head. Walk the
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
/* compaction driver                                                   */
/* ------------------------------------------------------------------ */

async function runCompaction(
  args: { sessionId: string; store: SessionStore; chain: ResolvedModel[]; cfg: LoadedConfig; bus: EventBus },
  live: Message[],
  rawSplit: number,
  focus: string | undefined,
): Promise<void> {
  const split = alignSplit(live, rawSplit);
  if (split <= 0 || split >= live.length) return;

  const head = live.slice(0, split);
  const tail = live.slice(split);
  const keptTokens = approxTokens(tail);

  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'pre', keptTokens });

  const summary = await summarize(args, head, focus);
  const rules = projectRules(args.cfg);
  const summaryMessage = buildSummaryMessage(args.sessionId, summary, rules, tail);

  await args.store.appendMessage(summaryMessage);

  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'post', keptTokens });
}

/**
 * Ask the small model chain for a summary of `head`. Falls back to a
 * deterministic excerpt when every model fails, so compaction never blocks a
 * turn on a flaky provider.
 */
async function summarize(
  args: { sessionId: string; chain: ResolvedModel[] },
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
  const collapsed = renderTranscript(head).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= FALLBACK_SUMMARY_CHARS) return collapsed;
  return `${collapsed.slice(0, FALLBACK_SUMMARY_CHARS)}…`;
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

/**
 * Build the persisted summary message.
 *
 * `createdAt` is set one millisecond before the first kept message so the
 * summary sorts directly ahead of the verbatim tail (the store orders by
 * `created_at, rowid`). That adjacency is what keeps the summary inside the
 * context-builder's tail window.
 */
function buildSummaryMessage(
  sessionId: string,
  summary: string,
  rules: string[],
  tail: Message[],
): Message {
  const blocks: string[] = [SUMMARY_HEADING];

  blocks.push(summary.trim() !== '' ? summary.trim() : '(no summary available)');

  if (rules.length > 0) {
    blocks.push(
      '',
      '### Project rules (re-injected after compaction)',
      ...rules.map((rule) => `- ${rule}`),
    );
  }

  const text = blocks.join('\n');

  const usage: Usage = {
    input: 0,
    output: Math.ceil(text.length / CHARS_PER_TOKEN),
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  };

  const first = tail[0];
  const createdAt = first !== undefined ? Math.max(0, first.createdAt - 1) : Date.now();

  const message: Message = {
    id: newId('msg'),
    sessionId,
    role: 'system',
    parts: [{ type: 'text', text }],
    createdAt,
    usage,
    agent: COMPACTION_AGENT,
  };

  const last = tail[tail.length - 1];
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
