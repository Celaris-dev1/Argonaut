import { describe, expect, test } from 'bun:test';
import { generateSummary, generateTitle } from '../src/core/title';
import type { Message, ModelInfo, SessionMeta } from '../src/core/types';
import type { PromptRequest, Provider, ResolvedModel, StreamDelta } from '../src/providers/interface';
import type { SessionStore } from '../src/storage/sessions';

/* ------------------------------------------------------------------ */
/* fakes                                                               */
/* ------------------------------------------------------------------ */

type Script = Array<{ text?: string; error?: string; hang?: boolean; deaf?: boolean; finishError?: boolean }>;

class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly requests: PromptRequest[] = [];
  private calls = 0;

  constructor(private readonly script: Script) {}

  async listModels(): Promise<ModelInfo[]> {
    return [model('fake/small')];
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.requests.push(req);
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls += 1;

    if (step?.hang) {
      await new Promise<void>((resolve) => {
        req.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('aborted');
    }
    if (step?.deaf) {
      // Ignores the abort signal entirely: only the caller's own deadline can
      // rescue this call.
      await new Promise<void>(() => {});
    }
    if (step?.error) {
      yield { type: 'error', error: step.error };
      return;
    }
    if (step?.text) {
      // emit in two chunks to exercise delta concatenation
      const mid = Math.floor(step.text.length / 2);
      yield { type: 'text', text: step.text.slice(0, mid) };
      yield { type: 'text', text: step.text.slice(mid) };
    }
    yield { type: 'done', finishReason: step?.finishError ? 'error' : 'stop' };
  }
}

function model(id: string): ModelInfo {
  return {
    id,
    provider: 'fake',
    context: 8_000,
    maxOutput: 1_000,
    inputCost: 0,
    outputCost: 0,
    capabilities: { tools: false, vision: false, reasoning: false, attachments: false },
  };
}

function chain(provider: Provider, id = 'fake/small'): ResolvedModel[] {
  return [{ provider, model: model(id), spec: id }];
}

function msg(sessionId: string, role: Message['role'], text: string): Message {
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    sessionId,
    role,
    parts: [{ type: 'text', text }],
    createdAt: 1,
  };
}

class FakeStore {
  readonly renames: Array<{ id: string; title: string }> = [];
  constructor(private readonly messages: Message[]) {}

  async getMessages(_sessionId: string): Promise<Message[]> {
    return this.messages;
  }

  async rename(id: string, title: string): Promise<void> {
    this.renames.push({ id, title });
  }
}

function store(messages: Message[]): SessionStore & FakeStore {
  return new FakeStore(messages) as unknown as SessionStore & FakeStore;
}

const SESSION = 'ses_test';

function conversation(): Message[] {
  return [
    msg(SESSION, 'user', 'The add() helper in src/math.ts returns a*b. Fix it and run the tests.'),
    msg(SESSION, 'assistant', 'I will read the file first.'),
    msg(SESSION, 'user', 'Thanks, also keep the diff minimal.'),
  ];
}

/* ------------------------------------------------------------------ */
/* generateTitle                                                       */
/* ------------------------------------------------------------------ */

