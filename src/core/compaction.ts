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
 * tail. That is what lets the context builder find it and start from it: no side
 * tables, and a forked session inherits the compaction for free.
 *
 * "Live transcript" means: the newest summary message plus everything after
 * it. Older messages stay on disk (so `/undo` and exports still see them) but
 * no longer count toward the context budget, which is what stops compaction
 * from re-triggering on every subsequent turn.
 *
 * The last `compaction.keepTokens` (default 15k) tokens are always kept
 * verbatim. The summary also carries the user's latest request word for word when
 * that request is no longer in the kept tail, and the project permission rules.
 *
 * Events: `loop.compact` is emitted with phase `pre` before the summarizer
 * runs and phase `post` once the compacted transcript is written.
 */

import type { Message, Usage } from './types.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { PromptRequest, ResolvedModel, StreamDelta, ToolSchema } from '../providers/interface.ts';
import type { SessionStore } from '../storage/sessions.ts';
import type { EventBus } from './event-bus.ts';
import { ArgoError, Codes } from './errors.ts';
import { newId } from '../lib/id.ts';
import {
  approxTokens,
  CHARS_PER_TOKEN,
  clearOldOutputs,
  COMPACTION_AGENT,
  isOrphaned,
  isSummaryMessage,
  liveMessages,
  partText,
  SUMMARY_HEADING,
  tokensOf,
} from './transcript.ts';

/* ------------------------------------------------------------------ */
/* tuning                                                              */
/* ------------------------------------------------------------------ */

/** Default share of the context window reserved as headroom, in percent. */
const DEFAULT_BUFFER_PCT = 15;

/** Default number of trailing tokens kept verbatim. */
const DEFAULT_KEEP_TOKENS = 15_000;

/** Default size at which a session is compacted even when the window is larger. */
const DEFAULT_MAX_TOKENS = 100_000;

/** Room for what the transcript does not count: system prompt and tool schemas. */
const PROMPT_OVERHEAD_TOKENS = 10_000;

/** Output allowance for the summarizer. Reasoning models spend part of it thinking. */
const SUMMARY_MAX_TOKENS = 8_000;

/** Per-model deadline for the summarizer, in ms. */
const SUMMARY_TIMEOUT_MS = 120_000;

/** Tool output is clipped to this many characters in the summarizer's transcript. */
const SUMMARY_OUTPUT_CHARS = 2_000;

/** Longest user request repeated word for word in a summary. */
const MAX_REQUEST_CHARS = 8_000;

/** Fallback context window when no model descriptor is usable. */
const FALLBACK_CONTEXT = 128_000;

/** Character budget for the deterministic fallback summary. */
const FALLBACK_SUMMARY_CHARS = 4_000;

const SUMMARY_SYSTEM = [
  'Answer in text only. Do not call tools.',
  'You are the compaction agent for a coding assistant.',
  'You receive the older portion of a conversation. Rewrite it as a self-contained',
  'briefing for another assistant that will continue the work without seeing the',
  'original messages. If the portion starts with an earlier summary, merge it in:',
  'keep what still holds and drop what was superseded.',
  '',
  'Use exactly these sections, and write "none" under one that has nothing:',
  '### Objective - what the user wants, in their terms.',
  '### Requirements - constraints, preferences and corrections the user gave.',
  '### Decisions - choices made, each with its reason.',
  '### Work state - done, in progress, blocked; tests and commands with their results.',
  '### Next step - the single next action, if one is clear.',
  '### Relevant files - exact paths, with what changed or why each matters.',
  '',
  'Keep exact names, paths, commands and error messages. Leave out pleasantries and',
  'anything that re-reading a file would recover. Never invent facts that are not in',
  'the transcript, and do not continue the conversation: only write the briefing.',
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
  signal?: AbortSignal;
  tools?: ToolSchema[];
}): Promise<boolean> {
  const settings = resolveSettings(args.cfg);
  const all = await args.store.getMessages(args.sessionId);
  if (all.length === 0) return false;

  // Measure what the model will be sent, which has old tool output cleared.
  const live = liveMessages(all);
  const used = approxTokens(clearOldOutputs(live));
  if (used <= compactionLimit(args.chain, settings)) return false;

  // Nothing to gain when the live transcript already fits in the keep window.
  if (used <= settings.keepTokens) return false;

  const split = splitIndex(live, settings.keepTokens);
  if (split <= 0) return false;

  return runCompaction(args, live, split, undefined);
}

/**
 * Compact because the provider refused the prompt as too long, whatever the estimate
 * says. Keeps a smaller tail each time it is needed; returns whether anything changed.
 */
export async function forceCompact(args: Parameters<typeof maybeCompact>[0]): Promise<boolean> {
  const live = liveMessages(await args.store.getMessages(args.sessionId));
  const keep = Math.min(resolveSettings(args.cfg).keepTokens, Math.floor(approxTokens(live) / 4));
  const split = splitIndex(live, keep);
  if (split <= 0) return false;
  return runCompaction(args, live, split, undefined);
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
  tools?: ToolSchema[];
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
  maxTokens: number;
}

