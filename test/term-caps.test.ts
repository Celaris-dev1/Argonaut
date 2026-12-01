import { describe, expect, test } from 'bun:test';
import { detectCaps, type TermCaps } from '../src/tui/term/caps';

const NONE: TermCaps = {
  trueColor: false, color256: false, images: 'none', osc8: false, mouse: true, screenReader: false,
};

function caps(env: NodeJS.ProcessEnv, term?: string): TermCaps {
  return detectCaps(env, term);
}

describe('term-caps', () => {
  test('dumb terminal: minimal caps, no mouse', () => {
    expect(caps({ TERM: 'dumb' })).toEqual({ ...NONE, mouse: false });
  });

  test('empty TERM: minimal caps, no mouse', () => {
    expect(caps({})).toEqual({ ...NONE, mouse: false });
  });

  test('xterm-256color: 256 color, no truecolor', () => {
    const c = caps({ TERM: 'xterm-256color' });
    expect(c.color256).toBe(true);
    expect(c.trueColor).toBe(false);
    expect(c.images).toBe('none');
    expect(c.mouse).toBe(true);
  });

  test('COLORTERM=truecolor implies truecolor + 256', () => {
    const c = caps({ TERM: 'xterm', COLORTERM: 'truecolor' });
    expect(c.trueColor).toBe(true);
    expect(c.color256).toBe(true);
  });

  test('COLORTERM=24bit implies truecolor', () => {
    expect(caps({ TERM: 'xterm', COLORTERM: '24bit' }).trueColor).toBe(true);
  });

  test('FORCE_COLOR=3 implies truecolor', () => {
    expect(caps({ TERM: 'dumb', FORCE_COLOR: '3' }).trueColor).toBe(true);
  });

  test('FORCE_COLOR=2 implies 256 but not truecolor', () => {
    const c = caps({ TERM: 'xterm', FORCE_COLOR: '2' });
    expect(c.trueColor).toBe(false);
    expect(c.color256).toBe(true);
  });

  test('FORCE_COLOR=1 disables 256 upgrade', () => {
    expect(caps({ TERM: 'xterm-256color', FORCE_COLOR: '1' }).color256).toBe(false);
  });

  test('kitty: truecolor + kitty images + osc8', () => {
    const c = caps({ TERM: 'xterm-kitty', KITTY_WINDOW_ID: '1' });
    expect(c.trueColor).toBe(true);
    expect(c.images).toBe('kitty');
    expect(c.osc8).toBe(true);
  });

  test('iTerm2: truecolor + iterm images + osc8', () => {
    const c = caps({ TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' });
    expect(c.trueColor).toBe(true);
    expect(c.images).toBe('iterm');
    expect(c.osc8).toBe(true);
  });

  test('WezTerm: iterm images', () => {
    expect(caps({ TERM: 'xterm-256color', TERM_PROGRAM: 'WezTerm' }).images).toBe('iterm');
  });

  test('foot: sixel images', () => {
    expect(caps({ TERM: 'foot' }).images).toBe('sixel');
  });

  test('xterm with sixel in name', () => {
    expect(caps({ TERM: 'xterm-sixel' }).images).toBe('sixel');
  });

  test('plain xterm-256color: no images', () => {
    expect(caps({ TERM: 'xterm-256color' }).images).toBe('none');
  });

  test('Windows Terminal: truecolor', () => {
    const c = caps({ TERM: 'xterm-256color', WT_SESSION: 'abc' });
    expect(c.trueColor).toBe(true);
    expect(c.osc8).toBe(true);
  });

  test('screen/tmux: 256 color', () => {
    expect(caps({ TERM: 'screen-256color' }).color256).toBe(true);
    expect(caps({ TERM: 'tmux-256color' }).color256).toBe(true);
  });

  test('vt100: 256 color via legacy allowlist, no truecolor', () => {
    const c = caps({ TERM: 'vt100' });
    expect(c.color256).toBe(true);
    expect(c.trueColor).toBe(false);
  });

  test('ARGONAUT_NO_MOUSE disables mouse', () => {
    expect(caps({ TERM: 'xterm-256color', ARGONAUT_NO_MOUSE: '1' }).mouse).toBe(false);
  });

  test('ARGONAUT_SCREEN_READER forces screen reader', () => {
    expect(caps({ TERM: 'xterm', ARGONAUT_SCREEN_READER: '1' }).screenReader).toBe(true);
  });

  test('NVDA env implies screen reader', () => {
    expect(caps({ TERM: 'xterm', NVDA_SCREEN_READER: '1' }).screenReader).toBe(true);
  });

  test('JAWS env implies screen reader', () => {
    expect(caps({ TERM: 'xterm', JAWS_SCREEN_READER: '1' }).screenReader).toBe(true);
  });

  test('no a11y signals: screenReader false', () => {
    expect(caps({ TERM: 'xterm-256color' }).screenReader).toBe(false);
  });

  test('term override beats env TERM', () => {
    const c = detectCaps({ TERM: 'dumb' }, 'xterm-256color');
    expect(c.color256).toBe(true);
    expect(c.mouse).toBe(true);
  });

  test('term argument used when env absent', () => {
    expect(detectCaps(undefined, 'xterm-256color').color256).toBe(true);
  });

  test('truecolor in TERM string', () => {
    expect(caps({ TERM: 'xterm-truecolor' }).trueColor).toBe(true);
  });

  test('gnome/vte: osc8', () => {
    expect(caps({ TERM: 'xterm-256color', TERM_PROGRAM: 'gnome-terminal' }).osc8).toBe(true);
  });

  test('table: full matrix sanity', () => {
    const rows: Array<[NodeJS.ProcessEnv, Partial<TermCaps>]> = [
      [{ TERM: 'dumb' }, { trueColor: false, color256: false, images: 'none', mouse: false }],
      [{ TERM: 'xterm-256color' }, { color256: true, trueColor: false, images: 'none' }],
      [{ TERM: 'xterm-kitty' }, { trueColor: true, images: 'kitty', osc8: true }],
      [{ TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' }, { trueColor: true, images: 'iterm' }],
      [{ TERM: 'foot' }, { images: 'sixel' }],
      [{ TERM: 'xterm', COLORTERM: 'truecolor' }, { trueColor: true }],
    ];
    for (const [env, expected] of rows) {
      const c = caps(env);
      for (const [k, v] of Object.entries(expected)) {
        expect((c as any)[k]).toBe(v);
      }
    }
  });
});
