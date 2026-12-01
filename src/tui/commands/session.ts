/**
 * cmd-session — slash commands that manage the session lifecycle.
 *
 * Owns: /new /clear /sessions /resume /rename /fork /export /copy (contract §6–7).
 *
 * Every command is a thin adapter over `TuiClient`; the module performs no I/O
 * of its own, so it can be exercised offline against a fake client. The
 * command/registry interfaces are declared structurally (matching the wave-2
 * shared contract) so this module composes with the rest of the TUI without a
 * hard import cycle — the same approach used by the sibling command modules.
 *
 * The commands are deliberately tolerant of a partially-implemented host: they
 * only touch the members they need, and anything missing degrades to a printed
 * message rather than a thrown error.
 */

import type { SessionMeta } from '../../core/types.ts';

/* ------------------------------------------------------------------ */
/* Shared slash-command vocabulary (structural, per contract §6)       */
/* ------------------------------------------------------------------ */

export interface SlashCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: SlashCtx): Promise<void> | void;
}

/** The slice of App that session commands need. */
export interface SlashApp {
  /** Id of the session currently shown, when the host exposes one. */
  sessionId?: string;
  currentSessionId?: string;
  /** Switch the visible session. Any of these shapes is accepted. */
  switchSession?(id: string): Promise<void> | void;
  openSession?(id: string): Promise<void> | void;
  setSession?(id: string): Promise<void> | void;
  /** Clear the visible timeline. */
  clearTimeline?(): void;
  timeline?: { clear?(): void };
  /** Clipboard sinks. */
  copyToClipboard?(text: string): Promise<void> | void;
  clipboard?: { write?(text: string): Promise<void> | void };
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

/** The slice of TuiClient that session commands need. */
export interface SlashClient {
  createSession(opts: { agent?: string; model?: string; parentId?: string }): Promise<SessionMeta>;
  resumeSession(id: string): Promise<{ meta: SessionMeta; messages: unknown[] }>;
  listSessions(): Promise<SessionMeta[]>;
  renameSession(id: string, title: string): Promise<void>;
  forkSession(id: string): Promise<SessionMeta>;
  exportSession(id: string, fmt: 'markdown' | 'json'): Promise<string>;
  /** Optional: the session the client is attached to. */
  currentSessionId?: string;
  sessionId?: string;
}

export interface SlashCtx {
  app: SlashApp;
  client: SlashClient;
  print(text: string): void;
}

/** Minimal registry surface (matches SlashRegistry from the commands core). */
export interface SlashRegistryLike {
  register(c: SlashCommand): void;
}

/* ------------------------------------------------------------------ */
/* Argument helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Split `args` into whitespace-separated tokens, honouring single and double
 * quotes. Empty quoted strings are preserved as empty tokens.
 */
export function tokenize(args: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < args.length; i++) {
    const ch = args[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (started) {
        out.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/** Normalise an export format token; defaults to markdown. */
export function parseFormat(token: string | undefined): 'markdown' | 'json' {
  if (!token) return 'markdown';
  const t = token.toLowerCase();
  return t === 'json' ? 'json' : 'markdown';
}

/** Short, human-friendly rendering of a session row. */
export function describeSession(meta: SessionMeta, currentId?: string): string {
  const marker = currentId && meta.id === currentId ? '* ' : '  ';
  const title = meta.title && meta.title.trim().length > 0 ? meta.title : '(untitled)';
  const flags: string[] = [];
  if (meta.archived) flags.push('archived');
  if (meta.parentId) flags.push(`child of ${meta.parentId}`);
  if (meta.forkOf) flags.push(`fork of ${meta.forkOf}`);
  const suffix = flags.length > 0 ? `  [${flags.join(', ')}]` : '';
  return `${marker}${meta.id}  ${title}${suffix}`;
}

/**
 * Resolve a user-supplied session reference to a concrete id.
 *
 * Accepts an exact id, a unique id prefix, or a case-insensitive title match.
 * Returns `null` when nothing — or more than one thing — matches, so callers
 * can report ambiguity instead of guessing.
 */
export function resolveSessionRef(ref: string, sessions: SessionMeta[]): string | null {
  const needle = ref.trim();
  if (needle.length === 0) return null;

  const exact = sessions.find((s) => s.id === needle);
  if (exact) return exact.id;

  const byPrefix = sessions.filter((s) => s.id.startsWith(needle));
  if (byPrefix.length === 1) return (byPrefix[0] as SessionMeta).id;
  if (byPrefix.length > 1) return null;

  const lower = needle.toLowerCase();
  const byTitle = sessions.filter((s) => (s.title ?? '').toLowerCase() === lower);
  if (byTitle.length === 1) return (byTitle[0] as SessionMeta).id;

  return null;
}

/* ------------------------------------------------------------------ */
/* Host probing                                                        */
/* ------------------------------------------------------------------ */

/** The id of the session the client is currently attached to, if exposed. */
function clientSessionId(ctx: SlashCtx): string | undefined {
  return ctx.client.currentSessionId ?? ctx.client.sessionId;
}

/** Best-effort access to the app's notion of the active session. */
function appSessionId(ctx: SlashCtx): string | undefined {
  return ctx.app.sessionId ?? ctx.app.currentSessionId;
}

function activeSessionId(ctx: SlashCtx): string | undefined {
  return appSessionId(ctx) ?? clientSessionId(ctx);
}

/**
 * Tell the app to switch to a session. The App contract does not pin a method
 * name, so we probe the common shapes and fall back to a no-op.
 */
async function switchTo(ctx: SlashCtx, id: string): Promise<void> {
  const app = ctx.app;
  if (typeof app.switchSession === 'function') {
    await app.switchSession(id);
    return;
  }
  if (typeof app.openSession === 'function') {
    await app.openSession(id);
    return;
  }
  if (typeof app.setSession === 'function') await app.setSession(id);
}

/** Clear the visible timeline, if the app exposes one. */
function clearTimeline(ctx: SlashCtx): void {
  const app = ctx.app;
  if (typeof app.clearTimeline === 'function') {
    app.clearTimeline();
    return;
  }
  const tl = app.timeline;
  if (tl && typeof tl.clear === 'function') tl.clear();
}

/** Write `text` to the clipboard; returns false when no sink exists. */
async function copyToClipboard(ctx: SlashCtx, text: string): Promise<boolean> {
  const app = ctx.app;
  if (typeof app.copyToClipboard === 'function') {
    await app.copyToClipboard(text);
    return true;
  }
  if (app.clipboard && typeof app.clipboard.write === 'function') {
    await app.clipboard.write(text);
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* /new                                                                */
/* ------------------------------------------------------------------ */

export const newCommand: SlashCommand = {
  name: 'new',
  description: 'Start a fresh session',
  args: '[title]',
  async run(args, ctx) {
    const title = args.trim();
    const meta = await ctx.client.createSession({});
    await switchTo(ctx, meta.id);
    if (title.length > 0) await ctx.client.renameSession(meta.id, title);
    ctx.print(`Started new session ${meta.id}${title ? ` — ${title}` : ''}`);
  },
};

/* ------------------------------------------------------------------ */
/* /clear                                                              */
/* ------------------------------------------------------------------ */

export const clearCommand: SlashCommand = {
  name: 'clear',
  description: 'Clear the current conversation view',
  async run(_args, ctx) {
    clearTimeline(ctx);
    ctx.print('Cleared conversation');
  },
};

/* ------------------------------------------------------------------ */
/* /sessions                                                           */
/* ------------------------------------------------------------------ */

export const sessionsCommand: SlashCommand = {
  name: 'sessions',
  description: 'List sessions',
  args: '[--all]',
  async run(args, ctx) {
    const includeArchived = tokenize(args).includes('--all');
    const all = await ctx.client.listSessions();
    const visible = includeArchived ? all : all.filter((s) => !s.archived);
    if (visible.length === 0) {
      ctx.print('No sessions yet. Use /new to start one.');
      return;
    }
    const current = activeSessionId(ctx);
    const lines = visible
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => describeSession(s, current));
    ctx.print(lines.join('\n'));
  },
};

/* ------------------------------------------------------------------ */
/* /resume                                                             */
/* ------------------------------------------------------------------ */

export const resumeCommand: SlashCommand = {
  name: 'resume',
  description: 'Resume a previous session',
  args: '<id|title>',
  async run(args, ctx) {
    const ref = args.trim();
    if (ref.length === 0) {
      ctx.print('Usage: /resume <id|title>');
      return;
    }
    const sessions = await ctx.client.listSessions();
    const id = resolveSessionRef(ref, sessions);
    if (!id) {
      ctx.print(`No unique session matches "${ref}"`);
      return;
    }
    const { meta } = await ctx.client.resumeSession(id);
    await switchTo(ctx, meta.id);
    ctx.print(`Resumed ${meta.id} — ${meta.title || '(untitled)'}`);
  },
};

/* ------------------------------------------------------------------ */
/* /rename                                                             */
/* ------------------------------------------------------------------ */

export const renameCommand: SlashCommand = {
  name: 'rename',
  description: 'Rename the current session',
  args: '<title>',
  async run(args, ctx) {
    const title = args.trim();
    if (title.length === 0) {
      ctx.print('Usage: /rename <title>');
      return;
    }
    const id = activeSessionId(ctx);
    if (!id) {
      ctx.print('No active session to rename');
      return;
    }
    await ctx.client.renameSession(id, title);
    ctx.print(`Renamed ${id} to "${title}"`);
  },
};

/* ------------------------------------------------------------------ */
/* /fork                                                               */
/* ------------------------------------------------------------------ */

export const forkCommand: SlashCommand = {
  name: 'fork',
  description: 'Fork the current session',
  args: '[title]',
  async run(args, ctx) {
    const id = activeSessionId(ctx);
    if (!id) {
      ctx.print('No active session to fork');
      return;
    }
    const meta = await ctx.client.forkSession(id);
    const title = args.trim();
    if (title.length > 0) await ctx.client.renameSession(meta.id, title);
    await switchTo(ctx, meta.id);
    ctx.print(`Forked ${id} → ${meta.id}${title ? ` — ${title}` : ''}`);
  },
};

/* ------------------------------------------------------------------ */
/* /export                                                             */
/* ------------------------------------------------------------------ */

export const exportCommand: SlashCommand = {
  name: 'export',
  description: 'Export the current session',
  args: '[markdown|json]',
  async run(args, ctx) {
    const id = activeSessionId(ctx);
    if (!id) {
      ctx.print('No active session to export');
      return;
    }
    const fmt = parseFormat(tokenize(args)[0]);
    const text = await ctx.client.exportSession(id, fmt);
    ctx.print(text);
  },
};

/* ------------------------------------------------------------------ */
/* /copy                                                               */
/* ------------------------------------------------------------------ */

export const copyCommand: SlashCommand = {
  name: 'copy',
  description: 'Copy the session export to the clipboard',
  args: '[markdown|json]',
  async run(args, ctx) {
    const id = activeSessionId(ctx);
    if (!id) {
      ctx.print('No active session to copy');
      return;
    }
    const fmt = parseFormat(tokenize(args)[0]);
    const text = await ctx.client.exportSession(id, fmt);

    if (await copyToClipboard(ctx, text)) {
      ctx.print(`Copied ${fmt} export of ${id} to clipboard`);
    } else {
      // No clipboard available (headless / tests): surface the payload so the
      // caller can still capture it.
      ctx.print(text);
    }
  },
};

/* ------------------------------------------------------------------ */
/* registration                                                        */
/* ------------------------------------------------------------------ */

export const sessionCommands: SlashCommand[] = [
  newCommand,
  clearCommand,
  sessionsCommand,
  resumeCommand,
  renameCommand,
  forkCommand,
  exportCommand,
  copyCommand,
];

/** Register every session command into `registry`. */
export function registerSessionCommands(registry: SlashRegistryLike): void {
  for (const cmd of sessionCommands) registry.register(cmd);
}
