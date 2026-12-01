import { describe, expect, test } from 'bun:test';
import { compactNow, maybeCompact } from '../src/core/compaction.ts';
import { EventBus } from '../src/core/event-bus.ts';
import { Db } from '../src/storage/db.ts';
import { SessionStore } from '../src/storage/sessions.ts';
import type { Message, ModelInfo, Part } from '../src/core/types.ts';
import type { LoadedConfig } from '../src/config/loader.ts';
import type { PromptRequest, Provider, ResolvedModel, StreamDelta } from '../src/providers/interface.ts';

/* ------------------------------------------------------------------ */
/* fakes                                                               */
/* ------------------------------------------------------------------ */

type Step = { text?: string; error?: string };

/** Deterministic offline provider: replays `script`, one step per call. */
class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly requests: PromptRequest[] = [];
  private calls = 0;

  constructor(private readonly script: Step[]) {}

  async listModels(): Promise<ModelInfo[]> {
    return [model('fake/small', 1_000)];
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.requests.push(req);
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls += 1;

    if (!step) {
      yield { type: 'done', finishReason: 'stop' };
      return;
    }
    if (step.error !== undefined) {
      yield { type: 'error', error: step.error };
      return;
    }
    if (step.text !== undefined) {
      // Two chunks so delta concatenation is exercised.
      const half = Math.ceil(step.text.length / 2);
      yield { type: 'text', text: step.text.slice(0, half) };
      yield { type: 'text', text: step.text.slice(half) };
    }
    yield { type: 'done', finishReason: 'stop' };
  }
}

function model(id: string, context: number): ModelInfo {
  return {
    id,
    provider: 'fake',
    context,
    maxOutput: 4_096,
    inputCost: 0,
    outputCost: 0,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
  };
}

function chain(provider: Provider, context = 1_000): ResolvedModel[] {
  return [{ provider, model: model('fake/small', context), spec: 'fake/small' }];
}

function cfg(overrides: Partial<LoadedConfig['config']> = {}): LoadedConfig {
  return { config: { ...overrides }, layers: [], invalidKeys: [] };
}

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

let seq = 0;

function textMessage(role: Message['role'], text: string, createdAt: number, sessionId = 'ses_1'): Message {
  seq += 1;
  return {
    id: `msg_${seq}`,
    sessionId,
    role,
    parts: [{ type: 'text', text }],
    createdAt,
  };
}

/** A message whose text is exactly `tokens * 4` chars → `tokens` approx tokens. */
function sized(role: Message['role'], tokens: number, createdAt: number, tag = 'x'): Message {
  return textMessage(role, `${tag}:`.padEnd(tokens * 4, tag), createdAt);
}

function toolResultMessage(callId: string, tokens: number, createdAt: number): Message {
  seq += 1;
  const part: Part = {
    type: 'tool_result',
    callId,
    output: { text: 'r'.repeat(tokens * 4) },
  };
  return {
    id: `msg_${seq}`,
    sessionId: 'ses_1',
    role: 'tool',
    parts: [part],
    createdAt,
  };
}

async function makeStore(messages: Message[]): Promise<SessionStore> {
  const db = new Db(':memory:');
  const store = new SessionStore(db);
  await store.create({
    id: 'ses_1',
    projectDir: '/repo',
    title: 'demo',
    agent: 'build',
    model: 'fake/small',
    archived: false,
  });
  for (const message of messages) await store.appendMessage(message);
  return store;
}

function collect(bus: EventBus): Array<{ phase: 'pre' | 'post'; keptTokens: number }> {
  const events: Array<{ phase: 'pre' | 'post'; keptTokens: number }> = [];
  bus.on('loop.compact', (p) => events.push({ phase: p.phase, keptTokens: p.keptTokens }));
  return events;
}

function summaryOf(messages: Message[]): Message | undefined {
  return messages.find(
    (m) => m.role === 'system' && m.agent === 'compaction',
  );
}

