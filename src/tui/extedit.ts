/**
 * extedit — "open the current input in $EDITOR".
 *
 * Bound to Ctrl+X E (leader) and Ctrl+G. The flow is:
 *
 *   1. write the current input buffer to a temp file
 *   2. suspend the TUI (leave the alternate screen / cooked mode)
 *   3. spawn the user's editor on the temp file and wait for it
 *   4. resume the TUI (re-enter the alternate screen / raw mode)
 *   5. read the file back and hand the new text to the caller
 *
 * Everything that touches the outside world (spawning, the terminal, the
 * filesystem root) is injectable so the module is fully offline-testable.
 * The module never imports the renderer or the app: it is a leaf.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* ------------------------------------------------------------------ */
/* Terminal suspension                                                 */
/* ------------------------------------------------------------------ */

/**
 * The minimal slice of `RawTerm` we need. `RawTerm` satisfies this
 * structurally: `exit()` restores the primary screen + cooked mode, `enter()`
 * re-enters the alternate screen + raw mode.
 */
export interface SuspendableTerm {
  enter(): Promise<void>;
  exit(): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Spawning                                                            */
/* ------------------------------------------------------------------ */

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: 'inherit';
  stdout: 'inherit';
  stderr: 'inherit';
}

export interface SpawnResult {
  exitCode: number;
}

export type SpawnFn = (cmd: string[], opts: SpawnOptions) => Promise<SpawnResult>;

/**
 * Default spawner: uses `Bun.spawn` when available (the normal runtime) and
 * falls back to `node:child_process` otherwise. The child inherits the tty so
 * full-screen editors work.
 */
export const defaultSpawn: SpawnFn = async (cmd, opts) => {
  if (typeof Bun !== 'undefined' && typeof Bun.spawn === 'function') {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    const code = await proc.exited;
    return { exitCode: typeof code === 'number' ? code : 0 };
  }

  const { spawn } = await import('node:child_process');
  return await new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      resolve({ exitCode: code ?? (signal ? 1 : 0) });
    });
  });
};

/* ------------------------------------------------------------------ */
/* Editor command resolution                                           */
/* ------------------------------------------------------------------ */

/**
 * Split an editor spec into argv, honouring single quotes, double quotes and
 * backslash escapes. `EDITOR="code --wait"` → `['code', '--wait']`.
 */
export function parseEditorCommand(spec: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let started = false;

  for (const ch of spec) {
    if (escaped) {
      current += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      if (started) {
        out.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }

  if (escaped) current += '\\';
  if (started) out.push(current);
  return out;
}

/**
 * Resolve the editor argv from the environment.
 *
 * Precedence: `ARGONAUT_EDITOR` → `VISUAL` → `EDITOR` → `vi`.
 * Blank values are skipped so `EDITOR=""` does not break the flow.
 */
export function resolveEditor(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [env.ARGONAUT_EDITOR, env.VISUAL, env.EDITOR];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed === '') continue;
    const argv = parseEditorCommand(trimmed);
    if (argv.length > 0) return argv;
  }
  return ['vi'];
}

/**
 * Append the file path to an editor argv. A `{}` or `%s` placeholder is
 * substituted in place; otherwise the path is appended.
 */
export function withFileArg(argv: string[], file: string): string[] {
  let substituted = false;
  const out = argv.map((arg) => {
    if (arg === '{}' || arg === '%s') {
      substituted = true;
      return file;
    }
    return arg;
  });
  if (!substituted) out.push(file);
  return out;
}

/* ------------------------------------------------------------------ */
/* The editor driver                                                   */
/* ------------------------------------------------------------------ */

export interface EditResult {
  /** Text to put back into the input buffer. */
  text: string;
  /** True when the editor saved different content. */
  changed: boolean;
  /** True when the editor exited non-zero (or failed to start). */
  cancelled: boolean;
  /** Process exit code; -1 when the editor could not be started. */
  exitCode: number;
  /** Human-readable failure reason, when any. */
  error?: string;
}

export interface ExternalEditorOptions {
  /** Environment used to resolve the editor and passed to the child. */
  env?: NodeJS.ProcessEnv;
  /** Working directory for the child process. */
  cwd?: string;
  /** Terminal to suspend/resume around the editor. Omit for headless use. */
  term?: SuspendableTerm | null;
  /** Spawn implementation (tests inject a fake). */
  spawn?: SpawnFn;
  /** Root directory for the temp file; defaults to `os.tmpdir()`. */
  tmpRoot?: string;
  /** Explicit editor spec (string or argv); overrides the environment. */
  editor?: string | string[];
  /** Keep the temp directory around (debugging). */
  keepTemp?: boolean;
}

const TEMP_PREFIX = 'argonaut-edit-';
const TEMP_FILE = 'input.md';

