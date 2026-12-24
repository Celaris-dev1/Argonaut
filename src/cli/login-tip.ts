/**
 * Login tip: after a signed-out person gets a good answer on an Argo model, say
 * once that signing in is free, doubles the daily tokens and is not compulsory.
 * Shown on at most two different days per install, and never once signed in.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Keychain } from '../core/keychain.ts';
import { getKeychain } from '../core/keychain.ts';
import { resolvePaths } from '../lib/paths.ts';
import { loadSignIn } from '../providers/argo.ts';

const MAX_DAYS = 2;

export function loginTipText(command: string): string {
  return `Want double the free tokens? Type ${command}. It's free and not compulsory.`;
}

export interface LoginTipOptions {
  model: string | undefined;
  /** What to type to sign in: `/login` in the app, `argonaut login` in a shell. */
  command: string;
  env?: NodeJS.ProcessEnv;
  keychain?: Keychain;
  now?: () => number;
}

/** The tip to show now, or undefined. Never throws: a tip must not break a run. */
export async function loginTip(opts: LoginTipOptions): Promise<string | undefined> {
  try {
    const env = opts.env ?? process.env;
    if (env.ARGONAUT_NO_LOGIN_TIP === '1' || !opts.model?.startsWith('argo/')) return undefined;
    const { data } = resolvePaths(env);
    const file = join(data, 'login-tip.json');
    const today = new Date((opts.now ?? Date.now)()).toISOString().slice(0, 10);
    const days = shownDays(file);
    if (days.length >= MAX_DAYS || days.includes(today)) return undefined;
    if ((await loadSignIn(opts.keychain ?? getKeychain(env))) !== null) return undefined;
    // Record first: if this fails, stay quiet instead of repeating the tip every turn.
    mkdirSync(data, { recursive: true });
    writeFileSync(file, JSON.stringify({ days: [...days, today] }));
    return loginTipText(opts.command);
  } catch {
    return undefined;
  }
}

function shownDays(file: string): string[] {
  try {
    const { days } = JSON.parse(readFileSync(file, 'utf8')) as { days?: unknown };
    return Array.isArray(days) ? days.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}