describe('generateTitle', () => {
  test('persists a cleaned title from the model reply', async () => {
    const provider = new FakeProvider([{ text: '**Title:** "Fix add() multiplication bug."' }]);
    const s = store(conversation());

    const title = await generateTitle(SESSION, chain(provider), s);

    expect(title).toBe('Fix add() multiplication bug');
    expect(s.renames).toEqual([{ id: SESSION, title: 'Fix add() multiplication bug' }]);
  });

  test('sends the transcript to the small model with no tools', async () => {
    const provider = new FakeProvider([{ text: 'Fix add bug' }]);
    await generateTitle(SESSION, chain(provider), store(conversation()));

    expect(provider.requests).toHaveLength(1);
    const req = provider.requests[0]!;
    expect(req.model).toBe('fake/small');
    expect(req.tools).toEqual([]);
    expect(req.maxTokens).toBeGreaterThan(0);
    expect(req.signal).toBeInstanceOf(AbortSignal);
    const prompt = req.messages[0]!.parts[0]!;
    expect(prompt.type).toBe('text');
    expect((prompt as { text: string }).text).toContain('returns a*b');
  });

  test('truncates very long titles', async () => {
    const long = 'Refactor the entire authentication subsystem to use rotating tokens and sessions';
    const s = store(conversation());
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ text: long }])), s);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.startsWith('Refactor the entire authentication')).toBe(true);
  });

  test('falls back to the first user message when the provider errors', async () => {
    const s = store(conversation());
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ error: 'boom' }])), s);
    expect(title.startsWith('The add() helper in src/math.ts returns a*b.')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(s.renames).toHaveLength(1);
  });

  test('falls back when the model returns only whitespace', async () => {
    const s = store(conversation());
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ text: '   \n  ' }])), s);
    expect(title.startsWith('The add() helper')).toBe(true);
  });

  test('falls back when the chain is empty', async () => {
    const s = store(conversation());
    const title = await generateTitle(SESSION, [], s);
    expect(title.startsWith('The add() helper')).toBe(true);
  });

  test('uses the next model when the first one fails', async () => {
    const bad = new FakeProvider([{ error: 'rate limited' }]);
    const good = new FakeProvider([{ text: 'Fix add helper' }]);
    const s = store(conversation());

    const title = await generateTitle(SESSION, [...chain(bad, 'fake/a'), ...chain(good, 'fake/b')], s);

    expect(title).toBe('Fix add helper');
    expect(bad.requests).toHaveLength(1);
    expect(good.requests).toHaveLength(1);
  });

  test('aborts a hanging provider and falls back', async () => {
    const s = store(conversation());
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ hang: true }])), s, { timeoutMs: 25 });
    expect(title.startsWith('The add() helper')).toBe(true);
  });

  test('enforces the deadline even when the provider ignores the abort signal', async () => {
    const s = store(conversation());
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ deaf: true }])), s, { timeoutMs: 25 });
    expect(title.startsWith('The add() helper')).toBe(true);
    expect(s.renames).toHaveLength(1);
  });

  test('treats a done delta with finishReason error as a failure', async () => {
    const bad = new FakeProvider([{ text: 'garbage', finishError: true }]);
    const good = new FakeProvider([{ text: 'Fix add helper' }]);
    const title = await generateTitle(SESSION, [...chain(bad, 'fake/a'), ...chain(good, 'fake/b')], store(conversation()));
    expect(title).toBe('Fix add helper');
  });

  test('builds the prompt message with a msg_ id from lib/id', async () => {
    const provider = new FakeProvider([{ text: 'Fix add' }]);
    await generateTitle(SESSION, chain(provider), store(conversation()));
    expect(provider.requests[0]!.messages[0]!.id.startsWith('msg_')).toBe(true);
  });

  test('handles an empty session', async () => {
    const s = store([]);
    const title = await generateTitle(SESSION, chain(new FakeProvider([{ text: 'x' }])), s);
    expect(title).toBe('Untitled session');
    expect(s.renames).toEqual([{ id: SESSION, title: 'Untitled session' }]);
  });

  test('skips system messages in the transcript', async () => {
    const provider = new FakeProvider([{ text: 'Fix add' }]);
    const messages = [msg(SESSION, 'system', 'SYSTEM RULES'), ...conversation()];
    await generateTitle(SESSION, chain(provider), store(messages));
    const text = (provider.requests[0]!.messages[0]!.parts[0] as { text: string }).text;
    expect(text).not.toContain('SYSTEM RULES');
  });
});

/* ------------------------------------------------------------------ */
/* generateSummary                                                     */
/* ------------------------------------------------------------------ */

describe('generateSummary', () => {
  test('returns the model summary', async () => {
    const provider = new FakeProvider([{ text: '  Fixed add() in src/math.ts. Tests pass.  ' }]);
    const summary = await generateSummary(SESSION, chain(provider), store(conversation()));
    expect(summary).toBe('Fixed add() in src/math.ts. Tests pass.');
  });

  test('returns an empty string for an empty session', async () => {
    const provider = new FakeProvider([{ text: 'unused' }]);
    const summary = await generateSummary(SESSION, chain(provider), store([]));
    expect(summary).toBe('');
    expect(provider.requests).toHaveLength(0);
  });

  test('falls back to a transcript excerpt on provider failure', async () => {
    const summary = await generateSummary(SESSION, chain(new FakeProvider([{ error: 'nope' }])), store(conversation()));
    expect(summary).toContain('returns a*b');
    expect(summary.length).toBeLessThanOrEqual(800);
  });

  test('does not rename the session', async () => {
    const s = store(conversation());
    await generateSummary(SESSION, chain(new FakeProvider([{ text: 'summary' }])), s);
    expect(s.renames).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* types smoke                                                         */
/* ------------------------------------------------------------------ */

test('SessionMeta shape used by callers is unchanged', () => {
  const meta: SessionMeta = {
    id: SESSION,
    projectDir: '/tmp/p',
    title: 't',
    agent: 'build',
    model: 'fake/small',
    createdAt: 1,
    updatedAt: 1,
    archived: false,
  };
  expect(meta.title).toBe('t');
});
