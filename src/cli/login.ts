/**
 * login-cmd — `argonaut login | logout | whoami` for the Argo provider.
 * Login is optional: signed out, Argonaut runs Qwen (10M/day), Sol
 * (5M/day) and Symbiosis v2/Palamedes/Cerberus (free, 10M tokens/day)
 * anonymously; signing in unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models, more models, cloud handoff and priority.
 * `whoami` signed out
 * shows the anon plan instead of an error.
 *
 * `login` runs the device flow: it asks Argo for a code, prints where to enter it
 * (and opens the browser unless ARGONAUT_NO_BROWSER is set), then polls until the
 * user approves, the code expires, or the poll budget runs out. The token is saved
 * in the keychain. Every network call goes through the injected fetch so tests stay
 * offline.
 */
import { spawn } from 'node:child_process';

import type { Keychain } from '../core/keychain.ts';
import { getKeychain } from '../core/keychain.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { resolvePaths } from '../lib/paths.ts';
import {
  argoSite,
  clearSignIn,
  defaultArgoFetch,
  deviceIdFor,
  ARGO_ANON_MODEL_ID,
  fetchAccount,
  loadSignIn,
  pollToken,
  requestDeviceCode,
  saveSignIn,
} from '../providers/argo.ts';
import type { ArgoCall, ArgoFetch } from '../providers/argo.ts';

export type LoginCommand = 'login' | 'logout' | 'whoami';

export interface LoginIO {
  out(line: string): void;
  err(line: string): void;
}

export interface LoginOptions {
  env?: NodeJS.ProcessEnv;
  keychain?: Keychain;
  fetch?: ArgoFetch;
  io?: LoginIO;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Opens the verification page. Failures are ignored. Defaults to the platform opener. */
  openBrowser?: (url: string) => void;
}

/** Upper bound on token polls, a safety valve on top of the code's own expiry. */
const MAX_POLLS = 500;

function defaultOpenBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {
      /* no opener installed: the URL is printed anyway */
    });
    child.unref();
  } catch {
    /* ignore: the URL is printed anyway */
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function login(opts: Required<Pick<LoginOptions, 'io' | 'sleep' | 'now' | 'openBrowser'>> & LoginOptions): Promise<number> {
  const { io, sleep, now } = opts;
  const env = opts.env ?? process.env;
  const keychain = opts.keychain ?? getKeychain(env);
  const call: ArgoCall = {
    site: argoSite(env),
    device: await deviceIdFor(resolvePaths(env).data),
    fetch: opts.fetch ?? defaultArgoFetch,
  };

  let code;
  try {
    code = await requestDeviceCode(call);
  } catch (err) {
    io.err(`argonaut login: ${errorText(err)}\n`);
    return 1;
  }

  io.out(`Open ${code.verifyUrl} and enter the code ${code.userCode}\n`);
  if (env.ARGONAUT_NO_BROWSER === undefined) opts.openBrowser(code.verifyUrl);

  const deadline = now() + code.expiresIn * 1000;
  for (let polls = 0; polls < MAX_POLLS; polls++) {
    if (now() >= deadline) break;
    await sleep(code.interval * 1000);
    let result;
    try {
      result = await pollToken(call, code.deviceCode);
    } catch (err) {
      io.err(`argonaut login: ${errorText(err)}\n`);
      return 1;
    }
    if (result.status === 'pending') continue;
    if (result.status === 'expired') break;
    await saveSignIn(keychain, {
      token: result.token,
      expiresAt: result.expiresAt,
      ...(result.plan === undefined ? {} : { plan: result.plan }),
    });
    io.out('Signed in\n');
    return 0;
  }
  io.err('The sign-in code expired. Run `argonaut login` again.\n');
  return 1;
}

async function logout(keychain: Keychain, io: LoginIO): Promise<number> {
  await clearSignIn(keychain);
  io.out('Signed out — Qwen 10M/day, Sol 5M/day and Symbiosis v2/Palamedes/Cerberus 10M/day keep working with no login\n');
  return 0;
}

function printAccount(io: LoginIO, plan: string, limits: Record<string, unknown>): void {
  io.out(`plan: ${plan}\n`);
  const entries = Object.entries(limits);
  if (entries.length > 0) io.out('limits:\n');
  for (const [name, value] of entries) {
    io.out(`  ${name}: ${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}\n`);
  }
}

/** The anon plan, shown signed out — from the server when it answers, else the known defaults. */
async function whoamiAnon(opts: Required<Pick<LoginOptions, 'io'>> & LoginOptions): Promise<number> {
  const { io } = opts;
  const env = opts.env ?? process.env;
  try {
    const call: ArgoCall = {
      site: argoSite(env),
      device: await deviceIdFor(resolvePaths(env).data),
      fetch: opts.fetch ?? defaultArgoFetch,
    };
    const account = await fetchAccount(call); // no token: anon plan/limits
    printAccount(io, account.plan, account.limits);
  } catch {
    // Server unreachable or anon not live yet: the local anon defaults are
    // still the truth about what signed-out runs get.
    printAccount(io, 'anon (free, no login)', {
      model: ARGO_ANON_MODEL_ID,
      qwen_daily_tokens: 10_000_000,
      sol_daily_tokens: 5_000_000,
      symbiosis_palamedes_cerberus_daily_tokens: 10_000_000,
    });
  }
  io.out('Free no login: Qwen 10M/day, Sol 5M/day, Symbiosis v2/Palamedes/Cerberus free at 10M tokens/day. `argonaut login` unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models, more models, cloud handoff and priority.\n');
  return 0;
}

async function whoami(
  opts: Required<Pick<LoginOptions, 'io'>> & LoginOptions,
  keychain: Keychain,
): Promise<number> {
  const { io } = opts;
  const env = opts.env ?? process.env;
  const stored = await loadSignIn(keychain).catch(() => null);
  if (!stored) return whoamiAnon(opts);
  const call: ArgoCall = {
    site: argoSite(env),
    device: await deviceIdFor(resolvePaths(env).data),
    fetch: opts.fetch ?? defaultArgoFetch,
  };
  try {
    const account = await fetchAccount(call, stored.token);
    printAccount(io, account.plan, account.limits);
    return 0;
  } catch (err) {
    if (err instanceof ArgoError && err.code === Codes.ProviderAuth) {
      // Expired/rejected sign-in: free anon models still work, so show the anon
      // plan (with the reason) instead of failing.
      io.out('Sign-in expired or rejected — showing the free anon plan.\n');
      return whoamiAnon(opts);
    }
    io.err(`argonaut whoami: ${errorText(err)}\n`);
    return 1;
  }
}

/** Run one of the sign-in commands and return its exit code. */
export async function loginMain(command: LoginCommand, opts: LoginOptions = {}): Promise<number> {
  const io: LoginIO = opts.io ?? {
    out: (line) => process.stdout.write(line),
    err: (line) => process.stderr.write(line),
  };
  const env = opts.env ?? process.env;
  const keychain = opts.keychain ?? getKeychain(env);
  switch (command) {
    case 'login':
      return login({
        ...opts,
        io,
        keychain,
        sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        now: opts.now ?? (() => Date.now()),
        openBrowser: opts.openBrowser ?? defaultOpenBrowser,
      });
    case 'logout':
      return logout(keychain, io);
    case 'whoami':
      return whoami({ ...opts, io }, keychain);
  }
}
