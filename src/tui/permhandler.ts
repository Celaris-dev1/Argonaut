/**
 * tui-permissions — bridge between the agent loop and the TUI (§3).
 *
 * Wires bus events to dialogs:
 *   - `permission.request` → PermissionDialog → `client.replyPermission`
 *   - question requests    → QuestionDialog  → `client.answerQuestion`
 *
 * Auto-approve paths:
 *   - `yolo`          → every request approved with `'once'`
 *   - `accept-edits`  → file-write actions (write/edit/multiedit/patch)
 *                       approved with `'once'`; everything else still asks
 *
 * The module owns no rendering: dialogs are created by injectable factories
 * (defaulting to the minimal built-in dialogs below so the bridge works
 * standalone and in tests before the full dialogs module lands). Only one
 * dialog is shown at a time; further requests queue and are presented in order.
 */
import type { PermissionMode } from '../core/types';
import type { EventBus } from '../core/event-bus';
import type { PermissionRequest, PermissionReply } from '../permissions/engine';

/** Minimal dialog surface the bridge needs (matches the wave-2 Dialog shape). */
export interface DialogHandle {
  dismiss(): void;
  onKey?(e: KeyEventLike): boolean | 'bubble';
}

/** Minimal App surface the bridge needs (matches the wave-2 App shape). */
export interface AppLike {
  openDialog(d: DialogHandle): void;
  closeDialog(): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

/** Minimal TuiClient surface the bridge needs. */
export interface ClientLike {
  replyPermission(requestId: string, reply: PermissionReply): void;
  answerQuestion(callId: string, answer: QuestionAnswer): void;
  state?(): { mode: PermissionMode };
}

export interface KeyEventLike {
  key: string;
  char?: string;
  mods?: string[];
}

/** §3 question request shape (as delivered over the bus). */
export interface QuestionRequest {
  header: string;
  text: string;
  options?: string[];
  multi?: boolean;
}

export interface QuestionAnswer {
  selected: string[];
  freeText?: string;
}

/** File-mutating actions auto-approved in `accept-edits` mode. */
export const WRITE_ACTIONS = new Set(['write', 'edit', 'multiedit', 'patch']);

/** Should this request be auto-approved under the given mode? */
export function autoApprove(mode: PermissionMode, req: PermissionRequest): boolean {
  if (mode === 'yolo') return true;
  if (mode === 'accept-edits') return WRITE_ACTIONS.has(req.action);
  return false;
}

/* ------------------------------------------------------------------ */
/* Built-in fallback dialogs                                           */
/* ------------------------------------------------------------------ */

/**
 * Minimal permission dialog: keys `1`/`y` → once, `2`/`a` → always,
 * `3`/`n`/`esc` → reject (with any feedback set via `setFeedback`).
 */
export class SimplePermissionDialog implements DialogHandle {
  private done = false;
  private feedbackText = '';

  constructor(
    readonly req: PermissionRequest,
    private readonly onReply: (r: PermissionReply, feedback?: string) => void,
  ) {}

  /** Attach free-text feedback used when rejecting. */
  setFeedback(text: string): void {
    this.feedbackText = text;
  }

  choose(reply: PermissionReply): void {
    if (this.done) return;
    this.done = true;
    this.onReply(reply, reply === 'reject' && this.feedbackText ? this.feedbackText : undefined);
  }

  onKey(e: KeyEventLike): boolean | 'bubble' {
    switch (e.key) {
      case '1':
      case 'y':
        this.choose('once');
        return true;
      case '2':
      case 'a':
        this.choose('always');
        return true;
      case '3':
      case 'n':
      case 'esc':
        this.choose('reject');
        return true;
      default:
        return 'bubble';
    }
  }

  dismiss(): void {
    this.choose('reject');
  }
}

/**
 * Minimal question dialog: digits `1..9` select an option, typed characters
 * accumulate as free text, `enter` submits, `esc` submits with no selection.
 */
export class SimpleQuestionDialog implements DialogHandle {
  private selected: string[] = [];
  private freeTextBuffer = '';
  private done = false;

  constructor(
    readonly req: QuestionRequest,
    private readonly onAnswer: (a: QuestionAnswer) => void,
  ) {}

  private options(): string[] {
    return this.req.options ?? [];
  }

  submit(): void {
    if (this.done) return;
    this.done = true;
    const freeText = this.freeTextBuffer.trim();
    this.onAnswer({
      selected: [...this.selected],
      freeText: freeText.length > 0 ? freeText : undefined,
    });
  }

  onKey(e: KeyEventLike): boolean | 'bubble' {
    if (e.key === 'enter') {
      this.submit();
      return true;
    }
    if (e.key === 'esc') {
      this.done = true;
      this.onAnswer({ selected: [] });
      return true;
    }
    if (/^[1-9]$/.test(e.key)) {
      const opt = this.options()[Number(e.key) - 1];
      if (opt === undefined) return 'bubble';
      if (this.req.multi) {
        const idx = this.selected.indexOf(opt);
        if (idx >= 0) this.selected.splice(idx, 1);
        else this.selected.push(opt);
      } else {
        this.selected = [opt];
      }
      return true;
    }
    if (e.key === 'char' && e.char && e.char.length === 1) {
      this.freeTextBuffer += e.char;
      return true;
    }
    if (e.key === 'backspace') {
      this.freeTextBuffer = this.freeTextBuffer.slice(0, -1);
      return true;
    }
    return 'bubble';
  }

