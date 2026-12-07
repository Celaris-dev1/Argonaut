/**
 * Theme system for the Argonaut TUI.
 *
 * A theme is a flat palette of named colors. Every component reads its colors
 * from a `Theme` instance; nothing in the UI hard-codes an ANSI escape.
 *
 * Three built-in themes ship with the binary (dark, light, high-contrast) and
 * users may point `tui.jsonc` at a custom JSON/JSONC file. Custom files may be
 * partial — missing keys are inherited from a base theme (either the theme
 * named by `extends`, or the built-in matching the declared `mode`).
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, resolve } from 'node:path';

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

/** Every color slot a theme must define. */
export const THEME_COLOR_KEYS = [
  'bg',
  'fg',
  'muted',
  'accent',
  'error',
  'warn',
  'success',
  'diffAdd',
  'diffDel',
  'diffWord',
  'codeBg',
  'user',
  'assistant',
  'tool',
  'thinking',
  'perm',
  'border',
  'sel',
] as const;

export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];

export type ThemeMode = Theme['mode'];

const COLOR_KEY_SET: ReadonlySet<string> = new Set(THEME_COLOR_KEYS);

// ---------------------------------------------------------------------------
// Built-in palettes
// ---------------------------------------------------------------------------

const DARK: Theme = {
  name: 'argonaut-dark',
  mode: 'dark',
  colors: {
    bg: '#0f1117',
    fg: '#e6e6e6',
    muted: '#7a8290',
    accent: '#7aa2f7',
    error: '#f7768e',
    warn: '#e0af68',
    success: '#9ece6a',
    diffAdd: '#4f9e6a',
    diffDel: '#c05a6a',
    diffWord: '#e0af68',
    codeBg: '#161a23',
    user: '#7dcfff',
    assistant: '#bb9af7',
    tool: '#e0af68',
    thinking: '#7a8290',
    perm: '#ff9e64',
    border: '#2a2f3a',
    sel: '#283457',
  },
};

const LIGHT: Theme = {
  name: 'argonaut-light',
  mode: 'light',
  colors: {
    bg: '#fafafa',
    fg: '#1f2328',
    muted: '#6b7280',
    accent: '#1d4ed8',
    error: '#b91c1c',
    warn: '#a16207',
    success: '#15803d',
    diffAdd: '#15803d',
    diffDel: '#b91c1c',
    diffWord: '#a16207',
    codeBg: '#f0f0f2',
    user: '#1d4ed8',
    assistant: '#6d28d9',
    tool: '#a16207',
    thinking: '#6b7280',
    perm: '#c2410c',
    border: '#d0d7de',
    sel: '#dbeafe',
  },
};

const HIGH_CONTRAST: Theme = {
  name: 'argonaut-high-contrast',
  mode: 'high-contrast',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#c0c0c0',
    accent: '#00ffff',
    error: '#ff5555',
    warn: '#ffff00',
    success: '#00ff00',
    diffAdd: '#00ff00',
    diffDel: '#ff5555',
    diffWord: '#ffff00',
    codeBg: '#101010',
    user: '#00ffff',
    assistant: '#ff00ff',
    tool: '#ffff00',
    thinking: '#c0c0c0',
    perm: '#ff8800',
    border: '#ffffff',
    sel: '#005faf',
  },
};

export const BUILTIN_THEMES: Theme[] = [DARK, LIGHT, HIGH_CONTRAST];

/** Aliases accepted by `loadTheme` / `tui.jsonc`. */
const ALIASES: Record<string, string> = {
  dark: DARK.name,
  default: DARK.name,
  'argonaut-dark': DARK.name,
  light: LIGHT.name,
  'argonaut-light': LIGHT.name,
  'high-contrast': HIGH_CONTRAST.name,
  highcontrast: HIGH_CONTRAST.name,
  hc: HIGH_CONTRAST.name,
  contrast: HIGH_CONTRAST.name,
  'argonaut-high-contrast': HIGH_CONTRAST.name,
};