function summaryText(message: Message): string {
  return message.parts
    .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* maybeCompact — trigger conditions                                   */
/* ------------------------------------------------------------------ */

describe('maybeCompact', () => {
  test('does nothing when the transcript fits comfortably', async () => {
    const provider = new FakeProvider([{ text: 'unused' }]);
    const store = await makeStore([sized('user', 10, 1_000), sized('assistant', 10, 1_010)]);
    const bus = new EventBus();
    const events = collect(bus);

    const compacted = await maybeCompact({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg(),
      bus,
    });

    expect(compacted).toBe(false);
    expect(events).toEqual([]);
    expect(provider.requests).toEqual([]);
    expect((await store.getMessages('ses_1')).length).toBe(2);
  });

  test('does nothing for an empty session', async () => {
    const provider = new FakeProvider([{ text: 'unused' }]);
    const store = await makeStore([]);
    const bus = new EventBus();

    const compacted = await maybeCompact({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg(),
      bus,
    });

    expect(compacted).toBe(false);
    expect(provider.requests).toEqual([]);
  });

  test('compacts when free context drops below bufferPct', async () => {
    // 10 messages × 100 tokens = 1000 tokens against a 1000-token window.
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'SUMMARY BODY' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();
    const events = collect(bus);

    const compacted = await maybeCompact({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { bufferPct: 15, keepTokens: 100 } }),
      bus,
    });

    expect(compacted).toBe(true);
    expect(provider.requests.length).toBe(1);
    expect(events.map((e) => e.phase)).toEqual(['pre', 'post']);
    // The kept tail is one 100-token message.
    expect(events[0]!.keptTokens).toBeGreaterThan(0);
    expect(events[0]!.keptTokens).toBeLessThanOrEqual(100);

    const after = await store.getMessages('ses_1');
    expect(after.length).toBe(11);

    const summary = summaryOf(after);
    expect(summary).toBeDefined();
    expect(summaryText(summary!)).toContain('SUMMARY BODY');
    expect(summaryText(summary!)).toContain('## Compacted conversation summary');
  });

  test('keeps the last keepTokens verbatim and summarizes the rest', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();

    await maybeCompact({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { bufferPct: 15, keepTokens: 300 } }),
      bus,
    });

    const after = await store.getMessages('ses_1');
    // 3 tail messages preserved verbatim, in order, at the end.
    const tail = after.slice(-3);
    expect(tail.map((m) => m.id)).toEqual(messages.slice(-3).map((m) => m.id));

    // The summary sits immediately before the tail.
    const summary = after[after.length - 4]!;
    expect(summary.agent).toBe('compaction');
    expect(summary.role).toBe('system');

    // The summarized head is present in the summarizer prompt.
    const prompt = provider.requests[0]!.messages[0]!.parts[0]!;
    expect(prompt.type).toBe('text');
    const promptText = prompt.type === 'text' ? prompt.text : '';
    expect(promptText).toContain('m0:');
    expect(promptText).toContain('m6:');
    expect(promptText).not.toContain('m9:');
  });

  test('does not re-trigger once the live transcript has been compacted', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();
    const settings = cfg({ compaction: { bufferPct: 15, keepTokens: 100 } });

    expect(
      await maybeCompact({ sessionId: 'ses_1', store, chain: chain(provider), cfg: settings, bus }),
    ).toBe(true);

    const callsAfterFirst = provider.requests.length;
    expect(
      await maybeCompact({ sessionId: 'ses_1', store, chain: chain(provider), cfg: settings, bus }),
    ).toBe(false);
    expect(provider.requests.length).toBe(callsAfterFirst);
  });

  test('respects a custom bufferPct', async () => {
    // 500 tokens used of a 1000-token window → 50% free.
    const messages: Message[] = [];
    for (let i = 0; i < 5; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();

    // Default 15% buffer: 50% free is plenty → no compaction.
    expect(
      await maybeCompact({
        sessionId: 'ses_1',
        store,
        chain: chain(provider),
        cfg: cfg({ compaction: { keepTokens: 100 } }),
        bus,
      }),
    ).toBe(false);

    // A 60% buffer means we need 60% free → compact.
    expect(
      await maybeCompact({
        sessionId: 'ses_1',
        store,
        chain: chain(provider),
        cfg: cfg({ compaction: { bufferPct: 60, keepTokens: 100 } }),
        bus,
      }),
    ).toBe(true);
  });

  test('does nothing when the whole transcript fits in the keep window', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();

    const compacted = await maybeCompact({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { bufferPct: 100, keepTokens: 5_000 } }),
      bus,
    });

    expect(compacted).toBe(false);
    expect(provider.requests).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* compactNow                                                          */
