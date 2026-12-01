/**
 * Finish notifications for the TUI.
 *
 * When a turn ends while the terminal is *not* focused, the user is probably
 * looking at something else. This module emits a desktop notification (OSC 9 /
 * OSC 777 / OSC 99 depending on the terminal) plus a title change, falling back
 * to a plain bell on terminals that support neither. Everything is gated by the
 * `notifications` flag from `tui.jsonc` (§6).
 *
 * Design notes
 * ------------
 * - No imports from other `src/tui/*` modules: the notifier is wired into
 *   `term-title` semantics (OSC 0/2 title + OSC 9/777/99 + BEL) but owns its own
 *   byte emission so it can be unit-tested before the terminal layer lands.
 * - All I/O goes through an injectable `NotifySink`, so tests never touch a tty.
 * - Time comes from an injectable clock, so throttling is deterministic.
 * - Payloads are sanitised: control characters are stripped and long bodies are
 *   truncated, because a stray `\x1b` in a model-generated summary would
 *   otherwise corrupt the terminal.
 */

import type { EventBus } from '../core/event-bus';

/** Minimal write surface; the real implementation wraps `process.stdout`. */
export interface NotifySink {
  write(s: string): void;
  isTty(): boolean;
}

/** Notification transport selected from the environment. */
export type NotifyProtocol = 'osc9' | 'osc777' | 'osc99' | 'bell';

export interface FinishNotifierOptions {
  /** `tui.jsonc` → `notifications`. Defaults to `true`. */
  enabled?: boolean;
  /** Where escape sequences go. Defaults to `process.stdout`. */
  sink?: NotifySink;
  /** Environment used to pick a protocol. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Title restored when the terminal regains focus. */
  appTitle?: string;
  /** Minimum gap between two notifications, in ms. Defaults to 750. */
  minIntervalMs?: number;
  /** Injectable clock (ms). Defaults to `Date.now`. */
  now?: () => number;
}

export interface TurnEndInfo {
  /** Overrides the tracked focus state for this call. */
  focused?: boolean;
  /** Notification title; defaults to the app title. */
  title?: string;
  /** Notification body; defaults to a generic completion message. */
  summary?: string;
  /** `false` renders an error-flavoured notification. */
  ok?: boolean;
}

const DEFAULT_APP_TITLE = 'Argonaut';
const MAX_TITLE = 64;
const MAX_BODY = 160;
const DEFAULT_MIN_INTERVAL_MS = 750;

/** Default sink: writes straight to stdout, tty-gated. */
export function defaultSink(): NotifySink {
  return {
    write(s: string): void {
      process.stdout.write(s);
    },
    isTty(): boolean {
      return Boolean(process.stdout.isTTY);
    },
  };
}

/**
 * Pick the richest notification protocol the current terminal understands.
 * Order matters: explicit `TERM_PROGRAM` hints win over `TERM` substrings.
 */
export function detectNotifyProtocol(env: NodeJS.ProcessEnv = process.env): NotifyProtocol {
  const program = (env.TERM_PROGRAM ?? '').toLowerCase();
  const term = (env.TERM ?? '').toLowerCase();

  if (env.KITTY_WINDOW_ID) return 'osc99';
  if (program === 'iterm.app' || program === 'wezterm' || program === 'vscode' || program === 'ghostty' || program === 'hyper') {
    return 'osc9';
  }
  if (env.WT_SESSION) return 'osc9';
  if (term.includes('kitty')) return 'osc99';
  if (term.includes('rxvt') || term.includes('urxvt')) return 'osc777';
  return 'bell';
}

