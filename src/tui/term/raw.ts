/**
 * Raw terminal handling for the Argonaut TUI.
 *
 * `RawTerm` owns the low-level tty contract: switching the input into raw
 * mode, entering the alternate screen, enabling bracketed paste + mouse
 * reporting, forwarding resize/data events, and restoring everything on
 * `exit()` (or, as a safety net, when the process exits).
 *
 * The class deliberately works with any `NodeJS.ReadStream` /
 * `NodeJS.WriteStream` pair so it can be driven by piped streams in tests.
 * Escape sequences are only emitted when the corresponding stream is a tty,
 * which keeps piped output clean.
 */

export interface TermSize {
  cols: number;
  rows: number;
}

/** Enter the alternate screen buffer. */
const ALT_SCREEN_ON = '\x1b[?1049h';
/** Leave the alternate screen buffer (restores the previous contents). */
const ALT_SCREEN_OFF = '\x1b[?1049l';

/** Bracketed paste: terminals wrap pasted text in ESC[200~ … ESC[201~. */
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';

/**
 * Mouse reporting: 1000 = press/release, 1002 = button-event tracking (drag),
 * 1006 = SGR extended coordinates (needed for columns > 223).
 */
const MOUSE_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

type DataListener = (data: Uint8Array) => void;
type ResizeListener = (size: TermSize) => void;

interface RawCapableInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

interface SizedOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

export class RawTerm {
  private readonly input: NodeJS.ReadStream;
  private readonly output: NodeJS.WriteStream;

  private entered = false;
  private inputAttached = false;
  private exitHandler: (() => void) | null = null;

  private readonly dataListeners = new Set<DataListener>();
  private readonly resizeListeners = new Set<ResizeListener>();

  constructor(input?: NodeJS.ReadStream, output?: NodeJS.WriteStream) {
    this.input = input ?? process.stdin;
    this.output = output ?? process.stdout;
  }

  /** Enter raw mode + alternate screen. Idempotent. */
  async enter(): Promise<void> {
    if (this.entered) return;
    this.entered = true;

    this.setRawMode(true);

    if (this.outputIsTty()) {
      this.output.write(ALT_SCREEN_ON + BRACKETED_PASTE_ON + MOUSE_ON);
    }

    this.registerExitHandler();
  }

  /** Restore the terminal. Idempotent; safe to call before `enter()`. */
  async exit(): Promise<void> {
    if (!this.entered) {
      this.unregisterExitHandler();
      return;
    }
    this.entered = false;

    if (this.outputIsTty()) {
      this.output.write(MOUSE_OFF + BRACKETED_PASTE_OFF + ALT_SCREEN_OFF);
    }

    this.setRawMode(false);
    this.unregisterExitHandler();
  }

  /** Current terminal size, falling back to env vars and then 80x24. */
  size(): TermSize {
    const out = this.output as unknown as SizedOutput;
    const cols =
      positiveInt(out.columns) ?? positiveInt(process.env.COLUMNS) ?? DEFAULT_COLS;
    const rows =
      positiveInt(out.rows) ?? positiveInt(process.env.LINES) ?? DEFAULT_ROWS;
    return { cols, rows };
  }

  /** Subscribe to resize events. Returns an unsubscribe function. */
  onResize(fn: ResizeListener): () => void {
    this.resizeListeners.add(fn);
    this.attachResize();
    return () => {
      if (this.resizeListeners.delete(fn)) this.detachResizeIfIdle();
    };
  }

  /** Subscribe to raw input bytes. Returns an unsubscribe function. */
  onData(fn: DataListener): () => void {
    this.dataListeners.add(fn);
    this.attachInput();
    return () => {
      if (this.dataListeners.delete(fn)) this.detachInputIfIdle();
    };
  }

  /** Write a string straight to the output stream. */
  write(s: string): void {
    this.output.write(s);
  }

  /** True when both input and output are attached to a terminal. */
  isTty(): boolean {
    return this.inputIsTty() && this.outputIsTty();
  }

  // ---------------------------------------------------------------------------
  // internals
  // ---------------------------------------------------------------------------

  private inputIsTty(): boolean {
    return (this.input as unknown as RawCapableInput).isTTY === true;
  }

  private outputIsTty(): boolean {
    return (this.output as unknown as SizedOutput).isTTY === true;
  }

  private setRawMode(enabled: boolean): void {
    const input = this.input as unknown as RawCapableInput;
    if (typeof input.setRawMode !== 'function') return;
    try {
      input.setRawMode(enabled);
    } catch {
      // Some stream implementations throw when raw mode is unsupported
      // (e.g. a tty that has already been closed). Nothing to restore.
    }
  }

  private readonly handleData = (chunk: string | Uint8Array): void => {
    const bytes = toBytes(chunk);
    if (bytes === null) return;
    for (const listener of [...this.dataListeners]) {
      listener(bytes);
    }
  };

  private readonly handleResize = (): void => {
    const size = this.size();
    for (const listener of [...this.resizeListeners]) {
      listener(size);
    }
  };

  private attachInput(): void {
    if (this.inputAttached) return;
    this.inputAttached = true;
    this.input.on('data', this.handleData);
    // The first-task menu leaves stdin paused, and a paused stream ignores new listeners.
    this.input.resume();
  }

  private detachInputIfIdle(): void {
    if (!this.inputAttached || this.dataListeners.size > 0) return;
    this.inputAttached = false;
    this.input.removeListener('data', this.handleData);
  }

  private attachResize(): void {
    if (this.resizeListeners.size === 0) return;
    // `resize` is emitted by tty.WriteStream; guard against duplicates by
    // checking whether our handler is already registered.
    const listeners = this.output.listeners('resize');
    if (!listeners.includes(this.handleResize)) {
      this.output.on('resize', this.handleResize);
    }
  }

  private detachResizeIfIdle(): void {
    if (this.resizeListeners.size > 0) return;
    this.output.removeListener('resize', this.handleResize);
  }

  private registerExitHandler(): void {
    if (this.exitHandler) return;
    const handler = (): void => {
      this.restoreSync();
    };
    this.exitHandler = handler;
    process.once('exit', handler);
  }

  private unregisterExitHandler(): void {
    const handler = this.exitHandler;
    if (!handler) return;
    this.exitHandler = null;
    process.removeListener('exit', handler);
  }

  /**
   * Synchronous restore used from the `process.on('exit')` hook, where async
   * work is not possible. Writes the restore sequences directly.
   */
  private restoreSync(): void {
    if (!this.entered) return;
    this.entered = false;
    if (this.outputIsTty()) {
      this.output.write(MOUSE_OFF + BRACKETED_PASTE_OFF + ALT_SCREEN_OFF);
    }
    this.setRawMode(false);
  }
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed;
  }
  return null;
}

function toBytes(chunk: string | Uint8Array): Uint8Array | null {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  return null;
}