/* ------------------------------------------------------------------ */

describe('compactNow', () => {
  test('compacts even when the transcript is small', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'FORCED SUMMARY' }]);
    const store = await makeStore(messages);
    const bus = new EventBus();
    const events = collect(bus);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus,
    });

    expect(provider.requests.length).toBe(1);
    expect(events.map((e) => e.phase)).toEqual(['pre', 'post']);

    const after = await store.getMessages('ses_1');
    expect(after.length).toBe(7);
    expect(summaryText(summaryOf(after)!)).toContain('FORCED SUMMARY');
  });

  test('passes the focus hint to the summarizer', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
      focus: 'the database migration plan',
    });

    const part = provider.requests[0]!.messages[0]!.parts[0]!;
    const text = part.type === 'text' ? part.text : '';
    expect(text).toContain('the database migration plan');
  });

  test('is a no-op when nothing falls outside the keep window', async () => {
    const store = await makeStore([sized('user', 10, 1_000), sized('assistant', 10, 1_010)]);
    const provider = new FakeProvider([{ text: 'S' }]);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 15_000 } }),
      bus: new EventBus(),
    });

    expect(provider.requests).toEqual([]);
    expect((await store.getMessages('ses_1')).length).toBe(2);
  });

  test('is a no-op for an empty session', async () => {
    const store = await makeStore([]);
    const provider = new FakeProvider([{ text: 'S' }]);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg(),
      bus: new EventBus(),
    });

    expect(provider.requests).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* summarizer request shape                                            */
/* ------------------------------------------------------------------ */

describe('summarizer request', () => {
  test('uses the small chain with no tools and a dedicated system prompt', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
    });

    const req = provider.requests[0]!;
    expect(req.model).toBe('fake/small');
    expect(req.tools).toEqual([]);
    expect(req.system.length).toBe(1);
    expect(req.system[0]).toContain('compaction agent');
    expect(req.signal).toBeDefined();
    expect(req.maxTokens).toBeGreaterThan(0);
  });

  test('falls through to the next model when the first one errors', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const broken = new FakeProvider([{ error: 'boom' }]);
    const healthy = new FakeProvider([{ text: 'SECOND MODEL SUMMARY' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: [
        { provider: broken, model: model('fake/broken', 1_000), spec: 'fake/broken' },
        { provider: healthy, model: model('fake/healthy', 1_000), spec: 'fake/healthy' },
      ],
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
    });

    expect(broken.requests.length).toBe(1);
    expect(healthy.requests.length).toBe(1);
    expect(summaryText(summaryOf(await store.getMessages('ses_1'))!)).toContain(
      'SECOND MODEL SUMMARY',
    );
  });

  test('falls back to a transcript excerpt when every model fails', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ error: 'down' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
    });

    const after = await store.getMessages('ses_1');
    const summary = summaryOf(after);
    expect(summary).toBeDefined();
    // The deterministic fallback still carries the older turns.
    expect(summaryText(summary!)).toContain('m0:');
  });

  test('falls back when the chain is empty', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: [],
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
    });

    const summary = summaryOf(await store.getMessages('ses_1'));
    expect(summary).toBeDefined();
    expect(summaryText(summary!)).toContain('m0:');
  });
});