/** Strip control characters, collapse whitespace, truncate. */
export function sanitizeText(input: string, max: number): string {
  const cleaned = input
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

/** Encode a notification for a given protocol. Pure; exported for tests. */
export function encodeNotification(protocol: NotifyProtocol, title: string, body: string): string {
  const t = sanitizeText(title, MAX_TITLE);
  const b = sanitizeText(body, MAX_BODY);
  switch (protocol) {
    case 'osc9':
      // iTerm2 / WezTerm / VS Code / Windows Terminal: body only.
      return `\x1b]9;${b}\x07`;
    case 'osc777':
      // rxvt-unicode: notify;title;body.
      return `\x1b]777;notify;${t};${b}\x07`;
    case 'osc99':
      // kitty: two-part notification, title then body.
      return `\x1b]99;i=1:d=0;${t}\x1b\\\x1b]99;i=1:p=body;${b}\x1b\\`;
    case 'bell':
    default:
      return '\x07';
  }
}

/** OSC 2 title sequence. */
export function encodeTitle(title: string): string {
  return `\x1b]2;${sanitizeText(title, MAX_TITLE)}\x07`;
}

/**
 * Tracks focus + turn boundaries and emits finish notifications.
 *
 * Wiring: construct once in `App`, call `setFocused()` from the terminal focus
 * handlers (or `blur()`/`focus()`), and either call `notifyTurnEnd()` from the
 * run loop or `attach(bus)` to derive turn ends from `message.start` /
 * `message.end` events.
 */
export class FinishNotifier {
  private enabled: boolean;
  private readonly sink: NotifySink;
  private readonly env: NodeJS.ProcessEnv;
  private readonly appTitle: string;
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  private focused = true;
  private lastAt = Number.NEGATIVE_INFINITY;
  private titleDirty = false;
  private readonly protocol: NotifyProtocol;

  /** messageId → role, so `message.end` can tell assistant turns from user ones. */
  private readonly roles = new Map<string, string>();
  private readonly detachers: Array<() => void> = [];

  constructor(opts: FinishNotifierOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.sink = opts.sink ?? defaultSink();
    this.env = opts.env ?? process.env;
    this.appTitle = opts.appTitle ?? DEFAULT_APP_TITLE;
    this.minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
    this.protocol = detectNotifyProtocol(this.env);
  }

  /** Protocol chosen at construction time (useful for diagnostics/tests). */
  protocolName(): NotifyProtocol {
    return this.protocol;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(value: boolean): void {
    this.enabled = value;
  }

  /** Apply a freshly loaded `tui.jsonc`. */
  applyConfig(cfg: { notifications?: boolean }): void {
    if (typeof cfg.notifications === 'boolean') this.enabled = cfg.notifications;
  }

  isFocused(): boolean {
    return this.focused;
  }

  setFocused(value: boolean): void {
    if (this.focused === value) return;
    this.focused = value;
    if (value) this.restoreTitle();
  }

  focus(): void {
    this.setFocused(true);
  }

  blur(): void {
    this.setFocused(false);
  }

  /** Put the app title back if a notification changed it. */
  restoreTitle(): void {
    if (!this.titleDirty) return;
    this.titleDirty = false;
    if (!this.sink.isTty()) return;
    this.sink.write(encodeTitle(this.appTitle));
  }

  /**
   * Emit a finish notification. Returns `true` when something was written.
   * No-ops when notifications are disabled, the terminal is focused, the sink
   * is not a tty, or the throttle window has not elapsed.
   */
  notifyTurnEnd(info: TurnEndInfo = {}): boolean {
    if (!this.enabled) return false;
    const focused = info.focused ?? this.focused;
    if (focused) return false;
    if (!this.sink.isTty()) return false;

    const at = this.now();
    if (at - this.lastAt < this.minIntervalMs) return false;
    this.lastAt = at;

    const ok = info.ok ?? true;
    const title = info.title ?? this.appTitle;
    const body = info.summary ?? (ok ? 'Turn complete' : 'Turn failed');

    let out = '';
    if (this.protocol !== 'bell') {
      out += encodeTitle(`${ok ? '●' : '✖'} ${title}`);
      this.titleDirty = true;
    }
    out += encodeNotification(this.protocol, title, body);
    this.sink.write(out);
    return true;
  }

  /**
   * Derive turn ends from the shared event bus. Assistant `message.end` events
   * fire a notification; user messages and tool-only traffic do not.
   * Returns a detach function.
   */
  attach(bus: Pick<EventBus, 'on'>): () => void {
    const offStart = bus.on('message.start', (p: { messageId: string; role: string }) => {
      this.roles.set(p.messageId, p.role);
      // Bound the map: sessions can be long-lived.
      if (this.roles.size > 512) {
        const oldest = this.roles.keys().next();
        if (!oldest.done) this.roles.delete(oldest.value);
      }
    });

    const offEnd = bus.on('message.end', (p: { messageId: string }) => {
      const role = this.roles.get(p.messageId);
      this.roles.delete(p.messageId);
      if (role !== 'assistant') return;
      this.notifyTurnEnd({ ok: true });
    });

    const detach = (): void => {
      offStart();
      offEnd();
      const idx = this.detachers.indexOf(detach);
      if (idx >= 0) this.detachers.splice(idx, 1);
    };
    this.detachers.push(detach);
    return detach;
  }

  /** Detach every bus subscription. */
  dispose(): void {
    for (const detach of this.detachers.splice(0, this.detachers.length)) detach();
    this.roles.clear();
  }
}

/** Convenience factory mirroring the other `src/tui/*` module shapes. */
export function createFinishNotifier(opts: FinishNotifierOptions = {}): FinishNotifier {
  return new FinishNotifier(opts);
}
