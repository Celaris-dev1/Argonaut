import { describe, expect, test } from 'bun:test';
import { Editor } from '../src/tui/input/editor.ts';
import {
  EmacsBindings,
  previousWordStart,
  type EmacsKeyEvent,
} from '../src/tui/input/emacs.ts';

/** Build a term-key-events style key event. */
function key(k: string, mods: string[] = [], char?: string): EmacsKeyEvent {
  return { key: k, mods: mods as EmacsKeyEvent['mods'], char };
}

/** Ctrl+<letter> in the term-key-events shape. */
function ctrl(letter: string): EmacsKeyEvent {
  return key('char', ['ctrl'], letter);
}

/** Ctrl+<letter> in the legacy boolean shape. */
function ctrlLegacy(letter: string): EmacsKeyEvent {
  return { key: 'char', char: letter, ctrl: true };
}

function type(ed: Editor, s: string): void {
  for (const c of s) ed.onKey({ key: 'char', char: c });
}

function setup(value: string, row = 0, col = 0): { ed: Editor; b: EmacsBindings } {
  const ed = new Editor();
  ed.setValue(value);
  ed.setCursor(row, col);
  return { ed, b: new EmacsBindings() };
}

describe('EmacsBindings Ctrl+A / Ctrl+E', () => {
  test('Ctrl+A moves to the beginning of the current line', () => {
    const { ed, b } = setup('hello world', 0, 7);
    expect(b.handle(ctrl('a'), ed)).toBe(true);
    expect(ed.cursor()).toEqual({ row: 0, col: 0 });
  });

  test('Ctrl+E moves to the end of the current line', () => {
    const { ed, b } = setup('hello\nworld', 1, 2);
    expect(b.handle(ctrl('e'), ed)).toBe(true);
    expect(ed.cursor()).toEqual({ row: 1, col: 5 });
  });

  test('Ctrl+A/E do not cross line boundaries', () => {
    const { ed, b } = setup('abc\ndef', 1, 1);
    b.handle(ctrl('a'), ed);
    expect(ed.cursor()).toEqual({ row: 1, col: 0 });
    b.handle(ctrl('e'), ed);
    expect(ed.cursor()).toEqual({ row: 1, col: 3 });
  });

  test('legacy boolean ctrl flag is honoured', () => {
    const { ed, b } = setup('abc', 0, 3);
    expect(b.handle(ctrlLegacy('a'), ed)).toBe(true);
    expect(ed.cursor()).toEqual({ row: 0, col: 0 });
  });
});

describe('EmacsBindings Ctrl+K', () => {
  test('kills from cursor to end of line', () => {
    const { ed, b } = setup('hello world', 0, 5);
    b.handle(ctrl('k'), ed);
    expect(ed.value()).toBe('hello');
    expect(ed.killRing()[0]).toBe(' world');
  });

  test('at end of line kills the newline and joins the next line', () => {
    const { ed, b } = setup('one\ntwo', 0, 3);
    b.handle(ctrl('k'), ed);
    expect(ed.value()).toBe('onetwo');
    expect(ed.killRing()[0]).toBe('\n');
  });

  test('on an empty line joins with the following line', () => {
    const { ed, b } = setup('a\n\nb', 1, 0);
    b.handle(ctrl('k'), ed);
    expect(ed.value()).toBe('a\nb');
  });

  test('kills the active selection when one exists', () => {
    const { ed, b } = setup('abcdef', 0, 2);
    ed.setCursor(0, 4);
    // select from 2..4 by anchoring at 2 then moving to 4
    ed.setCursor(0, 2);
    ed.onKey({ key: 'right', shift: true });
    ed.onKey({ key: 'right', shift: true });
    expect(ed.hasSelection()).toBe(true);
    b.handle(ctrl('k'), ed);
    expect(ed.value()).toBe('abef');
    expect(ed.killRing()[0]).toBe('cd');
  });
});

describe('EmacsBindings Ctrl+U', () => {
  test('kills from cursor to beginning of line', () => {
    const { ed, b } = setup('hello world', 0, 6);
    b.handle(ctrl('u'), ed);
    expect(ed.value()).toBe('world');
    expect(ed.cursor()).toEqual({ row: 0, col: 0 });
    expect(ed.killRing()[0]).toBe('hello ');
  });

  test('at column 0 joins with the previous line', () => {
    const { ed, b } = setup('one\ntwo', 1, 0);
    b.handle(ctrl('u'), ed);
    expect(ed.value()).toBe('onetwo');
    expect(ed.cursor()).toEqual({ row: 0, col: 3 });
    expect(ed.killRing()[0]).toBe('\n');
  });

  test('at the very start of the buffer is a no-op', () => {
    const { ed, b } = setup('abc', 0, 0);
    expect(b.handle(ctrl('u'), ed)).toBe(true);
    expect(ed.value()).toBe('abc');
    expect(ed.killRing()).toEqual([]);
  });
});

