import { describe, expect, test } from 'bun:test';
import { PassThrough, Readable } from 'node:stream';
import { readStreamJsonInput } from '../src/cli/stream-input';

async function drain(
  readable: NodeJS.ReadableStream,
): Promise<Array<{ type: string; text?: string; requestId?: string; reply?: string }>> {
  const out: Array<{ type: string; text?: string; requestId?: string; reply?: string }> = [];
  for await (const ev of readStreamJsonInput(readable)) {
    out.push(ev as { type: string; text?: string; requestId?: string; reply?: string });
  }
  return out;
}

describe('readStreamJsonInput', () => {
  test('parses user, interrupt and permission_reply lines', async () => {
    const stream = new PassThrough();
    stream.write('{"type":"user","text":"hello"}\n');
    stream.write('{"type":"interrupt"}\n');
    stream.write('{"type":"permission_reply","requestId":"req_1","reply":"once"}\n');
    stream.end();

    const events = await drain(stream);
    expect(events).toEqual([
      { type: 'user', text: 'hello' },
      { type: 'interrupt' },
      { type: 'permission_reply', requestId: 'req_1', reply: 'once' },
    ]);
  });

  test('accepts message.content blocks and snake_case request_id', async () => {
    const stream = Readable.from([
      '{"type":"user","message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}\n',
      '{"type":"permission_reply","request_id":"req_2","reply":"always"}\n',
    ]);
    const events = await drain(stream);
    expect(events).toEqual([
      { type: 'user', text: 'a\nb' },
      { type: 'permission_reply', requestId: 'req_2', reply: 'always' },
    ]);
  });

  test('skips blank, malformed and unknown lines', async () => {
    const stream = Readable.from([
      '\n',
      'not json\n',
      '{"type":"unknown"}\n',
      '{"type":"user","text":"kept"}\n',
      '{"type":"permission_reply","requestId":"","reply":"once"}\n',
      '{"type":"permission_reply","requestId":"r","reply":"maybe"}\n',
    ]);
    const events = await drain(stream);
    expect(events).toEqual([{ type: 'user', text: 'kept' }]);
  });

  test('yields final line without trailing newline', async () => {
    const stream = new PassThrough();
    stream.write('{"type":"user","text":"first"}\n');
    stream.write('{"type":"user","text":"last"}');
    stream.end();
    const events = await drain(stream);
    expect(events).toEqual([
      { type: 'user', text: 'first' },
      { type: 'user', text: 'last' },
    ]);
  });

  test('handles CRLF line endings', async () => {
    const stream = Readable.from(['{"type":"user","text":"win"}\r\n']);
    const events = await drain(stream);
    expect(events).toEqual([{ type: 'user', text: 'win' }]);
  });

  test('splits events arriving across chunk boundaries', async () => {
    const stream = new PassThrough();
    stream.write('{"type":"us');
    await new Promise((r) => setTimeout(r, 5));
    stream.write('er","text":"split');
    await new Promise((r) => setTimeout(r, 5));
    stream.write('ted"}\n{"type":"interrupt"}\n');
    stream.end();
    const events = await drain(stream);
    expect(events).toEqual([
      { type: 'user', text: 'splitted' },
      { type: 'interrupt' },
    ]);
  });

  test('works with event-emitter style streams (no async iterator)', async () => {
    const stream = new PassThrough();
    // Hide the async iterator to exercise the data/end fallback path.
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });
    stream.write('{"type":"user","text":"emitter"}\n');
    stream.end();
    const events = await drain(stream);
    expect(events).toEqual([{ type: 'user', text: 'emitter' }]);
  });

  test('completes when an emitter-style stream already ended before iteration', async () => {
    const stream = new Readable({ read() {} });
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });
    stream.push('{"type":"user","text":"early"}\n');
    stream.push(null);
    stream.resume();
    await new Promise((r) => setTimeout(r, 20));
    expect(stream.readableEnded).toBe(true);

    const events = await drain(stream);
    expect(events).toEqual([]);
  });

  test('completes when an emitter-style stream is destroyed without end', async () => {
    const stream = new PassThrough();
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });
    stream.write('{"type":"user","text":"x"}\n');
    await new Promise((r) => setTimeout(r, 5));
    stream.destroy();

    const events = await drain(stream);
    expect(events).toEqual([{ type: 'user', text: 'x' }]);
  });

  test('surfaces an error that fired before iteration started', async () => {
    const stream = new PassThrough();
    Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined });
    stream.on('error', () => {});
    stream.destroy(new Error('early-boom'));
    await new Promise((r) => setTimeout(r, 20));

    await expect(drain(stream)).rejects.toThrow('early-boom');
  });

  test('rejects when the source stream errors', async () => {
    const stream = new PassThrough();
    stream.write('{"type":"user","text":"ok"}\n');
    setTimeout(() => stream.destroy(new Error('boom')), 5);
    const events: unknown[] = [];
    await expect(async () => {
      for await (const ev of readStreamJsonInput(stream)) events.push(ev);
    }).toThrow('boom');
    expect(events).toEqual([{ type: 'user', text: 'ok' }]);
  });
});