export class ExternalEditor {
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly term: SuspendableTerm | null;
  private readonly spawnFn: SpawnFn;
  private readonly tmpRoot: string;
  private readonly explicitEditor: string[] | null;
  private readonly keepTemp: boolean;

  constructor(opts: ExternalEditorOptions = {}) {
    this.env = opts.env ?? process.env;
    this.cwd = opts.cwd ?? process.cwd();
    this.term = opts.term ?? null;
    this.spawnFn = opts.spawn ?? defaultSpawn;
    this.tmpRoot = opts.tmpRoot ?? tmpdir();
    this.keepTemp = opts.keepTemp ?? false;

    if (Array.isArray(opts.editor)) {
      this.explicitEditor = opts.editor.length > 0 ? [...opts.editor] : null;
    } else if (typeof opts.editor === 'string') {
      const argv = parseEditorCommand(opts.editor);
      this.explicitEditor = argv.length > 0 ? argv : null;
    } else {
      this.explicitEditor = null;
    }
  }

  /** The argv that will be spawned (without the file path). */
  command(): string[] {
    return this.explicitEditor ? [...this.explicitEditor] : resolveEditor(this.env);
  }

  /**
   * Open `text` in the editor. Never throws for ordinary editor failures:
   * a non-zero exit yields `cancelled: true` and the original text.
   */
  async edit(text: string): Promise<EditResult> {
    const argv = this.command();
    const dir = await mkdtemp(join(this.tmpRoot, TEMP_PREFIX));
    const file = join(dir, TEMP_FILE);

    try {
      await writeFile(file, text, 'utf8');

      let exitCode = 0;
      let spawnError: string | undefined;

      await this.suspend();
      try {
        const result = await this.spawnFn(withFileArg(argv, file), {
          cwd: this.cwd,
          env: this.env,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
        });
        exitCode = result.exitCode;
      } catch (err) {
        exitCode = -1;
        spawnError = err instanceof Error ? err.message : String(err);
      } finally {
        await this.resume();
      }

      if (spawnError !== undefined) {
        return { text, changed: false, cancelled: true, exitCode, error: spawnError };
      }
      if (exitCode !== 0) {
        return { text, changed: false, cancelled: true, exitCode };
      }

      const raw = await readFile(file, 'utf8');
      const next = normalizeTrailingNewline(text, raw);
      return { text: next, changed: next !== text, cancelled: false, exitCode };
    } finally {
      if (!this.keepTemp) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async suspend(): Promise<void> {
    if (!this.term) return;
    await this.term.exit();
  }

  private async resume(): Promise<void> {
    if (!this.term) return;
    await this.term.enter();
  }
}

/**
 * Editors habitually append a final newline. If the buffer did not end with
 * one and the editor added exactly one, drop it so round-tripping an
 * unchanged buffer reports `changed: false`.
 */
export function normalizeTrailingNewline(original: string, edited: string): string {
  if (original.endsWith('\n')) return edited;
  if (edited.endsWith('\n') && !edited.endsWith('\n\n')) {
    return edited.slice(0, -1);
  }
  return edited;
}

/* ------------------------------------------------------------------ */
/* Keybinding helper                                                   */
/* ------------------------------------------------------------------ */

/** Key ids (see `keyId`) that trigger the external editor. */
export const EXTERNAL_EDITOR_KEYBINDS: readonly string[] = ['ctrl+g', 'ctrl+x e'];

/**
 * Tiny state machine for the two triggers. `ctrl+g` fires immediately;
 * `ctrl+x` arms a leader that fires on the next `e`. Any other key after the
 * leader disarms it. The app feeds composed key ids here before the global
 * keybind map so the leader does not leak into other bindings.
 */
export class ExternalEditorKey {
  private leader = false;

  /** Feed a composed key id; returns true when the editor should open. */
  feed(id: string): boolean {
    const key = id.toLowerCase();

    if (this.leader) {
      this.leader = false;
      return key === 'e' || key === 'shift+e';
    }

    if (key === 'ctrl+x') {
      this.leader = true;
      return false;
    }
    if (key === 'ctrl+g') return true;
    return false;
  }

  /** True while the `ctrl+x` leader is armed. */
  get pending(): boolean {
    return this.leader;
  }

  reset(): void {
    this.leader = false;
  }
}

/* ------------------------------------------------------------------ */
/* Editor-buffer convenience                                           */
/* ------------------------------------------------------------------ */

/** The slice of the input `Editor` this module needs. */
export interface EditableBuffer {
  value(): string;
  setValue(s: string): void;
}

/**
 * Run the external editor against an input buffer and write the result back
 * when it changed. Returns the raw result so callers can toast on cancel.
 */
export async function editEditorBuffer(
  buffer: EditableBuffer,
  opts: ExternalEditorOptions = {},
): Promise<EditResult> {
  const editor = new ExternalEditor(opts);
  const result = await editor.edit(buffer.value());
  if (result.changed) buffer.setValue(result.text);
  return result;
}
