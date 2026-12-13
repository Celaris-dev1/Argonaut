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
 * Dispatch table (contract §0 / §8, updated for wave 2):
 *   (bare)              -> tui (src/tui/main.ts openTui)
 *   tui                 -> tui (src/tui/main.ts openTui)
 *   run | -p            -> headless-run (src/cli/run.ts)
 *   auth                -> auth-cmd (src/cli/auth.ts)
 *   debug paths         -> paths (src/lib/paths.ts)
 *   doctor              -> doctor (src/cli/doctor.ts)
 *   --help | -h         -> usage text, exit 0
 *   --version | -V      -> version string, exit 0
 *   anything else       -> exit 1 with "not implemented"
 *
 * Sibling modules are resolved lazily so the scaffold is runnable (and testable)
 * even while other modules are still being written in parallel. When a module is
 * present it is used verbatim; otherwise a minimal contract-shaped fallback keeps
 * the dispatch table honest.
 */

import { resolvePaths, ensureDirs, type ArgoPaths } from './lib/paths.ts';

import { VERSION } from './lib/version.ts';

/** Single source of truth for the Argonaut version (matches package.json). */
export { VERSION };

/** Exit codes per contract §8. */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  denied: 3,
  interrupted: 143,
} as const;

/** Subcommands that are recognised but not implemented yet. */
const NOT_IMPLEMENTED = new Set(['mcp', 'update', 'uninstall', 'serve']);

/* ------------------------------------------------------------------ */
/* lazy module resolution                                              */
/* ------------------------------------------------------------------ */

/**
 * Import a sibling module by a *variable* specifier. Using a variable keeps the
 * type-checker from hard-failing when the module has not been written yet, and
 * lets us fall back gracefully at runtime.
 */
async function tryImport(load: () => Promise<any>): Promise<any | null> {
  try {
    return await load();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* CliArgs fallback                                                    */
/* ------------------------------------------------------------------ */

export interface CliFlags {
  model?: string;
  agent?: string;
  mode?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  tools?: string[];
  addDir?: string[];
  settings?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  outputFormat?: 'text' | 'json' | 'stream-json';
  inputFormat?: 'stream-json';
  includePartialMessages?: boolean;
  continueSession?: boolean;
  resume?: string;
  forkSession?: string;
  sessionId?: string;
  name?: string;
  noSessionPersistence?: boolean;
  fallbackModel?: string;
  print?: boolean;
  verbose?: boolean;
  debug?: string;
  bare?: boolean;
  help?: boolean;
  version?: boolean;
  [k: string]: unknown;
}

export interface CliArgs {
  command?: string;
  prompt?: string;
  flags: CliFlags;
}

/**
 * Minimal argv parser used only when `src/cli/args.ts` is unavailable. It covers
 * the subset the scaffold dispatch needs; the real parser is authoritative.
 */
export function fallbackParseArgs(argv: string[]): CliArgs {
  const flags: CliFlags = {};
  let command: string | undefined;
  let prompt: string | undefined;

  const takeValue = (i: number): [string | undefined, number] => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('-')) return [undefined, i];
    return [next, i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case '-p':
      case '--print': {
        flags.print = true;
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          prompt = v;
          i = ni;
        }
        break;
      }
      case '-c':
      case '--continue':
        flags.continueSession = true;
        break;
      case '-r':
      case '--resume': {
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          flags.resume = v;
          i = ni;
        }
        break;
      }
      case '--model': {
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          flags.model = v;
          i = ni;
        }
        break;
      }
      case '--agent': {
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          flags.agent = v;
          i = ni;
        }
        break;
      }
      case '--mode': {
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          flags.mode = v;
          i = ni;
        }
        break;
      }
      case '--output-format': {
        const [v, ni] = takeValue(i);
        if (v === 'text' || v === 'json' || v === 'stream-json') {
          flags.outputFormat = v;
          i = ni;
        }
        break;
      }
      case '--bare':
        flags.bare = true;
        break;
      case '--verbose':
        flags.verbose = true;
        break;
      case '-h':
      case '--help':
        flags.help = true;
        break;
      case '-V':
      case '--version':
        flags.version = true;
        break;
      case '--debug': {
        const [v, ni] = takeValue(i);
        if (v !== undefined) {
          flags.debug = v;
          i = ni;
        }
        break;
      }
      default:
        if (arg.startsWith('-')) break;
        if (command === undefined) command = arg;
        else if (prompt === undefined) prompt = arg;
        break;
    }
  }

  return { command, prompt, flags };
}

