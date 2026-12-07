/**
 * undo-redo — the `/undo`, `/redo` and `/rewind` bookkeeping for a session.
 *
 * The stack itself is deliberately dumb: it records the pairing between a user
 * message and the snapshot that was taken *before* the assistant started
 * working on that message. Everything that touches disk (restoring files) or
 * the conversation (truncating messages) is delegated through small structural
 * interfaces, so this module can be unit-tested with stubs and wired into the
 * real `SnapshotStore` / `SessionStore` without a cycle.
 *
 * Semantics (§4):
 *
 *   push(userMessageId, snapshotId)   record a checkpoint for a user turn
 *   undo()                            step back one checkpoint, returning it
 *   redo()                            step forward again, returning it
 *   rewind(target, mode)              jump to a checkpoint, applying the
 *                                     requested combination of code and
 *                                     conversation changes
 *
 * `undo`/`redo` only move the cursor; the caller is responsible for calling
 * `rewind` (or restoring the snapshot itself) with the returned checkpoint.
 * `rewind` is the one that actually mutates the world, and it returns the
 * restored user prompt so the CLI can put it back in the input buffer.
 */

import { ArgoError } from './errors';
import { newId } from '../lib/id';
import type { Message } from './types';

/* ------------------------------------------------------------------ */
/* Structural dependencies                                             */
/* ------------------------------------------------------------------ */

/**
 * The slice of `SnapshotStore` that rewind needs. Kept structural so tests can
 * pass a tiny fake and so this module never imports the git-backed store.
 */
export interface UndoSnapshotSource {
  restore(snapshotId: string, opts: { code: boolean }): Promise<string[]>;
}

/**
 * The slice of `SessionStore` that rewind needs.
 */
export interface UndoSessionSource {
  getMessages(sessionId: string): Promise<Message[]>;
  /** Remove every message created at or after `messageId` (inclusive). */
  truncateFrom?(sessionId: string, messageId: string): Promise<void>;
  /** Remove every message created after `messageId` (exclusive). */
  truncateAfter?(sessionId: string, messageId: string): Promise<void>;
  /** Append a synthetic message (used by summarize modes). */
  appendMessage?(m: Message): Promise<void>;
}

export type RewindMode =
  | 'both'
  | 'conversation'
  | 'code'
  | 'summarize-from'
  | 'summarize-to';

export interface UndoCheckpoint {
  messageId: string;
  snapshotId: string;
}

export interface UndoStackOptions {
  sessionId?: string;
  snapshots?: UndoSnapshotSource;
  sessions?: UndoSessionSource;
  /** Injected clock, epoch ms. Defaults to `Date.now`. */
  now?: () => number;
  /** Injected id factory for synthesized summary messages. */
  newMessageId?: () => string;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

const UNDO_UNKNOWN_TARGET = 'undo.unknown_target';
const UNDO_MODE_INVALID = 'undo.mode_invalid';
const UNDO_NOT_WIRED = 'undo.not_wired';

function fail(code: string, message: string): never {
  throw new ArgoError(code, message);
}

/* ------------------------------------------------------------------ */
/* Stack                                                               */
/* ------------------------------------------------------------------ */

const REWIND_MODES: readonly RewindMode[] = [
  'both',
  'conversation',
  'code',
  'summarize-from',
  'summarize-to',
];

export class UndoStack {
  /** Checkpoints in chronological order. */
  private readonly entries: UndoCheckpoint[] = [];
  /**
   * Number of entries currently "applied". `cursor === entries.length` means
   * nothing has been undone; `cursor === 0` means everything has.
   */
  private cursor = 0;

  private readonly sessionId: string;
  private readonly snapshots?: UndoSnapshotSource;
  private readonly sessions?: UndoSessionSource;
  private readonly now: () => number;
  private readonly newMessageId: () => string;

  constructor(opts: UndoStackOptions = {}) {
    this.sessionId = opts.sessionId ?? '';
    this.snapshots = opts.snapshots;
    this.sessions = opts.sessions;
    this.now = opts.now ?? (() => Date.now());
    this.newMessageId = opts.newMessageId ?? (() => newId('msg'));
  }

  /* ---------------------------------------------------------------- */
  /* Recording                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Record a checkpoint for a user message.
   *
   * Pushing after an undo discards the redo tail, exactly like a text editor:
   * the future you had stepped back from is no longer reachable.
   */
  push(userMessageId: string, snapshotId: string): void {
    if (typeof userMessageId !== 'string' || userMessageId.length === 0) {
      fail('undo.invalid_message', 'userMessageId must be a non-empty string');
    }
    if (typeof snapshotId !== 'string' || snapshotId.length === 0) {
      fail('undo.invalid_snapshot', 'snapshotId must be a non-empty string');
    }

    if (this.cursor < this.entries.length) {
      this.entries.length = this.cursor;
    }

    const last = this.entries[this.entries.length - 1];
    if (last && last.messageId === userMessageId) {
      // Re-pushing the same user message (e.g. a retried turn) refreshes the
      // snapshot instead of stacking a duplicate checkpoint.
      last.snapshotId = snapshotId;
      this.cursor = this.entries.length;
      return;
    }

    this.entries.push({ messageId: userMessageId, snapshotId });
    this.cursor = this.entries.length;
  }

