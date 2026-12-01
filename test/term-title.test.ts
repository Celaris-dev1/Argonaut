import { describe, expect, test } from 'bun:test';
import { setTitleWriter, setTitle, bell, notify } from '../src/tui/term/title';

function capture(): { out: string[]; writer: (s: string) => void } {
  const out: string[] = [];
  return { out, writer: (s: string) => out.push(s) };
}

describe('term-title', () => {
  test('setTitle emits OSC 0 with BEL terminator', () => {
    const { out, writer } = capture();
    setTitleWriter(writer);
    setTitle('argonaut — session');
    setTitleWriter(null);
    expect(out).toEqual(['\u001b]0;argonaut — session\u0007']);
  });

  test('setTitle sanitizes BEL/ESC in payload', () => {
    const { out, writer } = capture();
    setTitleWriter(writer);
    setTitle('bad\u0007title\u001b]0;evil');
    setTitleWriter(null);
    expect(out).toEqual(['\u001b]0;badtitle]0;evil\u0007']);
  });

  test('bell emits BEL', () => {
    const { out, writer } = capture();
    setTitleWriter(writer);
    bell();
    setTitleWriter(null);
    expect(out).toEqual(['\u0007']);
  });

  test('notify emits OSC 777 and OSC 9 with ST terminator', async () => {
    const { out, writer } = capture();
    setTitleWriter(writer);
    await notify('Turn done', '3 files changed');
    setTitleWriter(null);
    expect(out).toEqual([
      '\u001b]777;notify;Turn done;3 files changed\u001b\\',
      '\u001b]9;Turn done: 3 files changed\u001b\\',
    ]);
  });

  test('notify fallbackBell rings the bell after the OSC sequences', async () => {
    const { out, writer } = capture();
    setTitleWriter(writer);
    await notify('hi', 'yo', { fallbackBell: true });
    setTitleWriter(null);
    expect(out[out.length - 1]).toBe('\u0007');
    expect(out.length).toBe(3);
  });

  test('writer errors are swallowed', () => {
    setTitleWriter(() => {
      throw new Error('tty gone');
    });
    expect(() => setTitle('x')).not.toThrow();
    expect(() => bell()).not.toThrow();
    setTitleWriter(null);
  });
});
