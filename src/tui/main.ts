/**
 * tui-main — the `openTui` entry point for the interactive terminal UI.
 *
 * Responsibilities (wave 2, §6/§7/§8):
 *  - Build the terminal capability descriptor, the raw terminal, the TUI config
 *    and the in-process client, then hand them to `App` and run the frame loop.
 *  - Honour the session flags: `--resume <id>`, `-c/--continue`,
 *    `--session-id <id>`, `--fork-session <id>` and `--name <title>`.
 *  - Fail loudly (and usefully) when stdout is not a TTY, pointing the user at
 *    the headless `argonaut run -p "..."` path.
 *
 * Sibling TUI modules are resolved lazily so this entry is runnable (and
 * testable) even while the rest of the wave-2 tree is still being written in
 * parallel. When a module is present it is used verbatim; otherwise a minimal
 * contract-shaped fallback keeps the entry honest. Tests inject `term`, `caps`,
 * `tui` and `client` directly, so no real terminal is ever touched.
 */

import { isPermissionMode, type PermissionMode } from '../core/types.ts';

/** Exit codes per contract §8. */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  denied: 3,
  interrupted: 143,
} as const;

/* ------------------------------------------------------------------ */
/* Structural shapes (kept local so missing modules never break types) */
/* ------------------------------------------------------------------ */

export interface TermSize {
  cols: number;
  rows: number;
}

/** Structural mirror of `RawTerm` (src/tui/term/raw.ts). */
export interface TuiTermLike {
  enter(): Promise<void>;
  exit(): Promise<void>;
  size(): TermSize;
  onResize(fn: (s: TermSize) => void): () => void;
  onData(fn: (d: Uint8Array) => void): () => void;
  write(s: string): void;
  isTty(): boolean;
}

/** Structural mirror of `TermCaps` (src/tui/term/caps.ts). */
export interface TermCapsLike {
  trueColor: boolean;
  color256: boolean;
  images: 'kitty' | 'iterm' | 'sixel' | 'none';
  osc8: boolean;
  mouse: boolean;
  screenReader: boolean;
}

/** Structural mirror of `TuiConfig` (src/tui/tuiconfig.ts). */
export interface TuiConfigLike {
  theme?: string;
  keybinds?: Record<string, string | string[]>;
  mouse?: boolean;
  scroll?: { speed: number };
  diffs?: 'unified' | 'split';
  notifications?: boolean;
  sidebar?: boolean;
}

/** The subset of `TuiClient` this entry actually touches. */
export interface TuiClientLike {
  createSession(opts: { agent?: string; model?: string; parentId?: string }): Promise<{ id: string }>;
  resumeSession(id: string): Promise<{ meta: { id: string } }>;
  listSessions(): Promise<Array<{ id: string }>>;
  forkSession(id: string): Promise<{ id: string }>;
  renameSession(id: string, title: string): Promise<void>;
  setModel(spec: string, opts?: { persist?: boolean }): void;
  setAgent(name: string): void;
  setMode(m: PermissionMode): void;
  [k: string]: unknown;
}

/** Structural mirror of `App` (src/tui/app.ts). */
export interface AppLike {
  run(): Promise<number>;
  applyTuiConfig?(cfg: TuiConfigLike): Promise<void>;
  pushComponent?(c: unknown): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

/* ------------------------------------------------------------------ */
/* Options                                                             */
/* ------------------------------------------------------------------ */

export interface OpenTuiOpts {
  cwd: string;
  /** Resume a specific session by id (`--resume` / `--session-id`). */
  sessionId?: string;
  /** Continue the most recent session (`-c` / `--continue`). */
  continueLast?: boolean;
  model?: string;
  agent?: string;
  mode?: PermissionMode;
  /** Fork the given session and open the fork (`--fork-session`). */
  forkSession?: string;
  /** Rename the active session (`--name`). */
  name?: string;
  /** First-task menu pick, submitted as the opening prompt. */
  initialPrompt?: string;