  /* ---------------------------------------------------------------- */
  /* Navigation                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * Step back one checkpoint. Returns the checkpoint that was undone, or
   * `null` when there is nothing left to undo.
   */
  undo(): UndoCheckpoint | null {
    if (this.cursor === 0) return null;
    this.cursor -= 1;
    const entry = this.entries[this.cursor]!;
    return { messageId: entry.messageId, snapshotId: entry.snapshotId };
  }

  /**
   * Step forward one checkpoint. Returns the checkpoint that was redone, or
   * `null` when the cursor is already at the tip.
   */
  redo(): UndoCheckpoint | null {
    if (this.cursor >= this.entries.length) return null;
    const entry = this.entries[this.cursor]!;
    this.cursor += 1;
    return { messageId: entry.messageId, snapshotId: entry.snapshotId };
  }

  /** Checkpoints still available to `undo()`, newest first. */
  undoable(): UndoCheckpoint[] {
    return this.entries
      .slice(0, this.cursor)
      .reverse()
      .map((e) => ({ ...e }));
  }

  /** Checkpoints still available to `redo()`, oldest first. */
  redoable(): UndoCheckpoint[] {
    return this.entries.slice(this.cursor).map((e) => ({ ...e }));
  }

  /** All checkpoints, oldest first. */
  history(): UndoCheckpoint[] {
    return this.entries.map((e) => ({ ...e }));
  }

  /** Index of the next entry `redo()` would return. */
  get position(): number {
    return this.cursor;
  }

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
    this.cursor = 0;
  }

  /**
   * Move the cursor to `position` (0..size). Used by the caller to undo a
   * rewind it applied itself, so redo lands where it stood before the rewind.
   */
  seek(position: number): void {
    this.cursor = Math.max(0, Math.min(this.entries.length, Math.trunc(position)));
  }

