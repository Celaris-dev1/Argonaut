import { expect, test } from 'bun:test';
import { factory } from '../src/providers/openai.ts';
import { readDelta, thoughtsFor } from '../src/providers/thoughts.ts';
import { HttpStatusError } from '../src/lib/http.ts';
import { Codes } from '../src/core/errors.ts';
import type { Message, ReasoningPart } from '../src/core/types.ts';
import type { PromptRequest, StreamDelta } from '../src/providers/interface.ts';

const thought = (model: string, field: ReasoningPart['field']): Message => ({
  id: 'm1',
  sessionId: 's',
  role: 'assistant',
  createdAt: 0,
  model,
  parts: [
    { type: 'reasoning', text: 'look first', field },
    { type: 'text', text: 'Looking.' },
    { type: 'tool_call', id: 'c1', name: 'read', input: { path: 'a' } },
  ],
});

test('thinking is read from every form it comes in', () => {
  expect(readDelta({ content: 'hi' })).toEqual({ text: 'hi' });
  expect(readDelta({ content: null })).toEqual({ text: '' });
  expect(readDelta({ reasoning: 'hm' })).toEqual({ thoughts: { text: 'hm', field: 'reasoning' }, text: '' });
  expect(readDelta({ reasoning_content: 'hm', content: 'hi' })).toEqual({ thoughts: { text: 'hm', field: 'reasoning_content' }, text: 'hi' });
  expect(readDelta({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hm' }] }, { type: 'text', text: 'hi' }] })).toEqual({
    thoughts: { text: 'hm', field: 'thinking' },
    text: 'hi',
  });
});

test('thinking goes back the way it came, and only to the model it came from', () => {
  expect(thoughtsFor(thought('a/b', 'reasoning_content'), 'a/b', 'x')).toEqual({ reasoning_content: 'look first' });
  expect(thoughtsFor(thought('a/b#high', 'reasoning'), 'a/b', 'x')).toEqual({ reasoning: 'look first' });
  expect(thoughtsFor(thought('a/b', 'thinking'), 'a/b', 'x')).toEqual({
    content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'look first' }] }, { type: 'text', text: 'x' }],
  });
  expect(thoughtsFor(thought('a/other', 'reasoning'), 'a/b', 'x')).toEqual({});
  expect(thoughtsFor(thought('a/b', undefined), 'a/b', 'x')).toEqual({});
});

/** A provider that answers every request, except that `fail` may refuse one. */
function server(fail: (body: string) => unknown) {
  const sent: any[] = [];
  const http = {
    async *postStream(_url: string, init: { body?: unknown }): AsyncIterable<Uint8Array> {
      sent.push(init.body);
      const err = fail(JSON.stringify(init.body));
      if (err) throw err;
      yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    },
  };
  return { sent, http };
}

async function ask(http: unknown, id: string, messages: Message[]): Promise<StreamDelta[]> {
  const keychain = { get: async () => 'k', set: async () => {}, delete: async () => {} };
  const provider = factory.create({ type: 'openai', id, baseURL: 'http://localhost/v1' } as never, { http, keychain, env: {} } as never);
  const req: PromptRequest = { model: 'm', messages, system: [], tools: [], signal: new AbortController().signal };
  const out: StreamDelta[] = [];
  for await (const delta of provider.stream(req)) out.push(delta);
  return out;
}

test('a provider that refuses thinking is asked again without it, and not sent any after that', async () => {
  const refusal = (body: string) =>
    body.includes('look first') && new HttpStatusError(Codes.ProviderHttp, 'HTTP 400', 400, "property 'reasoning_content' is unsupported");
  const { sent, http } = server(refusal);
  const id = await providerId();
  const messages = [thought(`${id}/m`, 'reasoning_content')];
  for (let i = 0; i < 2; i++) expect((await ask(http, id, messages)).some((d) => d.text === 'ok')).toBe(true);
  expect(sent.map((b) => b.messages[0].reasoning_content)).toEqual(['look first', undefined, undefined]);
});

test('other failures are not blamed on the thinking', async () => {
  const { sent, http } = server(() => new HttpStatusError(Codes.ProviderHttp, 'HTTP 400', 400, 'the prompt is too long'));
  const id = await providerId();
  const out = await ask(http, id, [thought(`${id}/m`, 'reasoning_content')]);
  expect(out.at(-1)?.type).toBe('error');
  expect(sent).toHaveLength(1);
});

/** The id the factory gives a provider, so that the messages above can name their model. */
async function providerId(): Promise<string> {
  return factory.create({ type: 'openai' } as never, { env: {} } as never).id;
}