  /* ---- injection seams (tests / embedders) ---- */
  term?: TuiTermLike;
  caps?: TermCapsLike;
  tui?: TuiConfigLike;
  client?: TuiClientLike;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: { write(s: string): unknown };
}

/** Anything that accepts written text (process.stderr or an injected sink). */
type StderrLike = { write(s: string): unknown };

/* ------------------------------------------------------------------ */
/* Lazy module resolution                                              */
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
/* Fallbacks                                                           */
/* ------------------------------------------------------------------ */

const FALLBACK_CAPS: TermCapsLike = {
  trueColor: false,
  color256: false,
  images: 'none',
  osc8: false,
  mouse: false,
  screenReader: false,
};

const FALLBACK_TUI: TuiConfigLike = {};

async function detectCapsSafe(env: NodeJS.ProcessEnv): Promise<TermCapsLike> {
  const mod = await tryImport(() => import('./term/caps.ts'));
  if (typeof mod?.detectCaps === 'function') {
    try {
      return mod.detectCaps(env) as TermCapsLike;
    } catch {
      /* fall through */
    }
  }
  return FALLBACK_CAPS;
}

async function loadTuiConfigSafe(env: NodeJS.ProcessEnv): Promise<TuiConfigLike> {
  const mod = await tryImport(() => import('./tuiconfig.ts'));
  if (typeof mod?.loadTuiConfig === 'function') {
    try {
      return (await mod.loadTuiConfig(env)) as TuiConfigLike;
    } catch {
      /* fall through */
    }
  }
  return FALLBACK_TUI;
}

async function createTerm(
  opts: OpenTuiOpts,
  stderr: StderrLike,
): Promise<TuiTermLike | null> {
  const mod = await tryImport(() => import('./term/raw.ts'));
  if (typeof mod?.RawTerm !== 'function') {
    stderr.write('argonaut: terminal module unavailable\n');
    return null;
  }
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  try {
    return new mod.RawTerm(stdin, stdout) as TuiTermLike;
  } catch (e) {
    stderr.write(`argonaut: failed to open terminal: ${errorMessage(e)}\n`);
    return null;
  }
}

async function createClient(
  opts: OpenTuiOpts,
  stderr: StderrLike,
): Promise<TuiClientLike> {
  const mod = await tryImport(() => import('./client.ts'));
  if (typeof mod?.createLocalClient !== 'function') {
    throw new Error('client module unavailable');
  }
  const createOpts = {
    cwd: opts.cwd,
    sessionId: opts.forkSession ?? opts.sessionId,
    continueLast: opts.continueLast === true,
    env: opts.env,
  };
  void stderr;
  return (await mod.createLocalClient(createOpts)) as TuiClientLike;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function isTty(term: TuiTermLike): boolean {
  if (typeof term.isTty !== 'function') return true;
  try {
    return term.isTty();
  } catch {
    return true;
  }
}

/** The message shown when the interactive UI cannot attach to a terminal. */
export function nonTtyMessage(): string {
  return [
    'argonaut tui: needs an interactive terminal (TTY).',
    'Run headless instead:  argonaut run -p "<prompt>"',
    '',
  ].join('\n');
}

/**
 * Map parsed CLI flags onto `openTui` options. Kept separate so the flag
 * semantics (`-c`, `--resume`, `--session-id`, `--fork-session`, `--name`) are
 * unit-testable without booting a terminal.
 */
export function openTuiOptsFromFlags(
  flags: Record<string, unknown>,
  cwd: string,
): OpenTuiOpts {
  const resume = flags.resume;
  const sessionId =
    typeof flags.sessionId === 'string'
      ? flags.sessionId
      : typeof resume === 'string'
        ? resume
        : undefined;

  const continueLast = flags.continueSession === true || resume === true;

  const mode = typeof flags.mode === 'string' && isPermissionMode(flags.mode)
    ? flags.mode
    : undefined;

  return {
    cwd,
    sessionId,
    continueLast,
    model: typeof flags.model === 'string' ? flags.model : undefined,
    agent: typeof flags.agent === 'string' ? flags.agent : undefined,
    mode,
    forkSession: typeof flags.forkSession === 'string' ? flags.forkSession : undefined,
    name: typeof flags.name === 'string' ? flags.name : undefined,
  };
}

/** Apply model/agent/mode selections to the client, ignoring absent values. */
function applySelections(client: TuiClientLike, opts: OpenTuiOpts): void {
  if (opts.model) client.setModel(opts.model, { persist: false }); // CLI flag: this run only
  if (opts.agent) client.setAgent(opts.agent);
  if (opts.mode) client.setMode(opts.mode);
}

async function firstSessionId(client: TuiClientLike): Promise<string | undefined> {
  try {
    const list = await client.listSessions();
    return Array.isArray(list) && list.length > 0 ? list[0]!.id : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* openTui                                                             */
/* ------------------------------------------------------------------ */

/**
 * Boot the interactive TUI. Resolves to the process exit code.
 */
export async function openTui(opts: OpenTuiOpts): Promise<number> {
  const stderr = opts.stderr ?? process.stderr;
  const env = opts.env ?? process.env;

  const tui = opts.tui ?? (await loadTuiConfigSafe(env));
  const caps = opts.caps ?? (await detectCapsSafe(env));

  const term = opts.term ?? (await createTerm(opts, stderr));
  if (!term) return EXIT.error;

  if (!isTty(term)) {
    stderr.write(nonTtyMessage());
    return EXIT.error;
  }

  let client: TuiClientLike;
  try {
    client = opts.client ?? (await createClient(opts, stderr));
  } catch (e) {
    stderr.write(`argonaut: failed to start session: ${errorMessage(e)}\n`);
    return EXIT.error;
  }

  // Model / agent / mode selections from the command line.
  try {
    applySelections(client, opts);
  } catch (e) {
    stderr.write(`argonaut: invalid selection: ${errorMessage(e)}\n`);
    return EXIT.error;
  }

  // Forking: open the source session, fork it, and prefer the fork as active.
  let activeId = opts.sessionId;
  if (opts.forkSession) {
    try {
      const meta = await client.forkSession(opts.forkSession);
      if (meta && typeof meta.id === 'string') activeId = meta.id;
      const setSession = (client as Record<string, unknown>).setSession;
      if (activeId && typeof setSession === 'function') {
        (setSession as (id: string) => void).call(client, activeId);
      }
    } catch (e) {
      stderr.write(`argonaut: failed to fork session: ${errorMessage(e)}\n`);
      return EXIT.error;
    }
  }

  // Naming: rename whichever session is now active.
  if (opts.name) {
    const id = activeId ?? (await firstSessionId(client));
    if (id) {
      try {
        await client.renameSession(id, opts.name);
      } catch (e) {
        stderr.write(`argonaut: failed to rename session: ${errorMessage(e)}\n`);
      }
    }
  }

  const appMod = await tryImport(() => import('./app.ts'));
  if (typeof appMod?.App !== 'function') {
    stderr.write('argonaut: app module unavailable\n');
    return EXIT.error;
  }

  const app = new appMod.App(client, term, caps, tui) as AppLike;

  // Permission requests from the loop become dialogs; the answers go back to the client.
  const permMod = await tryImport(() => import('./permhandler.ts'));
  const dialogMod = await tryImport(() => import('./dialogs/permission.ts'));
  const questionMod = await tryImport(() => import('./dialogs/question.ts'));
  const bus = (client as { bus?: { on?: unknown } }).bus;
  const bridge =
    permMod?.PermissionBridge && typeof bus?.on === 'function'
      ? new permMod.PermissionBridge({
          bus,
          client,
          app,
          permissionDialog: dialogMod?.PermissionDialog
            ? (req: unknown, onReply: unknown) => new dialogMod.PermissionDialog(req, onReply)
            : undefined,
          questionDialog: questionMod?.QuestionDialog
            ? (req: unknown, cb: unknown) => new questionMod.QuestionDialog(req, cb)
            : undefined,
        })
      : null;
  bridge?.start();

  // Hot reload: a saved tui.jsonc is applied to the running UI.
  const tuiMod = await tryImport(() => import('./tuiconfig.ts'));
  const stopWatch: (() => void) | undefined =
    typeof tuiMod?.watchTuiConfig === 'function' && typeof app.applyTuiConfig === 'function'
      ? tuiMod.watchTuiConfig((cfg: TuiConfigLike) => void app.applyTuiConfig?.(cfg), env)
      : undefined;

  // The screen: timeline, prompt and status bar, connected to a run loop.
  const screenMod = await tryImport(() => import('./screen.ts'));
  const unmount: (() => void) | undefined =
    typeof screenMod?.mountScreen === 'function' && typeof app.pushComponent === 'function'
      ? screenMod.mountScreen(app, client, tui, opts.initialPrompt)
      : undefined;

  let entered = false;
  try {
    if (typeof term.enter === 'function') {
      await term.enter();
      entered = true;
    }
    return await app.run();
  } catch (e) {
    stderr.write(`argonaut: ${errorMessage(e)}\n`);
    return EXIT.error;
  } finally {
    unmount?.();
    stopWatch?.();
    bridge?.stop();
    if (entered && typeof term.exit === 'function') {
      try {
        await term.exit();
      } catch {
        /* restoring the terminal must never mask the real exit code */
      }
    }
  }
}