  dismiss(): void {
    if (this.done) return;
    this.done = true;
    this.onAnswer({ selected: [] });
  }
}

/* ------------------------------------------------------------------ */
/* Bridge                                                              */
/* ------------------------------------------------------------------ */

export interface PermissionBridgeOptions {
  bus: EventBus;
  client: ClientLike;
  app: AppLike;
  /** Current permission mode; defaults to `client.state().mode` or `'ask'`. */
  getMode?: () => PermissionMode;
  /** Dialog factories (overridable for tests / richer dialogs). */
  permissionDialog?: (req: PermissionRequest, onReply: (r: PermissionReply, feedback?: string) => void) => DialogHandle;
  questionDialog?: (req: QuestionRequest, cb: (a: QuestionAnswer) => void) => DialogHandle;
}

interface QueuedPermission {
  kind: 'permission';
  req: PermissionRequest;
}

interface QueuedQuestion {
  kind: 'question';
  callId: string;
  req: QuestionRequest;
}

type Queued = QueuedPermission | QueuedQuestion;

/**
 * Bridges permission and question requests from the agent loop's event bus to
 * TUI dialogs, and routes the answers back to the client.
 */
export class PermissionBridge {
  private queue: Queued[] = [];
  private active: DialogHandle | null = null;
  private activeCallId: string | null = null;
  private unsubs: Array<() => void> = [];
  private readonly getMode: () => PermissionMode;
  private readonly makePermissionDialog: NonNullable<PermissionBridgeOptions['permissionDialog']>;
  private readonly makeQuestionDialog: NonNullable<PermissionBridgeOptions['questionDialog']>;

  constructor(private readonly opts: PermissionBridgeOptions) {
    this.getMode =
      opts.getMode ??
      (opts.client.state
        ? () => opts.client.state!().mode
        : (): PermissionMode => 'ask');
    this.makePermissionDialog =
      opts.permissionDialog ??
      ((req, onReply) => new SimplePermissionDialog(req, onReply));
    this.makeQuestionDialog =
      opts.questionDialog ??
      ((req, cb) => new SimpleQuestionDialog(req, cb));
  }

  /** Subscribe to bus events. Call once at startup; `stop()` undoes it. */
  start(): void {
    this.unsubs.push(
      this.opts.bus.on('permission.request', ({ req }) => {
        this.handlePermissionRequest(req);
      }),
    );
    // Question requests ride the bus as `question.request` events emitted by
    // the question tool wiring: { sessionId, callId, req }.
    this.unsubs.push(
      this.opts.bus.on('question.request', ({ callId, req }) => {
        this.handleQuestionRequest(callId, req);
      }),
    );
    this.unsubs.push(
      this.opts.bus.on('question.cancel', ({ callId }) => {
        this.cancelQuestion(callId);
      }),
    );
  }

  /** Drop a question the loop abandoned: remove it from the queue, or close it if on screen. */
  cancelQuestion(callId: string): void {
    this.queue = this.queue.filter((q) => !(q.kind === 'question' && q.callId === callId));
    if (this.active !== null && this.activeCallId === callId) this.dismissActive();
  }

  /** Unsubscribe from all bus events. */
  stop(): void {
    for (const off of this.unsubs) off();
    this.unsubs = [];
  }

  /** Requests waiting to be shown (excluding the active one). */
  pending(): number {
    return this.queue.length;
  }

  /** Whether a dialog is currently on screen. */
  get showing(): boolean {
    return this.active !== null;
  }

  /**
   * Handle one permission request: auto-approve when the mode allows it,
   * otherwise queue it behind whatever is already on screen.
   */
  handlePermissionRequest(req: PermissionRequest): void {
    const mode = this.getMode();
    if (autoApprove(mode, req)) {
      this.opts.client.replyPermission(req.id, 'once');
      this.opts.app.toast?.(`auto-approved ${req.action} (${mode})`, 'info');
      return;
    }
    this.queue.push({ kind: 'permission', req });
    this.pump();
  }

  /** Handle one question request (always interactive — no auto-answer). */
  handleQuestionRequest(callId: string, req: QuestionRequest): void {
    this.queue.push({ kind: 'question', callId, req });
    this.pump();
  }

  /** Present the next queued request, if no dialog is up and one is waiting. */
  pump(): void {
    if (this.active !== null || this.queue.length === 0) return;
    const next = this.queue.shift() as Queued;

    if (next.kind === 'permission') {
      const dialog = this.makePermissionDialog(next.req, (reply, feedback) => {
        this.finish(dialog);
        this.opts.client.replyPermission(next.req.id, reply);
        if (feedback) this.opts.app.toast?.(`rejected: ${feedback}`, 'info');
      });
      this.show(dialog);
    } else {
      const callId = next.callId;
      const dialog = this.makeQuestionDialog(next.req, (answer) => {
        this.finish(dialog);
        this.opts.client.answerQuestion(callId, answer);
      });
      this.activeCallId = callId;
      this.show(dialog);
    }
  }

  private show(dialog: DialogHandle): void {
    this.active = dialog;
    this.opts.app.openDialog(dialog);
  }

  private finish(dialog: DialogHandle): void {
    if (this.active === dialog) {
      this.active = null;
      this.activeCallId = null;
      this.opts.app.closeDialog();
    }
    // Present whatever queued up while this dialog was open.
    this.pump();
  }

  /** Force-close the active dialog (e.g. on quit); it answers defensively. */
  dismissActive(): void {
    const dialog = this.active;
    if (!dialog) return;
    this.active = null;
    this.activeCallId = null;
    dialog.dismiss();
    this.opts.app.closeDialog();
    this.pump();
  }
}

export default PermissionBridge;