  /* ---------------------------------------------------------------- */
  /* Rewind                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Jump to `targetMessageId`, applying `mode`.
   *
   * - `code`            restore files only
   * - `conversation`    truncate the conversation only
   * - `both`            restore files and truncate the conversation
   * - `summarize-from`  truncate from the target, then append a summary of the
   *                     discarded tail (the tail is summarized *into* the
   *                     conversation, so the model keeps the gist)
   * - `summarize-to`    keep the tail, but insert a summary of the discarded
   *                     prefix before the target
   *
   * Returns the restored user prompt (the text of the target user message), or
   * `''` when the conversation source is unavailable.
   */
  async rewind(targetMessageId: string, mode: RewindMode): Promise<string> {
    if (!REWIND_MODES.includes(mode)) {
      fail(UNDO_MODE_INVALID, `unknown rewind mode ${JSON.stringify(mode)}`);
    }

    const index = this.entries.findIndex((e) => e.messageId === targetMessageId);
    if (index === -1) {
      fail(
        UNDO_UNKNOWN_TARGET,
        `no checkpoint recorded for message ${JSON.stringify(targetMessageId)}`,
      );
    }
    const entry = this.entries[index]!;

    const wantsCode = mode === 'code' || mode === 'both';
    const wantsConversation =
      mode === 'conversation' ||
      mode === 'both' ||
      mode === 'summarize-from' ||
      mode === 'summarize-to';

    if (wantsCode) {
      if (!this.snapshots) {
        fail(UNDO_NOT_WIRED, 'rewind(code) requires a snapshot source');
      }
      await this.snapshots.restore(entry.snapshotId, { code: true });
    }

    // The restored prompt is always reported, even for code-only rewinds: the
    // CLI puts it back in the input buffer so the user can re-submit it.
    let prompt = '';
    if (this.sessions) {
      const messages = await this.sessions.getMessages(this.sessionId);
      const target = messages.find((m) => m.id === targetMessageId);
      prompt = target ? messageText(target) : '';
    }

    if (wantsConversation) {
      if (!this.sessions) {
        fail(UNDO_NOT_WIRED, 'rewind(conversation) requires a session source');
      }
      const messages = await this.sessions.getMessages(this.sessionId);
      const at = indexOfMessage(messages, targetMessageId);

      if (mode === 'summarize-from') {
        // Drop the target and everything after it, then summarize what was
        // dropped so the model keeps the gist.
        const tail = at === -1 ? [] : messages.slice(at);
        await this.truncateFrom(targetMessageId);
        await this.appendSummary(summarize(tail, 'later turns'), targetMessageId);
      } else if (mode === 'summarize-to') {
        // Keep the target and everything after it, but replace the prefix
        // with a summary of it.
        const prefix = at === -1 ? [] : messages.slice(0, at);
        const tail = at === -1 ? [] : messages.slice(at);
        await this.replacePrefix(prefix, tail, targetMessageId);
      } else {
        await this.truncateFrom(targetMessageId);
      }
    }

    // The cursor follows the rewind so a subsequent undo() steps to the
    // checkpoint *before* the one we just jumped to.
    this.cursor = index;

    return prompt;
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Replace every message before `tail[0]` with a summary of `prefix`, keeping
   * `tail` intact. Stores that can only truncate get a best-effort fallback.
   */
  private async replacePrefix(
    prefix: Message[],
    tail: Message[],
    anchorId: string,
  ): Promise<void> {
    const store = this.sessions!;
    const summary = summarize(prefix, 'earlier turns');

    if (store.appendMessage && tail.length > 0) {
      // Clear the whole conversation, then re-append the summary followed by
      // the kept tail. `truncateFrom` is inclusive, so the first message of
      // the conversation is the anchor that empties it.
      const all = await store.getMessages(this.sessionId);
      const first = all[0];
      if (first) {
        await this.truncateFrom(first.id);
      }
      await this.appendSummary(summary, anchorId);
      for (const m of tail) {
        await store.appendMessage(m);
      }
      return;
    }

    // Fallback: no way to re-append, so keep the prefix and drop the tail.
    await this.truncateAfter(anchorId);
    await this.appendSummary(summary, anchorId);
  }

  private async truncateFrom(messageId: string): Promise<void> {
    const store = this.sessions!;
    if (store.truncateFrom) {
      await store.truncateFrom(this.sessionId, messageId);
      return;
    }
    // Fall back to truncateAfter on the previous message when the store only
    // implements the exclusive variant.
    if (store.truncateAfter) {
      const messages = await store.getMessages(this.sessionId);
      const at = indexOfMessage(messages, messageId);
      if (at <= 0) {
        // The target is the first message: an exclusive truncate cannot drop
        // it, so keep it and drop the rest (best effort).
        const first = messages[0];
        if (first) {
          await store.truncateAfter(this.sessionId, first.id);
        }
        return;
      }
      await store.truncateAfter(this.sessionId, messages[at - 1]!.id);
      return;
    }
    fail(UNDO_NOT_WIRED, 'session source implements neither truncateFrom nor truncateAfter');
  }

  private async truncateAfter(messageId: string): Promise<void> {
    const store = this.sessions!;
    if (store.truncateAfter) {
      await store.truncateAfter(this.sessionId, messageId);
      return;
    }
    if (store.truncateFrom) {
      const messages = await store.getMessages(this.sessionId);
      const at = indexOfMessage(messages, messageId);
      if (at === -1 || at === messages.length - 1) return;
      await store.truncateFrom(this.sessionId, messages[at + 1]!.id);
      return;
    }
    fail(UNDO_NOT_WIRED, 'session source implements neither truncateFrom nor truncateAfter');
  }

  private async appendSummary(text: string, anchorId: string): Promise<void> {
    const store = this.sessions!;
    if (!store.appendMessage) return;
    const message: Message = {
      id: this.newMessageId(),
      sessionId: this.sessionId,
      role: 'system',
      parts: [{ type: 'text', text }],
      createdAt: this.now(),
      parentMessageId: anchorId,
    };
    await store.appendMessage(message);
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function indexOfMessage(messages: Message[], id: string): number {
  return messages.findIndex((m) => m.id === id);
}

/** Concatenate the text parts of a message. */
function messageText(message: Message): string {
  const chunks: string[] = [];
  for (const part of message.parts) {
    if (part.type === 'text') chunks.push(part.text);
  }
  return chunks.join('\n').trim();
}

/**
 * Build a compact, deterministic summary of a message range. This is a local
 * heuristic (no model call) so rewind stays synchronous-cheap and offline;
 * the agent loop may replace it with a model-generated summary later.
 */
function summarize(messages: Message[], label: string): string {
  if (messages.length === 0) {
    return `[summary] no ${label} to summarize`;
  }
  const lines: string[] = [`[summary of ${label}]`];
  for (const m of messages) {
    const text = messageText(m);
    if (text.length === 0) continue;
    const clipped = text.length > 200 ? `${text.slice(0, 197)}...` : text;
    lines.push(`${m.role}: ${clipped}`);
  }
  if (lines.length === 1) {
    lines.push('(no textual content)');
  }
  return lines.join('\n');
}