/* ------------------------------------------------------------------ */
/* project rules re-injection                                          */
/* ------------------------------------------------------------------ */

describe('project rules', () => {
  test('are re-injected into the summary', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({
        compaction: { keepTokens: 200 },
        permissions: {
          rules: [{ action: 'shell', pattern: 'git push *', effect: 'ask' }],
          managed_denies: [{ action: 'write', pattern: '.env*', effect: 'deny' }],
        },
      }),
      bus: new EventBus(),
    });

    const text = summaryText(summaryOf(await store.getMessages('ses_1'))!);
    expect(text).toContain('Project rules');
    expect(text).toContain('ask shell(git push *)');
    expect(text).toContain('deny write(.env*)');
  });

  test('are omitted when no rules are configured', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 200 } }),
      bus: new EventBus(),
    });

    const text = summaryText(summaryOf(await store.getMessages('ses_1'))!);
    expect(text).not.toContain('Project rules');
  });
});

/* ------------------------------------------------------------------ */
/* tool-boundary alignment                                             */
/* ------------------------------------------------------------------ */

describe('tail alignment', () => {
  test('never starts the kept tail on an orphaned tool result', async () => {
    // 6 × 100 tokens; keepTokens 250 → naive split at index 4, which is a
    // tool message. The split must move forward so the tail is provider-valid.
    const messages: Message[] = [
      sized('user', 100, 1_000, 'm0'),
      sized('assistant', 100, 1_010, 'm1'),
      sized('user', 100, 1_020, 'm2'),
      sized('assistant', 100, 1_030, 'm3'),
      toolResultMessage('call_1', 100, 1_040),
      sized('user', 100, 1_050, 'm5'),
    ];

    const provider = new FakeProvider([{ text: 'S' }]);
    const store = await makeStore(messages);

    await compactNow({
      sessionId: 'ses_1',
      store,
      chain: chain(provider),
      cfg: cfg({ compaction: { keepTokens: 250 } }),
      bus: new EventBus(),
    });

    const after = await store.getMessages('ses_1');
    const summaryIndex = after.findIndex((m) => m.agent === 'compaction');
    expect(summaryIndex).toBeGreaterThanOrEqual(0);

    const tail = after.slice(summaryIndex + 1);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail[0]!.role).not.toBe('tool');
    expect(tail[0]!.id).toBe(messages[5]!.id);
  });
});

/* ------------------------------------------------------------------ */
/* repeated compaction                                                 */
/* ------------------------------------------------------------------ */

describe('repeated compaction', () => {
  test('a second compaction folds the previous summary into the new one', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) messages.push(sized('user', 100, 1_000 + i * 10, `m${i}`));

    const provider = new FakeProvider([{ text: 'FIRST' }, { text: 'SECOND' }]);
    const store = await makeStore(messages);
    const settings = cfg({ compaction: { keepTokens: 100 } });

    await compactNow({ sessionId: 'ses_1', store, chain: chain(provider), cfg: settings, bus: new EventBus() });
    const first = await store.getMessages('ses_1');
    expect(first.filter((m) => m.agent === 'compaction').length).toBe(1);

    // Append more turns so there is something new to compact.
    for (let i = 0; i < 4; i++) {
      await store.appendMessage(sized('user', 100, 2_000 + i * 10, `n${i}`));
    }

    await compactNow({ sessionId: 'ses_1', store, chain: chain(provider), cfg: settings, bus: new EventBus() });

    const second = await store.getMessages('ses_1');
    const summaries = second.filter((m) => m.agent === 'compaction');
    expect(summaries.length).toBe(2);
    // The newest summary is the one the live window starts from.
    expect(summaryText(summaries[summaries.length - 1]!)).toContain('SECOND');
    // The previous summary was fed to the summarizer as part of the head.
    const promptPart = provider.requests[1]!.messages[0]!.parts[0]!;
    const promptText = promptPart.type === 'text' ? promptPart.text : '';
    expect(promptText).toContain('FIRST');
  });
});
