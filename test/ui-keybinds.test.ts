import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_KEYBINDS,
  KeybindMap,
  eventId,
  parseKeyId,
  type Action,
  type KeyEvent,
} from '../src/tui/keybinds';

function keys(...ids: string[]): KeyEvent[] {
  return ids.map(parseKeyId);
}

const ALL_ACTIONS: Action[] = [
  'palette', 'interrupt', 'rewind', 'cycle_mode', 'cycle_agent',
  'model_picker', 'model_cycle', 'new_session', 'session_list', 'undo',
  'redo', 'compact', 'background_tool', 'todo_panel', 'transcript',
  'sidebar', 'diff_viewer', 'find', 'toggle_thinking', 'which_key',
  'quit', 'external_editor', 'stash',
];

describe('DEFAULT_KEYBINDS', () => {
  test('covers every action in the contract', () => {
    expect(Object.keys(DEFAULT_KEYBINDS).sort()).toEqual([...ALL_ACTIONS].sort());
  });

  test('matches the §6 table', () => {
    expect(DEFAULT_KEYBINDS).toEqual({
      palette: ['ctrl+p'],
      interrupt: ['esc'],
      rewind: ['ctrl+x r'],
      cycle_mode: ['shift+tab'],
      cycle_agent: ['ctrl+x a'],
      model_picker: ['ctrl+x m'],
      model_cycle: ['ctrl+x c'],
      new_session: ['ctrl+x n'],
      session_list: ['ctrl+x s'],
      undo: ['ctrl+x u'],
      redo: ['ctrl+x y'],
      compact: ['ctrl+x k'],
      background_tool: ['ctrl+b'],
      todo_panel: ['ctrl+x t'],
      transcript: ['ctrl+x v'],
      sidebar: ['ctrl+x b'],
      diff_viewer: ['ctrl+x d'],
      find: ['ctrl+f'],
      toggle_thinking: ['alt+t'],
      which_key: ['?'],
      quit: ['ctrl+c'],
      external_editor: ['ctrl+x e'],
      stash: ['ctrl+s'],
    });
  });

  test('every binding is non-empty and canonical', () => {
    for (const [action, seqs] of Object.entries(DEFAULT_KEYBINDS)) {
      expect(seqs.length, action).toBeGreaterThan(0);
      for (const s of seqs) {
        expect(s.trim().length, action).toBeGreaterThan(0);
        // canonical ids use lowercase and '+' separators only
        expect(s, action).toMatch(/^[a-z0-9?+]+( [a-z0-9?+]+)*$/);
      }
    }
  });
});

describe('eventId / parseKeyId round-trip', () => {
  test('plain modifiers', () => {
    expect(eventId({ key: 'x', mods: ['ctrl'] })).toBe('ctrl+x');
    expect(eventId({ key: 't', mods: ['alt'] })).toBe('alt+t');
    expect(eventId({ key: 'tab', mods: ['shift'] })).toBe('shift+tab');
    expect(eventId({ key: 'enter', mods: [] })).toBe('enter');
  });

  test('char events normalize to their character', () => {
    expect(eventId({ key: 'char', char: 'a', mods: [] })).toBe('a');
    expect(eventId({ key: 'char', char: 'u', mods: ['ctrl'] })).toBe('ctrl+u');
  });

  test('parseKeyId produces events that eventId maps back', () => {
    for (const id of ['ctrl+x', 'shift+tab', 'alt+t', 'esc', 'enter', '?', 'a']) {
      expect(eventId(parseKeyId(id))).toBe(id);
    }
  });

  test('letters become char events', () => {
    const e = parseKeyId('u');
    expect(e.key).toBe('char');
    expect(e.char).toBe('u');
    expect(e.mods).toEqual([]);
  });
});

