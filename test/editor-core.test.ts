import { describe, expect, test } from 'bun:test';
import { Editor, type EditorKey } from '../src/tui/input/editor';

const k = (key: string, opts: Partial<EditorKey> = {}): EditorKey => ({
  key,
  ...opts,
});
const ch = (c: string, opts: Partial<EditorKey> = {}): EditorKey =>
  k('char', { char: c, ...opts });

function typed(ed: Editor, s: string): void {
  for (const c of s) ed.onKey(ch(c));
}

describe('Editor basics', () => {
  test('typing inserts at cursor and value() joins lines', () => {
    const ed = new Editor();
    typed(ed, 'hello');
    expect(ed.value()).toBe('hello');
    expect(ed.cursor()).toEqual({ row: 0, col: 5 });
  });

  test('setValue normalizes empty string to one empty line', () => {
    const ed = new Editor();
    ed.setValue('');
    expect(ed.lineCount()).toBe(1);
    expect(ed.value()).toBe('');
    ed.setValue('a\nb');
    expect(ed.lineCount()).toBe(2);
    expect(ed.cursor()).toEqual({ row: 1, col: 1 });
  });

  test('clear resets buffer and cursor', () => {
    const ed = new Editor();
    typed(ed, 'abc');
    ed.clear();
    expect(ed.value()).toBe('');
    expect(ed.cursor()).toEqual({ row: 0, col: 0 });
  });
});

describe('Newline insertion variants', () => {
  test('shift+enter inserts newline', () => {
    const ed = new Editor();
    typed(ed, 'ab');
    ed.onKey(k('enter', { shift: true }));
    expect(ed.value()).toBe('ab\n');
    expect(ed.cursor()).toEqual({ row: 1, col: 0 });
  });

  test('ctrl+enter inserts newline', () => {
    const ed = new Editor();
    typed(ed, 'x');
    ed.onKey(k('enter', { ctrl: true }));
    expect(ed.value()).toBe('x\n');
  });

  test('alt+enter inserts newline', () => {
    const ed = new Editor();
    typed(ed, 'x');
    ed.onKey(k('enter', { alt: true }));
    expect(ed.value()).toBe('x\n');
  });

  test('ctrl+j inserts newline', () => {
    const ed = new Editor();
    typed(ed, 'x');
    ed.onKey(ch('j', { ctrl: true }));
    expect(ed.value()).toBe('x\n');
  });

  test('trailing backslash + enter becomes newline (backslash removed)', () => {
    const ed = new Editor();
    typed(ed, 'one \\');
    ed.onKey(k('enter'));
    expect(ed.value()).toBe('one \n');
    expect(ed.cursor()).toEqual({ row: 1, col: 0 });
  });

  test('plain enter submits and clears nothing (callback only)', () => {
    const submitted: string[] = [];
    const ed = new Editor();
    ed.onSubmit = (t) => {
      submitted.push(t);
    };
    typed(ed, 'hi');
    ed.onKey(k('enter'));
    expect(submitted).toEqual(['hi']);
    expect(ed.value()).toBe('hi'); // editor does not auto-clear
  });

  test('backslash-Enter mid-line without trailing backslash submits', () => {
    const submitted: string[] = [];
    const ed = new Editor();
    ed.onSubmit = (t) => {
      submitted.push(t);
    };
    typed(ed, 'a\\b');
    ed.onKey(k('enter'));
    expect(submitted).toEqual(['a\\b']);
  });
});

