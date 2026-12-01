import { describe, expect, test } from 'bun:test';
import { PasteParser, imagePasteSupported, imagePasteEvent, parseImageDataUrl } from '../src/tui/term/paste';

const enc = (s: string) => new TextEncoder().encode(s);

describe('PasteParser', () => {
  test('simple bracketed paste', () => {
    const p = new PasteParser();
    expect(p.push(enc('\x1b[200~hello world\x1b[201~'))).toEqual([{ text: 'hello world' }]);
  });

  test('incremental chunks', () => {
    const p = new PasteParser();
    expect(p.push(enc('\x1b[200~he'))).toEqual([]);
    expect(p.push(enc('llo'))).toEqual([]);
    expect(p.push(enc('\x1b[201~'))).toEqual([{ text: 'hello' }]);
  });

  test('text before paste marker is emitted', () => {
    const p = new PasteParser();
    expect(p.push(enc('abc\x1b[200~xyz\x1b[201~'))).toEqual([{ text: 'abc' }, { text: 'xyz' }]);
  });

  test('multiple pastes in one chunk', () => {
    const p = new PasteParser();
    const evs = p.push(enc('\x1b[200~a\x1b[201~\x1b[200~b\x1b[201~'));
    expect(evs).toEqual([{ text: 'a' }, { text: 'b' }]);
  });

  test('multiline paste preserved', () => {
    const p = new PasteParser();
    expect(p.push(enc('\x1b[200~line1\nline2\r\nline3\x1b[201~'))).toEqual([
      { text: 'line1\nline2\r\nline3' },
    ]);
  });

  test('escapes inside paste are unescaped', () => {
    const p = new PasteParser();
    // ESC [ 2 0 1 ~ inside paste would be escaped as ESC-ESC etc; C0 escaped as ESC+@-range
    expect(p.push(enc('\x1b[200~a\x1bM b\x1b[201~'))).toEqual([{ text: 'a\x1bM b' }]);
  });

  test('unterminated paste flushed as text', () => {
    const p = new PasteParser();
    expect(p.push(enc('\x1b[200~partial'))).toEqual([]);
    expect(p.flush()).toEqual([{ text: 'partial' }]);
  });

  test('trailing plain text flushed', () => {
    const p = new PasteParser();
    expect(p.push(enc('plain'))).toEqual([]);
    expect(p.flush()).toEqual([{ text: 'plain' }]);
  });

  test('partial marker at end is buffered, not emitted', () => {
    const p = new PasteParser();
    expect(p.push(enc('abc\x1b[20'))).toEqual([]);
    expect(p.flush()).toEqual([{ text: 'abc' }]);
    // marker completes in next push
    expect(p.push(enc('0~x\x1b[201~'))).toEqual([{ text: 'x' }]);
  });

  test('empty paste emits nothing', () => {
    const p = new PasteParser();
    expect(p.push(enc('\x1b[200~\x1b[201~'))).toEqual([]);
  });

  test('utf-8 multibyte split across chunks', () => {
    const p = new PasteParser();
    const bytes = enc('\x1b[200~héllo\x1b[201~');
    expect(p.push(bytes.slice(0, 11))).toEqual([]);
    expect(p.push(bytes.slice(11))).toEqual([{ text: 'héllo' }]);
  });
});

describe('image paste hooks', () => {
  test('caps gate', () => {
    expect(imagePasteSupported({ images: 'kitty', osc52: true })).toBe(true);
    expect(imagePasteSupported({ images: 'none', osc52: true })).toBe(false);
    expect(imagePasteSupported({ images: 'iterm', osc52: false })).toBe(false);
  });

  test('imagePasteEvent builds event', () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(imagePasteEvent('image/png', data)).toEqual({ image: { mime: 'image/png', data } });
  });

  test('parseImageDataUrl', () => {
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const ev = parseImageDataUrl(`data:image/png;base64,${png1x1}`);
    expect(ev?.image?.mime).toBe('image/png');
    expect(ev?.image?.data[0]).toBe(0x89);
    expect(parseImageDataUrl('hello')).toBeNull();
  });
});