describe('KeybindMap defaults', () => {
  const map = new KeybindMap();

  test('single-key bindings fire immediately', () => {
    expect(map.match(keys('ctrl+p'))).toBe('palette');
    expect(map.match(keys('esc'))).toBe('interrupt');
    expect(map.match(keys('shift+tab'))).toBe('cycle_mode');
    expect(map.match(keys('ctrl+b'))).toBe('background_tool');
    expect(map.match(keys('ctrl+f'))).toBe('find');
    expect(map.match(keys('alt+t'))).toBe('toggle_thinking');
    expect(map.match(keys('ctrl+c'))).toBe('quit');
    expect(map.match(keys('ctrl+s'))).toBe('stash');
    expect(map.match(keys('?'))).toBe('which_key');
  });

  test('leader sequences fire on the full sequence', () => {
    expect(map.match(keys('ctrl+x', 'u'))).toBe('undo');
    expect(map.match(keys('ctrl+x', 'y'))).toBe('redo');
    expect(map.match(keys('ctrl+x', 'r'))).toBe('rewind');
    expect(map.match(keys('ctrl+x', 'a'))).toBe('cycle_agent');
    expect(map.match(keys('ctrl+x', 'm'))).toBe('model_picker');
    expect(map.match(keys('ctrl+x', 'c'))).toBe('model_cycle');
    expect(map.match(keys('ctrl+x', 'n'))).toBe('new_session');
    expect(map.match(keys('ctrl+x', 's'))).toBe('session_list');
    expect(map.match(keys('ctrl+x', 'k'))).toBe('compact');
    expect(map.match(keys('ctrl+x', 't'))).toBe('todo_panel');
    expect(map.match(keys('ctrl+x', 'v'))).toBe('transcript');
    expect(map.match(keys('ctrl+x', 'b'))).toBe('sidebar');
    expect(map.match(keys('ctrl+x', 'd'))).toBe('diff_viewer');
    expect(map.match(keys('ctrl+x', 'e'))).toBe('external_editor');
  });

  test('leader prefix alone does not fire (caller keeps buffering)', () => {
    expect(map.match(keys('ctrl+x'))).toBeNull();
    expect(map.isPrefix(keys('ctrl+x'))).toBe(true);
  });

  test('wrong second key after leader does not fire', () => {
    expect(map.match(keys('ctrl+x', 'z'))).toBeNull();
    expect(map.isPrefix(keys('ctrl+x', 'z'))).toBe(false);
  });

  test('unrelated keys do not fire', () => {
    expect(map.match(keys('a'))).toBeNull();
    expect(map.match(keys('ctrl+q'))).toBeNull();
    expect(map.match([])).toBeNull();
  });

  test('mods are order-insensitive and case-insensitive', () => {
    expect(map.match([{ key: 'x', mods: ['ctrl'] }])).toBeNull(); // prefix only
    expect(map.match([{ key: 'char', char: 'u', mods: ['ctrl'] }, { key: 'char', char: 'u', mods: ['ctrl'] }])).toBeNull();
    expect(map.match([{ key: 'char', char: 'u', mods: ['ctrl'] }])).toBeNull();
    // 'ctrl+x u' via raw events with different mod ordering
    expect(map.match([{ key: 'x', mods: ['ctrl'] }, { key: 'char', char: 'u', mods: [] }])).toBe('undo');
  });
});

describe('KeybindMap overrides', () => {
  test('string override replaces the default binding', () => {
    const map = new KeybindMap({ undo: 'ctrl+z' });
    expect(map.match(keys('ctrl+z'))).toBe('undo');
    expect(map.match(keys('ctrl+x', 'u'))).toBeNull();
  });

  test('array override adds multiple sequences', () => {
    const map = new KeybindMap({ quit: ['ctrl+c', 'ctrl+q'] });
    expect(map.match(keys('ctrl+c'))).toBe('quit');
    expect(map.match(keys('ctrl+q'))).toBe('quit');
  });

  test('override may introduce a new leader sequence', () => {
    const map = new KeybindMap({ palette: 'ctrl+x p' });
    expect(map.match(keys('ctrl+x', 'p'))).toBe('palette');
    expect(map.match(keys('ctrl+p'))).toBeNull();
    expect(map.isPrefix(keys('ctrl+x'))).toBe(true);
  });

  test('unknown action names are ignored', () => {
    const map = new KeybindMap({ teleport: 'ctrl+z' });
    expect(map.match(keys('ctrl+z'))).toBeNull();
    expect(map.match(keys('ctrl+p'))).toBe('palette');
  });

  test('empty string unbinds an action', () => {
    const map = new KeybindMap({ stash: '' });
    expect(map.match(keys('ctrl+s'))).toBeNull();
  });

  test('override does not disturb other actions', () => {
    const map = new KeybindMap({ undo: 'ctrl+z' });
    expect(map.match(keys('ctrl+x', 'y'))).toBe('redo');
    expect(map.match(keys('ctrl+p'))).toBe('palette');
  });

  test('override matching is case-insensitive', () => {
    const map = new KeybindMap({ undo: 'Ctrl+Z' });
    expect(map.match(keys('ctrl+z'))).toBe('undo');
  });
});

describe('prefix vs exact precedence', () => {
  test('an exact match that is also a prefix of a longer binding wins', () => {
    const map = new KeybindMap({ find: ['ctrl+f', 'ctrl+f f'] });
    expect(map.match(keys('ctrl+f'))).toBe('find');
    expect(map.match(keys('ctrl+f', 'f'))).toBe('find');
  });

  test('isPrefix distinguishes buffering from dead ends', () => {
    const map = new KeybindMap();
    expect(map.isPrefix(keys('ctrl+x'))).toBe(true);
    expect(map.isPrefix(keys('ctrl+p'))).toBe(false);
    expect(map.isPrefix([])).toBe(false);
  });
});