describe('Cursor movement', () => {
  test('left/right wrap across lines', () => {
    const ed = new Editor();
    ed.setValue('ab\ncd');
    ed.setCursor(1, 0);
    ed.onKey(k('left'));
    expect(ed.cursor()).toEqual({ row: 0, col: 2 });
    ed.onKey(k('right'));
    expect(ed.cursor()).toEqual({ row: 1, col: 0 });
  });

  test('up/down preserve column, clamped to line length', () => {
    const ed = new Editor();
    ed.setValue('abcdef\nxy');
    ed.setCursor(0, 5);
    ed.onKey(k('down'));
    expect(ed.cursor()).toEqual({ row: 1, col: 2 });
    ed.onKey(k('up'));
    expect(ed.cursor()).toEqual({ row: 0, col: 5 });
  });

  test('home/end and ctrl+a/ctrl+e', () => {
    const ed = new Editor();
    ed.setValue('hello');
    ed.setCursor(0, 3);
    ed.onKey(k('home'));
    expect(ed.cursor().col).toBe(0);
    ed.onKey(k('end'));
    expect(ed.cursor().col).toBe(5);
    ed.setCursor(0, 3);
    ed.onKey(ch('a', { ctrl: true }));
    expect(ed.cursor().col).toBe(0);
    ed.onKey(ch('e', { ctrl: true }));
    expect(ed.cursor().col).toBe(5);
  });

  test('alt+left/right move by word', () => {
    const ed = new Editor();
    ed.setValue('foo bar baz');
    ed.setCursor(0, 11);
    ed.onKey(k('left', { alt: true }));
    expect(ed.cursor().col).toBe(8); // start of 'baz'
    ed.onKey(k('left', { alt: true }));
    expect(ed.cursor().col).toBe(4); // start of 'bar'
    ed.onKey(k('right', { alt: true }));
    expect(ed.cursor().col).toBe(7); // end of 'bar'
  });
});

describe('Editing', () => {
  test('backspace joins lines at col 0', () => {
    const ed = new Editor();
    ed.setValue('ab\ncd');
    ed.setCursor(1, 0);
    ed.onKey(k('backspace'));
    expect(ed.value()).toBe('abcd');
    expect(ed.cursor()).toEqual({ row: 0, col: 2 });
  });

  test('delete joins next line at end of line', () => {
    const ed = new Editor();
    ed.setValue('ab\ncd');
    ed.setCursor(0, 2);
    ed.onKey(k('delete'));
    expect(ed.value()).toBe('abcd');
  });

  test('insertText with embedded newlines splits lines', () => {
    const ed = new Editor();
    ed.setValue('ac');
    ed.setCursor(0, 1);
    ed.insertText('b\nX\n');
    expect(ed.value()).toBe('ab\nX\nc');
    expect(ed.cursor()).toEqual({ row: 2, col: 0 });
  });
});

describe('Selection', () => {
  test('shift+arrows select and typing replaces', () => {
    const ed = new Editor();
    ed.setValue('hello');
    ed.setCursor(0, 0);
    ed.onKey(k('right', { shift: true }));
    ed.onKey(k('right', { shift: true }));
    expect(ed.selectedText()).toBe('he');
    ed.onKey(ch('X'));
    expect(ed.value()).toBe('Xllo');
    expect(ed.hasSelection()).toBe(false);
  });

  test('selectAll selects everything', () => {
    const ed = new Editor();
    ed.setValue('one\ntwo');
    ed.selectAll();
    expect(ed.selectedText()).toBe('one\ntwo');
  });

  test('movement without shift clears selection', () => {
    const ed = new Editor();
    ed.setValue('abc');
    ed.setCursor(0, 0);
    ed.onKey(k('right', { shift: true }));
    expect(ed.hasSelection()).toBe(true);
    ed.onKey(k('right'));
    expect(ed.hasSelection()).toBe(false);
  });
});