/** Live transcript size, in tokens, above which the session is compacted. */
function compactionLimit(chain: ResolvedModel[], settings: Settings): number {
  const contextWindow = contextWindowOf(chain);
  const buffered = contextWindow - Math.floor((contextWindow * settings.bufferPct) / 100);
  // Providers reject a request whose prompt plus output allowance exceeds the window.
  const reserve = (chain[0]?.model?.maxOutput ?? 0) + PROMPT_OVERHEAD_TOKENS;
  const reserved = reserve < contextWindow / 2 ? contextWindow - reserve : contextWindow;
  return Math.min(buffered, reserved, settings.maxTokens);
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

  let maxTokens = DEFAULT_MAX_TOKENS;
  if (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0) {
    maxTokens = Math.floor(raw.maxTokens);
  }

  return { bufferPct, keepTokens, maxTokens };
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
 * `tool` message whose `tool_call` fell into the summarized head. Walk the split
 * forward past such messages; when only results are left, walk back to their call.
 */
function alignSplit(messages: Message[], split: number): number {
  let index = split;
  while (index < messages.length && isOrphaned(messages[index]!)) index++;
  if (index < messages.length) return index;
  index = split;
  while (index > 0 && isOrphaned(messages[index]!)) index--;
  return index;
}

/* ------------------------------------------------------------------ */
/* compaction driver                                                   */
/* ------------------------------------------------------------------ */

async function runCompaction(
  args: { sessionId: string; store: SessionStore; chain: ResolvedModel[]; cfg: LoadedConfig; bus: EventBus; signal?: AbortSignal; tools?: ToolSchema[] },
  live: Message[],
  rawSplit: number,
  focus: string | undefined,
): Promise<boolean> {
  const split = alignSplit(live, rawSplit);
  // A head that is only the previous summary has nothing left to condense.
  if (split <= 0 || split >= live.length || (split === 1 && isSummaryMessage(live[0]!))) return false;

  const head = live.slice(0, split);
  const tail = live.slice(split);
  const keptTokens = approxTokens(tail);

  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'pre', keptTokens });

  const summary = await summarize(args, head, focus);
  // Interrupted: leave the transcript as it was rather than store a poor summary.
  if (args.signal?.aborted) throw new ArgoError(Codes.Abort, 'aborted');
  const rules = projectRules(args.cfg);
  const request = lostRequest(head, tail);
  const summaryMessage = buildSummaryMessage(args.sessionId, summary, request, rules, tail);

  await args.store.appendMessage(summaryMessage);

  args.bus.emit('loop.compact', { sessionId: args.sessionId, phase: 'post', keptTokens });
  return true;
}

/**
 * Ask the small model chain for a summary of `head`. Falls back to a
 * deterministic excerpt when every model fails, so compaction never blocks a
 * turn on a flaky provider.
 */
async function summarize(
  args: { sessionId: string; chain: ResolvedModel[]; signal?: AbortSignal; tools?: ToolSchema[] },
  head: Message[],
  focus: string | undefined,
): Promise<string> {
  const transcript = renderTranscript(head);
  if (transcript.trim() === '') return '';

  const prompt = buildPrompt(transcript, focus);

  for (const resolved of args.chain) {
    if (args.signal?.aborted) break;
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    const timer = setTimeout(stop, SUMMARY_TIMEOUT_MS);
    args.signal?.addEventListener('abort', stop, { once: true });
    try {
      const request: PromptRequest = {
        model: resolved.model.id,
        messages: [userMessage(args.sessionId, prompt)],
        system: [SUMMARY_SYSTEM],
        // Offered but not wanted: some providers refuse a request without tools.
        tools: args.tools ?? [],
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
      args.signal?.removeEventListener('abort', stop);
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

/** The transcript as the summarizer reads it: no reasoning, and long tool output clipped. */
function renderTranscript(messages: Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const body = message.parts
      .filter((part) => part.type !== 'reasoning')
      .map((part) => (part.type === 'tool_result' ? clip(partText(part), SUMMARY_OUTPUT_CHARS) : partText(part)))
      .join('\n')
      .trim();
    if (body === '') continue;
    lines.push(`[${message.role}] ${body}`);
  }
  return lines.join('\n\n');
}

/** Shorten long text, keeping both ends: errors tend to be at the bottom. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters left out ...]\n${text.slice(-half)}`;
}

/** The user's latest request, when the kept tail no longer contains one. */
function lostRequest(head: Message[], tail: Message[]): string {
  if (tail.some((m) => m.role === 'user')) return '';
  const last = head.filter((m) => m.role === 'user').at(-1);
  if (last !== undefined) return clip(last.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim(), MAX_REQUEST_CHARS);
  // Already lost in an earlier compaction: carry its copy forward.
  const earlier = head.find(isSummaryMessage)?.parts.find((p) => p.type === 'text');
  if (earlier?.type !== 'text') return '';
  const start = earlier.text.indexOf(REQUEST_HEADING);
  if (start < 0) return '';
  const end = earlier.text.indexOf(RULES_HEADING, start);
  return earlier.text.slice(start + REQUEST_HEADING.length, end < 0 ? undefined : end).trim();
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

const REQUEST_HEADING = "### The user's latest request, word for word";
const RULES_HEADING = '### Project rules (re-injected after compaction)';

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
 * `created_at, rowid`), which is where the live transcript begins.
 */
function buildSummaryMessage(
  sessionId: string,
  summary: string,
  request: string,
  rules: string[],
  tail: Message[],
): Message {
  const blocks: string[] = [SUMMARY_HEADING];

  blocks.push(summary.trim() !== '' ? summary.trim() : '(no summary available)');

  if (request !== '') blocks.push('', REQUEST_HEADING, request);

  if (rules.length > 0) {
    blocks.push(
      '',
      RULES_HEADING,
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
