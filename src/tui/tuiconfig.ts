// tuiconfig: user settings for the terminal UI, read from <config>/tui.jsonc.
// Unknown keys and wrongly typed values are ignored so one bad entry never
// stops the UI from starting.

import { readFile } from 'node:fs/promises';
import { ArgoError, Codes } from '../core/errors.ts';
import { stripJsonc, tuiConfigPath } from './commands/config.ts';

export interface TuiConfig {
  theme?: string;
  keybinds?: Record<string, string | string[]>;
  mouse?: boolean;
  scroll?: { speed: number };
  diffs?: 'unified' | 'split';
  notifications?: boolean;
  sidebar?: boolean;
}

/** Load the TUI config. A missing file yields defaults; invalid JSONC throws `config.invalid`. */
export async function loadTuiConfig(env: NodeJS.ProcessEnv = process.env): Promise<TuiConfig> {
  const path = tuiConfigPath(env);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch (e) {
    throw new ArgoError(Codes.ConfigInvalid, `tui config is not valid JSON: ${path}`, e);
  }
  return pickTuiConfig(parsed);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keep only the entries that have the documented type. */
function pickTuiConfig(raw: unknown): TuiConfig {
  if (!isObject(raw)) return {};
  const out: TuiConfig = {};
  if (typeof raw.theme === 'string') out.theme = raw.theme;
  if (typeof raw.mouse === 'boolean') out.mouse = raw.mouse;
  if (typeof raw.notifications === 'boolean') out.notifications = raw.notifications;
  if (typeof raw.sidebar === 'boolean') out.sidebar = raw.sidebar;
  if (raw.diffs === 'unified' || raw.diffs === 'split') out.diffs = raw.diffs;
  if (isObject(raw.scroll) && typeof raw.scroll.speed === 'number' && Number.isFinite(raw.scroll.speed)) {
    out.scroll = { speed: raw.scroll.speed };
  }
  if (isObject(raw.keybinds)) {
    const binds: Record<string, string | string[]> = {};
    for (const [action, keys] of Object.entries(raw.keybinds)) {
      if (typeof keys === 'string') binds[action] = keys;
      else if (Array.isArray(keys) && keys.every((k) => typeof k === 'string')) binds[action] = keys;
    }
    out.keybinds = binds;
  }
  return out;
}