/** Names that mean "pick dark or light from the OS". */
const AUTO_NAMES: ReadonlySet<string> = new Set(['auto', 'system', 'os', '']);

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const ANSI_RE = /^ansi(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/;

/** True when `c` is a color the renderer understands (hex or `ansiN`). */
export function isValidColor(c: unknown): c is string {
  return typeof c === 'string' && (HEX_RE.test(c) || ANSI_RE.test(c));
}

function hexToRgb(hex: string): [number, number, number] | null {
  if (!HEX_RE.test(hex)) return null;
  let body = hex.slice(1);
  if (body.length === 3) {
    body = body
      .split('')
      .map((ch) => ch + ch)
      .join('');
  }
  if (body.length === 8) body = body.slice(0, 6);
  const n = Number.parseInt(body, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** Approximate xterm-256 palette entry as RGB (used for contrast checks). */
function ansiToRgb(spec: string): [number, number, number] | null {
  if (!ANSI_RE.test(spec)) return null;
  const n = Number.parseInt(spec.slice(4), 10);
  if (n < 16) {
    const base: Array<[number, number, number]> = [
      [0, 0, 0],
      [128, 0, 0],
      [0, 128, 0],
      [128, 128, 0],
      [0, 0, 128],
      [128, 0, 128],
      [0, 128, 128],
      [192, 192, 192],
      [128, 128, 128],
      [255, 0, 0],
      [0, 255, 0],
      [255, 255, 0],
      [0, 0, 255],
      [255, 0, 255],
      [0, 255, 255],
      [255, 255, 255],
    ];
    return base[n] ?? null;
  }
  if (n < 232) {
    const i = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(i / 36) % 6] ?? 0;
    const g = steps[Math.floor(i / 6) % 6] ?? 0;
    const b = steps[i % 6] ?? 0;
    return [r, g, b];
  }
  const level = 8 + (n - 232) * 10;
  return [level, level, level];
}

function toRgb(c: string): [number, number, number] | null {
  return hexToRgb(c) ?? ansiToRgb(c);
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG 2.1 contrast ratio between two colors (1..21).
 * Returns 0 when either color cannot be parsed.
 */
export function contrastRatio(a: string, b: string): number {
  const ra = toRgb(a);
  const rb = toRgb(b);
  if (!ra || !rb) return 0;
  const la = relativeLuminance(ra);
  const lb = relativeLuminance(rb);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------------------------------------------------------------------------
// Theme lookup / cloning
// ---------------------------------------------------------------------------

function cloneTheme(t: Theme): Theme {
  return { name: t.name, mode: t.mode, colors: { ...t.colors } };
}

function builtinByName(name: string): Theme | undefined {
  const canonical = ALIASES[name.toLowerCase()] ?? name;
  return BUILTIN_THEMES.find((t) => t.name === canonical);
}

function builtinForMode(mode: ThemeMode): Theme {
  const found = BUILTIN_THEMES.find((t) => t.mode === mode);
  return found ?? DARK;
}

/** The theme used whenever a name/path cannot be resolved. */
export function defaultTheme(): Theme {
  return cloneTheme(DARK);
}

/** Read a color slot, falling back to `fg` then a safe literal. */
export function color(theme: Theme, key: ThemeColorKey | string): string {
  const v = theme.colors[key];
  if (typeof v === 'string' && v.length > 0) return v;
  return theme.colors.fg ?? '#ffffff';
}

// ---------------------------------------------------------------------------
// System mode detection
// ---------------------------------------------------------------------------

/**
 * Best-effort detection of the terminal background.
 *
 * Order of precedence:
 *   1. `ARGONAUT_SYSTEM_MODE` / `ARGO_SYSTEM_MODE` (explicit override, also
 *      used by tests to stay deterministic)
 *   2. `TERM_BACKGROUND` (`light` / `dark`)
 *   3. `COLORFGBG` (`fg;bg`, bg index >= 7 means a light background)
 *   4. default `dark`
 */
export function detectSystemMode(env: NodeJS.ProcessEnv = process.env): 'dark' | 'light' {
  const override = (env.ARGONAUT_SYSTEM_MODE ?? env.ARGO_SYSTEM_MODE ?? '').trim().toLowerCase();
  if (override === 'light' || override === 'dark') return override;

  const termBg = (env.TERM_BACKGROUND ?? '').trim().toLowerCase();
  if (termBg === 'light' || termBg === 'dark') return termBg;

  const colorfgbg = env.COLORFGBG;
  if (typeof colorfgbg === 'string' && colorfgbg.length > 0) {
    const parts = colorfgbg.split(';');
    const bg = Number.parseInt(parts[parts.length - 1] ?? '', 10);
    if (Number.isFinite(bg)) {
      // 0-6 are the dark ANSI colors, 7 is light grey, 8 is bright black,
      // 9-15 are the bright (light) colors.
      if (bg === 7 || bg >= 9) return 'light';
      return 'dark';
    }
  }

  return 'dark';
}

// ---------------------------------------------------------------------------
// Custom theme files (JSON / JSONC)
// ---------------------------------------------------------------------------

/** Strip `//` and block comments plus trailing commas from JSONC text. */
export function stripJsonComments(input: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let quote = '';
  let escaped = false;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Drop trailing commas before `}` or `]`.
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'dark' || v === 'light' || v === 'high-contrast';
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return resolve(homedir(), p.slice(2));
  return p;
}

function looksLikePath(s: string): boolean {
  if (s.startsWith('~')) return true;
  if (isAbsolute(s)) return true;
  if (s.includes('/') || s.includes('\\')) return true;
  const ext = extname(s).toLowerCase();
  return ext === '.json' || ext === '.jsonc';
}

export interface ParseThemeOptions {
  /** Base theme used for keys the file does not define. */
  base?: Theme;
  /** Name to use when the file does not declare one. */
  fallbackName?: string;
}

/**
 * Turn parsed JSON (or a JSON string) into a complete `Theme`.
 * Unknown color keys are ignored; invalid color values fall back to the base.
 */
export function parseTheme(input: unknown, opts: ParseThemeOptions = {}): Theme {
  let raw: unknown = input;
  if (typeof input === 'string') {
    raw = JSON.parse(stripJsonComments(input));
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('theme: expected a JSON object');
  }

  const obj = raw as Record<string, unknown>;
  const declaredMode = isThemeMode(obj.mode) ? obj.mode : undefined;

  // Resolve the base theme: explicit `extends` wins, then declared mode.
  let base: Theme | undefined;
  const extendsSpec = typeof obj.extends === 'string' ? obj.extends.trim() : '';
  if (extendsSpec) {
    const fromName = builtinByName(extendsSpec);
    if (fromName) base = fromName;
    else if (looksLikePath(extendsSpec)) {
      try {
        base = loadTheme(extendsSpec);
      } catch {
        base = undefined;
      }
    }
  }
  if (!base) base = opts.base ?? builtinForMode(declaredMode ?? 'dark');

  // Colors may be nested under `colors` or written flat at the top level.
  const colorSource: Record<string, unknown> =
    obj.colors !== null && typeof obj.colors === 'object' && !Array.isArray(obj.colors)
      ? (obj.colors as Record<string, unknown>)
      : obj;

  const colors: Record<string, string> = { ...base.colors };
  for (const [key, value] of Object.entries(colorSource)) {
    if (!COLOR_KEY_SET.has(key)) continue;
    if (!isValidColor(value)) continue;
    colors[key] = value;
  }

  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0
      ? obj.name.trim()
      : (opts.fallbackName ?? base.name);

  return { name, mode: declaredMode ?? base.mode, colors };
}

function readThemeFile(path: string): Theme {
  const text = readFileSync(path, 'utf8');
  const fallbackName = basename(path, extname(path)) || 'custom';
  return parseTheme(text, { fallbackName });
}

// ---------------------------------------------------------------------------
// Public loader
// ---------------------------------------------------------------------------

/**
 * Resolve a theme by built-in name, alias, `auto`/`system`, or file path.
 *
 * Never throws for unknown names: an unrecognised name resolves to the default
 * dark theme. A path that exists but contains invalid JSON also falls back to
 * the default theme, so a broken config can never prevent the TUI from booting.
 */
export function loadTheme(nameOrPath: string, systemDark?: boolean): Theme {
  const spec = (nameOrPath ?? '').trim();
  const lower = spec.toLowerCase();

  if (AUTO_NAMES.has(lower)) {
    const dark = systemDark ?? detectSystemMode() === 'dark';
    return cloneTheme(dark ? DARK : LIGHT);
  }

  const builtin = builtinByName(spec);
  if (builtin) return cloneTheme(builtin);

  if (looksLikePath(spec)) {
    const path = expandHome(spec);
    try {
      return readThemeFile(path);
    } catch {
      return defaultTheme();
    }
  }

  return defaultTheme();
}

/** Names of every built-in theme, for the theme picker. */
export function listThemeNames(): string[] {
  return BUILTIN_THEMES.map((t) => t.name);
}

/** The built-in theme named by the user's `theme` setting; `argonaut-dark` when unknown. */
export function themeFor(name?: string): Theme {
  const hit = BUILTIN_THEMES.find((t) => name !== undefined && (t.name === name || t.name === `argonaut-${name}`));
  return hit ?? BUILTIN_THEMES[0]!;
}