describe('Kill ring hooks', () => {
  test('killLine kills to end of line and yank restores', () => {
    const ed = new Editor();
    ed.setValue('hello world');
    ed.setCursor(0, 5);
    const killed = ed.killLine();
    expect(killed).toBe(' world');
    expect(ed.value()).toBe('hello');
    expect(ed.yank()).toBe(' world');
    expect(ed.value()).toBe('hello world');
  });

  test('killLine on empty line kills the newline', () => {
    const ed = new Editor();
    ed.setValue('a\n\nb');
    ed.setCursor(1, 0);
    const killed = ed.killLine();
    expect(killed).toBe('\n');
    expect(ed.value()).toBe('a\nb');
  });

  test('killTo across lines joins with newline in killed text', () => {
    const ed = new Editor();
    ed.setValue('ab\ncd');
    ed.setCursor(0, 1);
    const killed = ed.killTo({ row: 1, col: 1 });
    expect(killed).toBe('b\nc');
    expect(ed.value()).toBe('ad');
  });

  test('pushKill + yank cycles through ring', () => {
    const ed = new Editor();
    ed.pushKill('one');
    ed.pushKill('two');
    expect(ed.yank()).toBe('two');
    expect(ed.yank()).toBe('one');
    expect(ed.yank()).toBe('two'); // wraps
  });

  test('yankRotate replaces just-yanked text with previous entry', () => {
    const ed = new Editor();
    ed.pushKill('AAA');
    ed.pushKill('BBB');
    expect(ed.yank()).toBe('BBB');
    expect(ed.value()).toBe('BBB');
    expect(ed.yankRotate()).toBe('AAA');
    expect(ed.value()).toBe('AAA');
  });

  test('kill ring is bounded and most-recent-first', () => {
    const ed = new Editor();
    for (let i = 0; i < 20; i++) ed.pushKill(`k${i}`);
    const ring = ed.killRing();
    expect(ring.length).toBe(16);
    expect(ring[0]).toBe('k19');
  });

  test('killTo clamps target and clears selection', () => {
    const ed = new Editor();
    ed.setValue('abcdef');
    ed.setCursor(0, 2);
    const killed = ed.killTo({ row: 0, col: 99 });
    expect(killed).toBe('cdef');
    expect(ed.value()).toBe('ab');
    expect(ed.hasSelection()).toBe(false);
  });
});

describe('Rendering', () => {
  test('render writes lines into buffer and reports dirty state', () => {
    const ed = new Editor();
    ed.setValue('ab\ncd');
    const drawn: string[] = [];
    const buf = {
      text: (_x: number, y: number, s: string) => {
        drawn[y] = s;
      },
      set: () => {},
      fill: () => {},
    };
    ed.rect = { x: 0, y: 2, w: 10, h: 4 };
    expect(ed.isDirty()).toBe(true);
    ed.render({ buf, focused: true, now: 0 });
    expect(ed.isDirty()).toBe(false);
    expect(drawn[2]).toBe('ab');
    expect(drawn[3]).toBe('cd');
    expect(drawn[4]).toBeUndefined();
  });

  test('unhandled keys return false', () => {
    const ed = new Editor();
    expect(ed.onKey(k('pageup'))).toBe(false);
    expect(ed.onKey(k('f2'))).toBe(false);
  });
});

describe('Extra edge cases', () => {
  test('yankPeek does not insert', () => {
    const ed = new Editor();
    ed.pushKill('zzz');
    expect(ed.yankPeek()).toBe('zzz');
    expect(ed.value()).toBe('');
  });

  test('alt+right crosses line boundaries', () => {
    const ed = new Editor();
    ed.setValue('foo\nbar');
    ed.setCursor(0, 0);
    // word motion crosses the newline in a single step
    ed.onKey(k('right', { alt: true }));
    expect(ed.cursor()).toEqual({ row: 1, col: 3 });
  });

  test('backspace with selection deletes selection only', () => {
    const ed = new Editor();
    ed.setValue('abcdef');
    ed.setCursor(0, 1);
    ed.onKey(k('right', { shift: true }));
    ed.onKey(k('right', { shift: true }));
    ed.onKey(k('backspace'));
    expect(ed.value()).toBe('adef');
  });

  test('insertText replaces selection', () => {
    const ed = new Editor();
    ed.setValue('abc');
    ed.setCursor(0, 0);
    ed.onKey(k('right', { shift: true }));
    ed.insertText('X');
    expect(ed.value()).toBe('Xbc');
  });

  test('multiline paste then submit yields full text', () => {
    const out: string[] = [];
    const ed = new Editor();
    ed.onSubmit = (t) => out.push(t);
    ed.insertText('line1\nline2\nline3');
    ed.onKey(k('enter'));
    expect(out).toEqual(['line1\nline2\nline3']);
  });

  test('killTo backwards orders range correctly', () => {
    const ed = new Editor();
    ed.setValue('abcdef');
    ed.setCursor(0, 4);
    const killed = ed.killTo({ row: 0, col: 1 });
    expect(killed).toBe('bcd');
    expect(ed.value()).toBe('aef');
    expect(ed.cursor()).toEqual({ row: 0, col: 1 });
  });
});
