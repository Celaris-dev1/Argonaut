import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_THEMES,
  THEME_COLOR_KEYS,
  color,
  contrastRatio,
  defaultTheme,
  detectSystemMode,
  isValidColor,
  listThemeNames,
  loadTheme,
  parseTheme,
  stripJsonComments,
  type Theme,
} from '../src/tui/theme';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'argo-theme-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

describe('BUILTIN_THEMES', () => {
  test('ships dark, light and high-contrast themes', () => {
    const modes = BUILTIN_THEMES.map((t) => t.mode).sort();
    expect(modes).toEqual(['dark', 'high-contrast', 'light']);
  });

  test('every builtin defines every color key with a valid color', () => {
    for (const theme of BUILTIN_THEMES) {
      expect(theme.name.length).toBeGreaterThan(0);
      for (const key of THEME_COLOR_KEYS) {
        const value = theme.colors[key];
        expect(value).toBeDefined();
        expect(isValidColor(value)).toBe(true);
      }
    }
  });

  test('builtin theme names are unique', () => {
    const names = BUILTIN_THEMES.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(listThemeNames()).toEqual(names);
  });

  test('foreground is readable against background in every theme', () => {
    for (const theme of BUILTIN_THEMES) {
      const ratio = contrastRatio(theme.colors.fg!, theme.colors.bg!);
      // WCAG AA for normal text is 4.5:1.
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('semantic colors are distinguishable from the background', () => {
    for (const theme of BUILTIN_THEMES) {
      for (const key of ['error', 'warn', 'success', 'accent'] as const) {
        expect(contrastRatio(theme.colors[key]!, theme.colors.bg!)).toBeGreaterThan(1.5);
      }
    }
  });

  test('high-contrast theme is strictly higher contrast than dark', () => {
    const dark = BUILTIN_THEMES.find((t) => t.mode === 'dark')!;
    const hc = BUILTIN_THEMES.find((t) => t.mode === 'high-contrast')!;
    expect(contrastRatio(hc.colors.fg!, hc.colors.bg!)).toBeGreaterThan(
      contrastRatio(dark.colors.fg!, dark.colors.bg!),
    );
  });

  test('builtin themes are not shared by reference through loadTheme', () => {
    const a = loadTheme('dark');
    a.colors.fg = '#123456';
    const b = loadTheme('dark');
    expect(b.colors.fg).not.toBe('#123456');
  });
});

describe('isValidColor', () => {
  test('accepts hex and ansiN', () => {
    expect(isValidColor('#fff')).toBe(true);
    expect(isValidColor('#ffffff')).toBe(true);
    expect(isValidColor('#ffffffff')).toBe(true);
    expect(isValidColor('ansi0')).toBe(true);
    expect(isValidColor('ansi255')).toBe(true);
  });

  test('rejects junk', () => {
    expect(isValidColor('red')).toBe(false);
    expect(isValidColor('#ggg')).toBe(false);
    expect(isValidColor('ansi256')).toBe(false);
    expect(isValidColor(42)).toBe(false);
    expect(isValidColor(undefined)).toBe(false);
  });
});

describe('contrastRatio', () => {
  test('black on white is 21:1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
  });

  test('identical colors are 1:1', () => {
    expect(contrastRatio('#336699', '#336699')).toBeCloseTo(1, 5);
  });

  test('unparseable colors yield 0', () => {
    expect(contrastRatio('nope', '#ffffff')).toBe(0);
  });
});

describe('loadTheme', () => {
  test('resolves builtin names and aliases', () => {
    expect(loadTheme('dark').mode).toBe('dark');
    expect(loadTheme('argonaut-dark').mode).toBe('dark');
    expect(loadTheme('light').mode).toBe('light');
    expect(loadTheme('high-contrast').mode).toBe('high-contrast');
    expect(loadTheme('HC').mode).toBe('high-contrast');
  });

  test('unknown names fall back to the default dark theme', () => {
    const t = loadTheme('does-not-exist');
    expect(t.mode).toBe('dark');
    expect(t.name).toBe(defaultTheme().name);
  });

  test('auto follows the explicit systemDark hint', () => {
    expect(loadTheme('auto', true).mode).toBe('dark');
    expect(loadTheme('auto', false).mode).toBe('light');
    expect(loadTheme('system', false).mode).toBe('light');
  });

  test('auto falls back to detectSystemMode when no hint is given', () => {
    const prev = process.env.ARGONAUT_SYSTEM_MODE;
    try {
      process.env.ARGONAUT_SYSTEM_MODE = 'light';
      expect(loadTheme('auto').mode).toBe('light');
      process.env.ARGONAUT_SYSTEM_MODE = 'dark';
      expect(loadTheme('auto').mode).toBe('dark');
    } finally {
      if (prev === undefined) delete process.env.ARGONAUT_SYSTEM_MODE;
      else process.env.ARGONAUT_SYSTEM_MODE = prev;
    }
  });

  test('loads a custom JSON theme from a file path', async () => {
    const dir = await tempDir();
    const file = join(dir, 'ocean.json');
    await writeFile(
      file,
      JSON.stringify({
        name: 'ocean',
        mode: 'dark',
        colors: { bg: '#001122', fg: '#ddeeff', accent: '#00aaff' },
      }),
    );

    const t = loadTheme(file);
    expect(t.name).toBe('ocean');
    expect(t.mode).toBe('dark');
    expect(t.colors.bg).toBe('#001122');
    expect(t.colors.fg).toBe('#ddeeff');
    expect(t.colors.accent).toBe('#00aaff');
    // Unspecified keys inherit from the base theme.
    expect(t.colors.error).toBe(loadTheme('dark').colors.error);
  });

  test('custom theme inherits from the theme named by extends', async () => {
    const dir = await tempDir();
    const file = join(dir, 'muted-light.json');
    await writeFile(
      file,
      JSON.stringify({ name: 'muted-light', extends: 'light', colors: { accent: '#0055aa' } }),
    );
    const t = loadTheme(file);
    expect(t.mode).toBe('light');
    expect(t.colors.accent).toBe('#0055aa');
    expect(t.colors.bg).toBe(loadTheme('light').colors.bg);
  });

  test('custom theme accepts JSONC comments and trailing commas', async () => {
    const dir = await tempDir();
    const file = join(dir, 'commented.jsonc');
    await writeFile(
      file,
      `{
        // a comment
        "name": "commented",
        "mode": "light",
        "colors": {
          "bg": "#ffffff", /* inline */
          "fg": "#000000",
        },
      }`,
    );
    const t = loadTheme(file);
    expect(t.name).toBe('commented');
    expect(t.mode).toBe('light');
    expect(t.colors.bg).toBe('#ffffff');
  });

  test('custom theme accepts flat color keys', () => {
    const t = parseTheme({ name: 'flat', mode: 'dark', bg: '#010203', fg: '#fefefe' });
    expect(t.colors.bg).toBe('#010203');
    expect(t.colors.fg).toBe('#fefefe');
  });

  test('invalid color values are ignored in favour of the base', () => {
    const t = parseTheme({ name: 'bad', mode: 'dark', colors: { bg: 'chartreuse', fg: '#eeeeee' } });
    expect(t.colors.bg).toBe(loadTheme('dark').colors.bg);
    expect(t.colors.fg).toBe('#eeeeee');
  });

  test('unknown color keys are dropped', () => {
    const t = parseTheme({ name: 'extra', mode: 'dark', colors: { sparkle: '#ff00ff' } });
    expect(t.colors.sparkle).toBeUndefined();
  });

  test('a missing file falls back to the default theme', () => {
    const t = loadTheme('/definitely/not/here/theme.json');
    expect(t.name).toBe(defaultTheme().name);
  });

  test('a malformed file falls back to the default theme', async () => {
    const dir = await tempDir();
    const file = join(dir, 'broken.json');
    await writeFile(file, '{ this is not json ');
    const t = loadTheme(file);
    expect(t.name).toBe(defaultTheme().name);
  });

  test('a file without a name derives one from the filename', async () => {
    const dir = await tempDir();
    const file = join(dir, 'sunset.json');
    await writeFile(file, JSON.stringify({ mode: 'dark', colors: { accent: '#ff8800' } }));
    const t = loadTheme(file);
    expect(t.name).toBe('sunset');
    expect(t.colors.accent).toBe('#ff8800');
  });

  test('parseTheme rejects non-objects', () => {
    expect(() => parseTheme('[]')).toThrow();
    expect(() => parseTheme('42')).toThrow();
  });
});

describe('stripJsonComments', () => {
  test('removes line and block comments but keeps strings intact', () => {
    const input = `{
      // line comment
      "url": "https://example.com/a//b", /* block */
      "n": 1,
    }`;
    const out = stripJsonComments(input);
    expect(out).not.toContain('line comment');
    expect(out).not.toContain('block');
    expect(out).toContain('https://example.com/a//b');
    expect(JSON.parse(out)).toEqual({ url: 'https://example.com/a//b', n: 1 });
  });

  test('handles escaped quotes inside strings', () => {
    const out = stripJsonComments('{"a": "he said \\"hi\\" // not a comment"}');
    expect(JSON.parse(out)).toEqual({ a: 'he said "hi" // not a comment' });
  });
});

describe('detectSystemMode', () => {
  test('defaults to dark with an empty environment', () => {
    expect(detectSystemMode(env({}))).toBe('dark');
  });

  test('honours the explicit override first', () => {
    expect(detectSystemMode(env({ ARGONAUT_SYSTEM_MODE: 'light', TERM_BACKGROUND: 'dark' }))).toBe(
      'light',
    );
    expect(detectSystemMode(env({ ARGO_SYSTEM_MODE: 'dark', TERM_BACKGROUND: 'light' }))).toBe(
      'dark',
    );
  });

  test('reads TERM_BACKGROUND', () => {
    expect(detectSystemMode(env({ TERM_BACKGROUND: 'light' }))).toBe('light');
    expect(detectSystemMode(env({ TERM_BACKGROUND: 'dark' }))).toBe('dark');
  });

  test('reads COLORFGBG', () => {
    expect(detectSystemMode(env({ COLORFGBG: '0;15' }))).toBe('light');
    expect(detectSystemMode(env({ COLORFGBG: '15;0' }))).toBe('dark');
    expect(detectSystemMode(env({ COLORFGBG: '0;7' }))).toBe('light');
    expect(detectSystemMode(env({ COLORFGBG: '0;8' }))).toBe('dark');
  });

  test('ignores garbage COLORFGBG', () => {
    expect(detectSystemMode(env({ COLORFGBG: 'nonsense' }))).toBe('dark');
  });
});

describe('color()', () => {
  test('returns the requested slot', () => {
    const theme: Theme = loadTheme('dark');
    expect(color(theme, 'accent')).toBe(theme.colors.accent!);
  });

  test('falls back to fg for unknown slots', () => {
    const theme: Theme = loadTheme('dark');
    expect(color(theme, 'not-a-slot')).toBe(theme.colors.fg!);
  });
});
