import { describe, expect, test } from 'bun:test';
import { parseMouse } from '../src/tui/term/mouse';

describe('parseMouse — SGR sequences', () => {
  test('left button press', () => {
    expect(parseMouse('\x1b[<0;5;3M')).toEqual({
      kind: 'down', x: 4, y: 2, button: 0,
    });
  });

  test('left button release (button bits 3)', () => {
    expect(parseMouse('\x1b[<0;5;3m')).toEqual({
      kind: 'up', x: 4, y: 2, button: 3,
    });
  });

  test('middle and right buttons', () => {
    expect(parseMouse('\x1b[<1;10;20M')).toEqual({ kind: 'down', x: 9, y: 19, button: 1 });
    expect(parseMouse('\x1b[<2;10;20M')).toEqual({ kind: 'down', x: 9, y: 19, button: 2 });
  });

  test('scroll up / scroll down', () => {
    expect(parseMouse('\x1b[<64;1;1M')).toEqual({ kind: 'scroll-up', x: 0, y: 0, button: 0 });
    expect(parseMouse('\x1b[<65;1;1M')).toEqual({ kind: 'scroll-down', x: 0, y: 0, button: 1 });
  });

  test('drag with left button held (motion + button bits)', () => {
    expect(parseMouse('\x1b[<32;7;9M')).toEqual({ kind: 'drag', x: 6, y: 8, button: 0 });
    expect(parseMouse('\x1b[<33;7;9M')).toEqual({ kind: 'drag', x: 6, y: 8, button: 1 });
    expect(parseMouse('\x1b[<34;7;9M')).toEqual({ kind: 'drag', x: 6, y: 8, button: 2 });
  });

  test('plain hover motion (no button) is ignored', () => {
    expect(parseMouse('\x1b[<35;7;9M')).toBeNull();
  });

  test('release with non-3 button bits is ignored', () => {
    expect(parseMouse('\x1b[<1;5;5m')).toBeNull();
  });

  test('unknown wheel code (66) is ignored', () => {
    expect(parseMouse('\x1b[<66;1;1M')).toBeNull();
  });

  test('modifier bits do not break button decoding', () => {
    // shift(4)+left press = cb 4
    expect(parseMouse('\x1b[<4;3;3M')).toEqual({ kind: 'down', x: 2, y: 2, button: 0 });
    // alt(8)+scroll down = cb 73
    expect(parseMouse('\x1b[<73;3;3M')).toEqual({ kind: 'scroll-down', x: 2, y: 2, button: 1 });
  });
});

describe('parseMouse — legacy X10 fallback ignored', () => {
  test('X10 press sequence returns null', () => {
    // ESC [ M then three raw bytes (space-encoded coords)
    expect(parseMouse('\x1b[M !!')).toBeNull();
    expect(parseMouse('\x1b[M0!!')).toBeNull();
  });

  test('plain CSI without < returns null', () => {
    expect(parseMouse('\x1b[A')).toBeNull();
    expect(parseMouse('\x1b[1;5R')).toBeNull();
  });

  test('malformed SGR returns null', () => {
    expect(parseMouse('\x1b[<0;5M')).toBeNull();
    expect(parseMouse('\x1b[<0;5;3XM')).toBeNull();
    expect(parseMouse('\x1b[<a;5;3M')).toBeNull();
    expect(parseMouse('\x1b[<0;0;3M')).toBeNull(); // 0-based coords invalid
    expect(parseMouse('')).toBeNull();
    expect(parseMouse('hello')).toBeNull();
  });
});