/* ------------------------------------------------------------------ */
/* help / version                                                      */
/* ------------------------------------------------------------------ */

export const USAGE = `argonaut ${VERSION} — a terminal coding agent

Usage:
  argonaut                    open the interactive TUI
  argonaut run "prompt"       headless run (also: argonaut -p "prompt")
  argonaut login              sign in to Argo (the default provider)
  argonaut logout             sign out of Argo
  argonaut whoami             show the Argo plan and limits
  argonaut auth <sub>         manage provider credentials
  argonaut doctor             check the local installation
  argonaut skills <sub>       list/add/new/remove drop-in skills
  argonaut goal [objective]   persistent goal: status|pause|resume|clear, or set one
  argonaut cloud ["task"]     hand task + diff to your Argo bot (--dry-run to preview)
  argonaut import [--dry-run] import Claude Code / Codex setup (no secrets)
  argonaut usage              plan + daily limits (alias: whoami)
  argonaut debug paths [k]    print resolved data/config/cache/log/db paths

Options:
  -p, --print                 headless mode (print result and exit)
  -m, --model <spec>          model override
      --agent <name>          agent override
      --mode <mode>           permission mode (ask|accept-edits|plan|dont-ask|yolo)
  -c, --continue              continue the most recent session
  -r, --resume <id>           resume a specific session
      --output-format <fmt>   text | json | stream-json
  -h, --help                  show this help
  -V, --version               show version
`;

/* ------------------------------------------------------------------ */
/* path formatting                                                     */
/* ------------------------------------------------------------------ */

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
export async function openStore(paths: ArgoPaths): Promise<{ db: any; store: any }> {
  await ensureDirs(paths);
  const dbMod = await tryImport(() => import('./storage/db.ts'));
  const sessMod = await tryImport(() => import('./storage/sessions.ts'));
  if (!dbMod?.Db || !sessMod?.SessionStore) {
    throw new Error('storage modules unavailable');
  }
  const db = new dbMod.Db(paths.db);
  db.migrate();
  return { db, store: new sessMod.SessionStore(db) };
}

/* ------------------------------------------------------------------ */
/* debug paths                                                         */
/* ------------------------------------------------------------------ */

/**
 * Handle `debug paths [field]`. Returns the process exit code.
 */
export async function debugPaths(
  rest: string[],
  env: NodeJS.ProcessEnv = process.env,
  out: (s: string) => void = (s) => process.stdout.write(s),
  err: (s: string) => void = (s) => process.stderr.write(s),
): Promise<number> {
  const paths = resolvePaths(env);
  const field = rest[0];
  try {
    out(formatPaths(paths, field) + '\n');
  } catch (e) {
    err(`${(e as Error).message}\n`);
    return EXIT.usage;
  }
  return EXIT.ok;
}

/* ------------------------------------------------------------------ */
/* main dispatch                                                       */
/* ------------------------------------------------------------------ */

