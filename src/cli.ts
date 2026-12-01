#!/usr/bin/env bun
/**
 * Argonaut CLI entry point (module: scaffold).
 *
 * Responsibilities:
 *  - Parse argv into CliArgs (delegated to src/cli/args.ts).
 *  - Dispatch to the correct subsystem per the contract dispatch table.
 *  - Wire the shared infrastructure (Db, SessionStore, registries, config)
 *    for the paths that need it.
 *
 * Dispatch table (contract §0 / §8):
 *   run | -p            -> headless-run (src/cli/run.ts)
 *   auth                -> auth-cmd (src/cli/auth.ts)
 *   debug paths         -> paths (src/lib/paths.ts)
 *   doctor              -> doctor (src/cli/doctor.ts)
 *   anything else       -> exit 1 with "not in wave 1"
 */

import { parseArgs, type CliArgs } from './cli/args.ts';
import { resolvePaths, ensureDirs, type ArgoPaths } from './lib/paths.ts';
import { loadConfig } from './config/loader.ts';
import { Db } from './storage/db.ts';
import { SessionStore } from './storage/sessions.ts';
import { headlessMain } from './cli/run.ts';
import { authMain } from './cli/auth.ts';
import { doctor } from './cli/doctor.ts';

/** Exit codes per contract §8. */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  denied: 3,
  interrupted: 143,
} as const;

/** Subcommands that are recognised but not implemented in wave 1. */
const NOT_IN_WAVE_1 = new Set([
  'mcp',
  'update',
  'uninstall',
  'serve',
  'tui',
]);

/**
 * Print the resolved ArgoPaths. When a single field name is supplied only that
 * value is printed (bare), which is what `argonaut debug paths db` expects.
 */
export function formatPaths(paths: ArgoPaths, field?: string): string {
  if (field) {
    const key = field as keyof ArgoPaths;
    if (!(key in paths)) {
      throw new Error(`unknown path key: ${field}`);
    }
    return paths[key];
  }
  return [
    `data:   ${paths.data}`,
    `config: ${paths.config}`,
    `cache:  ${paths.cache}`,
    `log:    ${paths.log}`,
    `db:     ${paths.db}`,
  ].join('\n');
}

/** Build the shared storage stack for commands that need persistence. */
export async function openStore(paths: ArgoPaths): Promise<{ db: Db; store: SessionStore }> {
  await ensureDirs(paths);
  const db = new Db(paths.db);
  db.migrate();
  return { db, store: new SessionStore(db) };
}

/**
 * Handle `debug paths [field]`. Returns the process exit code.
 */
export async function debugPaths(rest: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paths = resolvePaths(env);
  const field = rest[0];
  try {
    process.stdout.write(formatPaths(paths, field) + '\n');
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return EXIT.usage;
  }
  return EXIT.ok;
}

/**
 * Main dispatch. Kept separate from the top-level invocation so tests can call
 * it directly without spawning a process.
 */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return EXIT.usage;
  }

  const command = args.command ?? (args.flags.print ? 'run' : undefined);

  // `debug paths` is handled before any config/storage wiring so it works even
  // in a broken environment.
  if (command === 'debug') {
    const rest = argv.filter((a) => !a.startsWith('-') && a !== 'debug');
    if (rest[0] === 'paths') {
      return debugPaths(rest.slice(1), env);
    }
    process.stderr.write(`unknown debug target: ${rest[0] ?? '(none)'}\n`);
    return EXIT.usage;
  }

  if (command === 'run' || args.flags.print) {
    return headlessMain(args);
  }

  if (command === 'auth') {
    const rest = argv.filter((a) => !a.startsWith('-') && a !== 'auth');
    const sub = (rest[0] ?? 'list') as 'login' | 'logout' | 'list';
    return authMain(sub, rest[1]);
  }

  if (command === 'doctor') {
    const loaded = await loadConfig({ cwd: process.cwd(), env });
    const results = await doctor(loaded);
    for (const r of results) {
      const mark = r.ok ? 'ok  ' : 'FAIL';
      process.stdout.write(`${mark} ${r.check}${r.detail ? ` — ${r.detail}` : ''}\n`);
    }
    return results.every((r) => r.ok) ? EXIT.ok : EXIT.error;
  }

  if (command && NOT_IN_WAVE_1.has(command)) {
    process.stderr.write(`${command}: not in wave 1\n`);
    return EXIT.error;
  }

  if (!command) {
    process.stderr.write('argonaut: no command given (try `argonaut -p "..."`)\n');
    return EXIT.usage;
  }

  process.stderr.write(`${command}: not in wave 1\n`);
  return EXIT.error;
}

// Only run when executed directly (not when imported by tests).
if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`argonaut: ${(err as Error)?.message ?? String(err)}\n`);
      process.exitCode = EXIT.error;
    });
}