describe('EmacsBindings Ctrl+W', () => {
  test('kills the previous word', () => {
    const { ed, b } = setup('foo bar baz', 0, 11);
    b.handle(ctrl('w'), ed);
    expect(ed.value()).toBe('foo bar ');
    expect(ed.killRing()[0]).toBe('baz');
  });

  test('kills trailing whitespace plus the word', () => {
    const { ed, b } = setup('foo bar   ', 0, 10);
    b.handle(ctrl('w'), ed);
    expect(ed.value()).toBe('foo ');
    expect(ed.killRing()[0]).toBe('bar   ');
  });

  test('crosses a line boundary to reach the previous word', () => {
    const { ed, b } = setup('alpha\nbeta', 1, 0);
    b.handle(ctrl('w'), ed);
    // backward-kill-word at BOL consumes the newline and the previous word
    expect(ed.value()).toBe('beta');
    expect(ed.killRing()[0]).toBe('alpha\n');
  });

  test('at the start of the buffer is a no-op', () => {
    const { ed, b } = setup('abc', 0, 0);
    b.handle(ctrl('w'), ed);
    expect(ed.value()).toBe('abc');
    expect(ed.killRing()).toEqual([]);
  });

  test('kills the active selection instead of a word', () => {
    const { ed, b } = setup('one two three', 0, 4);
    ed.setCursor(0, 7);
    ed.onKey({ key: 'left', shift: true });
    ed.onKey({ key: 'left', shift: true });
    ed.onKey({ key: 'left', shift: true });
    expect(ed.selectedText()).toBe('two');
    b.handle(ctrl('w'), ed);
    expect(ed.value()).toBe('one  three');
    expect(ed.killRing()[0]).toBe('two');
  });
});

describe('EmacsBindings Ctrl+Y', () => {
  test('yanks the most recent kill at the cursor', () => {
    const { ed, b } = setup('hello world', 0, 5);
    b.handle(ctrl('k'), ed); // kill ' world'
    expect(ed.value()).toBe('hello');
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('hello world');
    expect(ed.cursor()).toEqual({ row: 0, col: 11 });
  });

  test('repeated Ctrl+Y rotates through the kill ring', () => {
    const { ed, b } = setup('', 0, 0);
    ed.pushKill('first');
    ed.pushKill('second');
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('second');
    // yank-pop replaces the just-yanked text with the next ring entry
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('first');
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('second');
  });

  test('yank with an empty kill ring is a no-op but consumed', () => {
    const { ed, b } = setup('abc', 0, 3);
    expect(b.handle(ctrl('y'), ed)).toBe(true);
    expect(ed.value()).toBe('abc');
  });

  test('a non-yank command resets rotation', () => {
    const { ed, b } = setup('', 0, 0);
    ed.pushKill('A');
    ed.pushKill('B');
    b.handle(ctrl('y'), ed); // yank B
    b.handle(ctrl('a'), ed); // move: resets rotation
    b.handle(ctrl('y'), ed); // fresh yank -> next ring entry (A), inserted at BOL
    expect(ed.value()).toBe('AB');
  });
});

describe('EmacsBindings dispatch', () => {
  test('non-ctrl keys bubble', () => {
    const { ed, b } = setup('abc', 0, 1);
    expect(b.handle({ key: 'char', char: 'x' }, ed)).toBe(false);
    expect(b.handle({ key: 'left' }, ed)).toBe(false);
    expect(ed.value()).toBe('abc');
  });

  test('ctrl+alt chords bubble (Alt is reserved for word motions)', () => {
    const { ed, b } = setup('abc', 0, 1);
    expect(b.handle({ key: 'char', char: 'a', mods: ['ctrl', 'alt'] }, ed)).toBe(false);
    expect(ed.cursor()).toEqual({ row: 0, col: 1 });
  });

  test('unbound ctrl chords bubble', () => {
    const { ed, b } = setup('abc', 0, 1);
    expect(b.handle(ctrl('z'), ed)).toBe(false);
  });

  test('key events carrying a single-char key (no char field) work', () => {
    const { ed, b } = setup('abc', 0, 3);
    expect(b.handle({ key: 'a', mods: ['ctrl'] }, ed)).toBe(true);
    expect(ed.cursor()).toEqual({ row: 0, col: 0 });
  });
});

describe('previousWordStart', () => {
  test('finds the start of the word before the cursor', () => {
    const ed = new Editor();
    ed.setValue('alpha beta gamma');
    expect(previousWordStart(ed, { row: 0, col: 16 })).toEqual({ row: 0, col: 11 });
  });

  test('skips punctuation and whitespace', () => {
    const ed = new Editor();
    ed.setValue('foo, bar!');
    expect(previousWordStart(ed, { row: 0, col: 9 })).toEqual({ row: 0, col: 5 });
  });

  test('returns origin at the start of the buffer', () => {
    const ed = new Editor();
    ed.setValue('abc');
    expect(previousWordStart(ed, { row: 0, col: 0 })).toEqual({ row: 0, col: 0 });
  });
});

describe('EmacsBindings integration with typing', () => {
  test('kill then yank round-trips typed text', () => {
    const ed = new Editor();
    const b = new EmacsBindings();
    type(ed, 'const value = 42;');
    b.handle(ctrl('a'), ed);
    b.handle(ctrl('k'), ed);
    expect(ed.value()).toBe('');
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('const value = 42;');
  });

  test('Ctrl+U then Ctrl+Y restores the killed prefix', () => {
    const ed = new Editor();
    const b = new EmacsBindings();
    type(ed, 'prefix suffix');
    b.handle(ctrl('a'), ed);
    for (let i = 0; i < 7; i++) ed.onKey({ key: 'right' });
    b.handle(ctrl('u'), ed);
    expect(ed.value()).toBe('suffix');
    b.handle(ctrl('y'), ed);
    expect(ed.value()).toBe('prefix suffix');
  });
});