export interface MainIO {
  out?: (s: string) => void;
  err?: (s: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Test seam: whether stdin/stdout are an interactive terminal. */
  interactive?: boolean;
  /** Test seams for the first-run Argo sign-in gate. */
  effectiveModel?: () => Promise<string | undefined>;
  signedIn?: () => Promise<boolean>;
  login?: () => Promise<number>;
  /**
   * Test seam: override the TUI entry point. When supplied, bare invocations
   * and `argonaut tui` call this instead of importing src/tui/main.ts.
   */
  tui?: (opts: { cwd: string; argv: string[]; initialPrompt?: string }) => Promise<number>;
  /** Test seam for the first-task menu; production uses src/cli/first-task.ts. */
  firstTask?: () => Promise<string | undefined>;
}


/**
 * First-run gate: Argonaut's free hosted models need a free Argo account, so
 * an interactive first run with an Argo model (the default) signs in before
 * opening the TUI or running a prompt — instead of landing in a UI that only
 * errors on the first message. Bring-your-own-key models skip the gate, as
 * do non-interactive runs (CI/headless), which keep the provider's own
 * "run `argonaut login`" error.
 */
/** The model this run would use, or undefined for BYO-credential setups. */
export async function resolveEffectiveModel(
  args: CliArgs,
  io: MainIO,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string | undefined> {
  if (io.effectiveModel) return io.effectiveModel();
  if (args.flags.model) return args.flags.model;
  const loaderMod = await tryImport(() => import('./config/loader.ts'));
  const argoMod = await tryImport(() => import('./providers/argo.ts'));
  const keychainMod = await tryImport(() => import('./core/keychain.ts'));
  if (!loaderMod?.loadConfig || !argoMod?.defaultModelSpec || !keychainMod?.getKeychain) {
    return undefined;
  }
  const loaded = await loaderMod.loadConfig({ cwd, env });
  return (
    loaded.config.model ??
    (await argoMod.defaultModelSpec(loaded, keychainMod.getKeychain(env), env))
  );
}

export async function ensureFirstRunLogin(
  args: CliArgs,
  io: MainIO,
  out: (s: string) => void,
  err: (s: string) => void,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  const interactive =
    io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (!interactive) return EXIT.ok;

  let model: string | undefined;
  try {
    model = await resolveEffectiveModel(args, io, env, cwd);
  } catch {
    return EXIT.ok; // config errors surface in the TUI/run path itself
  }
  // No model means a BYO provider credential is configured; a non-Argo model
  // needs no Argo account either.
  if (!model || !model.startsWith('argo/')) return EXIT.ok;

  let signedIn = false;
  try {
    if (io.signedIn) {
      signedIn = await io.signedIn();
    } else {
      const argoMod = await tryImport(() => import('./providers/argo.ts'));
      const keychainMod = await tryImport(() => import('./core/keychain.ts'));
      if (argoMod?.loadSignIn && keychainMod?.getKeychain) {
        const signIn = await argoMod.loadSignIn(keychainMod.getKeychain(env));
        signedIn =
          signIn !== null && (signIn.expiresAt === null || signIn.expiresAt > Date.now());
      }
    }
  } catch {
    signedIn = false;
  }
  if (signedIn) return EXIT.ok;

  out(
    'Welcome to Argonaut — the free models need a free Argo account.\n' +
      'Sign in to continue (opens your browser):\n',
  );
  let code: number;
  if (io.login) {
    code = await io.login();
  } else {
    const loginMod = await tryImport(() => import('./cli/login.ts'));
    if (!loginMod?.loginMain) {
      err('login: not available\n');
      return EXIT.error;
    }
    code = await loginMod.loginMain('login', { env, io: { out, err } });
  }
  if (code !== EXIT.ok) {
    err('Sign-in is required for the free Argo models. Run `argonaut login` to try again.\n');
    return code;
  }
  return EXIT.ok;
}

/**
 * Main dispatch. Kept separate from the top-level invocation so tests can call
 * it directly without spawning a process.
 */
export async function main(argv: string[], io: MainIO = {}): Promise<number> {
  const out = io.out ?? ((s: string) => process.stdout.write(s));
  const err = io.err ?? ((s: string) => process.stderr.write(s));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();

  // --help / --version are handled before any parsing or wiring so they work
  // even in a broken environment (contract: args + cli wiring fix).
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return EXIT.ok;
  }
  if (argv.includes('--version') || argv.includes('-V')) {
    out(`${VERSION}\n`);
    return EXIT.ok;
  }

  // v0.2 commands parse their own flags, dispatch before general parser.
  if (argv[0] === 'goal' || argv[0] === 'cloud' || argv[0] === 'import' || argv[0] === 'usage') {
    if (argv[0] === 'usage') {
      const loginMod = await tryImport(() => import('./cli/login.ts'));
      if (!loginMod?.loginMain) { err('usage: not available\n'); return EXIT.error; }
      return loginMod.loginMain('whoami', { env, io: { out, err } });
    }
    if (argv[0] === 'cloud') {
      const m = await tryImport(() => import('./cli/cloud.ts'));
      if (!m?.cloudMain) { err('cloud: module unavailable\n'); return EXIT.error; }
      return m.cloudMain(argv.slice(1), { cwd, env, out, err });
    }
    if (argv[0] === 'import') {
      const m = await tryImport(() => import('./cli/import.ts'));
      if (!m?.importMain) { err('import: module unavailable\n'); return EXIT.error; }
      return m.importMain(argv.slice(1), { cwd, env, out, err });
    }
    const g = await tryImport(() => import('./core/goal.ts'));
    if (!g?.parseGoalCommand) { err('goal: module unavailable\n'); return EXIT.error; }
    const cmd = g.parseGoalCommand(argv.slice(1));
    const existing = g.loadGoal(cwd);
    if (cmd.kind === 'status') { out(g.formatGoalStatus(existing) + '\n'); return EXIT.ok; }
    if (cmd.kind === 'clear') { out(g.clearGoal(cwd) ? 'Goal cleared.\n' : 'No goal to clear.\n'); return EXIT.ok; }
    if (cmd.kind === 'pause' || cmd.kind === 'resume') {
      if (!existing) { err('No goal set. Run: argonaut goal "<objective>"\n'); return EXIT.error; }
      const next = cmd.kind === 'pause' ? g.pauseGoal(existing) : g.resumeGoal(existing);
      g.saveGoal(cwd, next); out(g.formatGoalStatus(next) + '\n'); return EXIT.ok;
    }
    const goal = g.createGoal(cmd.objective, { verifyCommand: g.detectVerifyCommand(cwd) ?? undefined });
    g.saveGoal(cwd, goal);
    out(g.formatGoalStatus(goal) + '\n\nRun `argonaut` and type /goal to start, or: argonaut -p "$(cat .argonaut/goal.json)"\n');
    return EXIT.ok;
  }

  // `skills` parses its own flags (--force, --user, github: sources), so it
  // is dispatched before the general argv parser sees it.
  if (argv[0] === 'skills') {
    const skillsMod = await tryImport(() => import('./cli/skills.ts'));
    if (!skillsMod?.skillsMain) {
      err('skills: module unavailable\n');
      return EXIT.error;
    }
    return skillsMod.skillsMain(argv.slice(1), { cwd, env, out, err });
  }

  const argsMod = await tryImport(() => import('./cli/args.ts'));
  let args: CliArgs;
  try {
    args = argsMod?.parseArgs ? argsMod.parseArgs(argv) : fallbackParseArgs(argv);
  } catch (e) {
    err(`${(e as Error).message}\n`);
    return EXIT.usage;
  }

  // A bare positional that is not a known subcommand is an unknown command, not
  // a prompt: the contract only treats `run` / `-p` as prompt-bearing. The real
  // parser folds such a token into `prompt`, so recover it here.
  const barePositional =
    args.command === undefined && !args.flags.print ? args.prompt : undefined;
  const command =
    args.command ?? (args.flags.print ? 'run' : barePositional);

  // `debug paths` is handled before any config/storage wiring so it works even
  // in a broken environment.
  if (command === 'debug') {
    const rest = argv.filter((a) => !a.startsWith('-') && a !== 'debug');
    if (rest[0] === 'paths') {
      return debugPaths(rest.slice(1), env, out, err);
    }
    err(`unknown debug target: ${rest[0] ?? '(none)'}\n`);
    return EXIT.usage;
  }

  if (command === 'run' || args.flags.print || command === undefined || command === 'tui') {
    const gate = await ensureFirstRunLogin(args, io, out, err, env, cwd);
    if (gate !== EXIT.ok) return gate;
  }

  if (command === 'run' || args.flags.print) {
    const runMod = await tryImport(() => import('./cli/run.ts'));
    if (!runMod?.headlessMain) {
      err('run: headless-run module unavailable\n');
      return EXIT.error;
    }
    return runMod.headlessMain(args);
  }

  // Bare `argonaut` (no command, no -p) and the explicit `tui` subcommand both
  // open the interactive TUI (wave 2).
  if (command === undefined || command === 'tui') {
    // First-task menu: once per install, interactive fresh sessions only.
    // Production path only (io.tui seam skips it unless firstTask is injected).
    let initialPrompt: string | undefined;
    const freshSession =
      !args.flags.sessionId && !args.flags.continueSession && !args.flags.resume;
    const interactive =
      io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
    if (freshSession && interactive && (io.firstTask || !io.tui)) {
      try {
        if (io.firstTask) {
          initialPrompt = await io.firstTask();
        } else {
          // Argo-model runs only: BYO-key setups already have a workflow.
          const model = await resolveEffectiveModel(args, io, env, cwd).catch(
            () => undefined,
          );
          if (model?.startsWith('argo/')) {
            const ftMod = await tryImport(() => import('./cli/first-task.ts'));
            initialPrompt = await ftMod?.maybeFirstTask({ cwd, env, out });
          }
        }
      } catch {
        initialPrompt = undefined;
      }
    }
    if (io.tui) {
      return io.tui({ cwd, argv, initialPrompt });
    }
    const tuiMod = await tryImport(() => import('./tui/main.ts'));
    if (!tuiMod?.openTui) {
      err('tui: module unavailable\n');
      return EXIT.error;
    }
    return tuiMod.openTui({
      cwd,
      sessionId: args.flags.sessionId,
      continueLast: args.flags.continueSession === true,
      model: args.flags.model,
      agent: args.flags.agent,
      mode: args.flags.mode,
      initialPrompt,
      stderr: { write: (s: string) => err(s) },
    });
  }

  if (command === 'login' || command === 'logout' || command === 'whoami') {
    const loginMod = await tryImport(() => import('./cli/login.ts'));
    if (!loginMod?.loginMain) {
      err(`${command}: not available\n`);
      return EXIT.error;
    }
    return loginMod.loginMain(command, { env, io: { out, err } });
  }

  if (command === 'auth') {
    const authMod = await tryImport(() => import('./cli/auth.ts'));
    if (!authMod?.authMain) {
      err('auth: not implemented\n');
      return EXIT.error;
    }
    const rest = argv.filter((a) => !a.startsWith('-') && a !== 'auth');
    const sub = (rest[0] ?? 'list') as 'login' | 'logout' | 'list';
    return authMod.authMain(sub, rest[1]);
  }

  if (command === 'doctor') {
    const loaderMod = await tryImport(() => import('./config/loader.ts'));
    const doctorMod = await tryImport(() => import('./cli/doctor.ts'));
    if (!loaderMod?.loadConfig || !doctorMod?.doctor) {
      err('doctor: modules unavailable\n');
      return EXIT.error;
    }
    const loaded = await loaderMod.loadConfig({ cwd, env });
    const results: Array<{ check: string; ok: boolean; detail?: string }> =
      await doctorMod.doctor(loaded);
    for (const r of results) {
      const mark = r.ok ? 'ok  ' : 'FAIL';
      out(`${mark} ${r.check}${r.detail ? ` — ${r.detail}` : ''}\n`);
    }
    return results.every((r) => r.ok) ? EXIT.ok : EXIT.error;
  }

  if (command && NOT_IMPLEMENTED.has(command)) {
    err(`${command}: not implemented\n`);
    return EXIT.error;
  }

  err(`${command}: not implemented\n`);
  return EXIT.error;
}

// Only run when executed directly (not when imported by tests).
if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      process.stderr.write(`argonaut: ${(e as Error)?.message ?? String(e)}\n`);
      process.exitCode = EXIT.error;
    });
}
