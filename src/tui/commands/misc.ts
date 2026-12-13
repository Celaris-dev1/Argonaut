/**
 * cmd-misc — the grab-bag of slash commands that don't fit the other modules.
 *
 * Owns (contract §6):
 *   /help      list every registered slash command
 *   /exit      quit the TUI
 *   /btw       one-off side question, never persisted to session history
 *   /plan      show or toggle plan mode
 *   /tasks     show the live task checklist
 *   /doctor    run the health checks from `cli/doctor`
 *   /login     store provider credentials (delegates to `cli/auth`)
 *   /logout    drop provider credentials (delegates to `cli/auth`)
 *   /editor    show the external editor configuration
 *
 * Wave-3 stubs (registered so completion/palette sees them):
 *   /mcp /plugins /hooks /skills /agents /share
 *
 * Like the sibling command modules, the `SlashCommand`/`SlashCtx` shapes are
 * declared structurally so this file composes with the rest of the TUI
 * without a hard import cycle. Every host capability is optional and degrades
 * to a printed message, so the commands work against a minimal fake client.
 */

import { doctor } from '../../cli/doctor.ts';
import { authMain, type AuthIO, type AuthOptions } from '../../cli/auth.ts';

/* ------------------------------------------------------------------ */
/* Shared slash-command vocabulary (structural, per contract §6)       */
/* ------------------------------------------------------------------ */

export interface SlashCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: SlashCtx): Promise<void> | void;
}

/** The slice of App that misc commands need. */
export interface SlashApp {
  /** Request a graceful shutdown of the TUI loop. */
  quit?(): void;
  /** Alias some hosts prefer. */
  exit?(): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

/** Task item shape (mirrors the todo tool's items). */
export interface TaskItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  activeForm?: string;
}

/** The slice of TuiClient that misc commands need. */
export interface SlashClient {
  state(): { model: string; agent: string; mode: string };
  setMode?(mode: string): void;
  /** Run a side question without touching session history; resolves to the answer text. */
  btw?(text: string): Promise<string>;
  /** Current task checklist, when the host tracks one. */
  tasks?(): TaskItem[] | null;
  /** Loaded config, handed to `/doctor`. */
  config?: unknown;
  /** Optional env override for auth/doctor (tests). */
  env?: NodeJS.ProcessEnv;
}

export interface SlashCtx {
  app: SlashApp;
  client: SlashClient;
  print(text: string): void;
  submit?(text: string): Promise<void> | void;
  /** Registry access so /help can list every command, not just its own. */
  registry?: { list(): SlashCommand[] };
  /** Working directory (defaults to process.cwd()). */
  cwd?: string;
}

/** Minimal registry surface (matches SlashRegistry from the commands core). */
export interface SlashRegistryLike {
  register(c: SlashCommand): void;
}

/** Fire a toast when the host supports it; printing always happens. */
function notify(ctx: SlashCtx, msg: string, kind: 'info' | 'error' = 'info'): void {
  ctx.print(msg);
  try {
    ctx.app.toast?.(msg, kind);
  } catch {
    /* toast is best-effort */
  }
}

/* ------------------------------------------------------------------ */
/* /help                                                               */
/* ------------------------------------------------------------------ */

function formatCommandRow(c: SlashCommand): string {
  const name = `/${c.name}`;
  const args = c.args ? ` ${c.args}` : '';
  const left = `${name}${args}`;
  const pad = Math.max(2, 24 - left.length);
  return `  ${left}${' '.repeat(pad)}${c.description}`;
}

export const helpCommand: SlashCommand = {
  name: 'help',
  description: 'List all slash commands',
  args: '[command]',
  run(args, ctx) {
    const query = args.trim().replace(/^\//, '');
    const commands = ctx.registry?.list() ?? miscCommands;

    if (query !== '') {
      const hit = commands.find((c) => c.name === query);
      if (!hit) {
        notify(ctx, `no command "/${query}" — try /help for the full list`, 'error');
        return;
      }
      ctx.print(formatCommandRow(hit));
      return;
    }

    ctx.print('Commands:');
    const seen = new Set<string>();
    for (const c of commands) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      ctx.print(formatCommandRow(c));
    }
    ctx.print('  Type /help <command> for details on a single command.');
  },
};

/* ------------------------------------------------------------------ */
/* /exit                                                               */
/* ------------------------------------------------------------------ */

export const exitCommand: SlashCommand = {
  name: 'exit',
  description: 'Quit Argonaut',
  run(_args, ctx) {
    ctx.print('Goodbye.');
    const quit = ctx.app.quit ?? ctx.app.exit;
    if (typeof quit === 'function') {
      quit.call(ctx.app);
    } else {
      notify(ctx, 'exit: host does not expose a quit hook', 'error');
    }
  },
};

/* ------------------------------------------------------------------ */
/* /btw — side question, not persisted                                 */
/* ------------------------------------------------------------------ */

export const btwCommand: SlashCommand = {
  name: 'btw',
  description: 'Ask a side question without saving it to history',
  args: '<question>',
  async run(args, ctx) {
    const question = args.trim();
    if (question === '') {
      notify(ctx, 'usage: /btw <question>  (the exchange is not added to session history)');
      return;
    }
    if (typeof ctx.client.btw !== 'function') {
      notify(ctx, 'btw: this client does not support side questions', 'error');
      return;
    }
    const answer = await ctx.client.btw(question);
    ctx.print(answer);
  },
};

/* ------------------------------------------------------------------ */
/* /plan                                                               */
/* ------------------------------------------------------------------ */

const PLAN_MODES = new Set(['plan']);

export const planCommand: SlashCommand = {
  name: 'plan',
  description: 'Show or toggle plan mode',
  args: '[on|off]',
  run(args, ctx) {
    const arg = args.trim().toLowerCase();
    const current = ctx.client.state().mode;

    if (arg === '' || arg === 'status') {
      const hint = PLAN_MODES.has(current)
        ? 'read-only: write tools are gated behind plan_exit'
        : 'use /plan on to enter plan mode';
      notify(ctx, `mode: ${current} — ${hint}`);
      return;
    }

    if (arg === 'on') {
      if (PLAN_MODES.has(current)) {
        notify(ctx, 'already in plan mode');
        return;
      }
      ctx.client.setMode?.('plan');
      notify(ctx, 'plan mode on — the agent can read and explore but not edit');
      return;
    }

    if (arg === 'off') {
      if (!PLAN_MODES.has(current)) {
        notify(ctx, 'not in plan mode');
        return;
      }
      ctx.client.setMode?.('ask');
      notify(ctx, 'plan mode off');
      return;
    }

    notify(ctx, 'usage: /plan [on|off]', 'error');
  },
};

/* ------------------------------------------------------------------ */
/* /tasks                                                              */
/* ------------------------------------------------------------------ */

const TASK_GLYPHS: Record<TaskItem['status'], string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
  cancelled: '[-]',
};

export const tasksCommand: SlashCommand = {
  name: 'tasks',
  description: 'Show the current task checklist',
  run(_args, ctx) {
    const items = ctx.client.tasks?.() ?? null;
    if (!items || items.length === 0) {
      notify(ctx, 'no tasks yet — the agent creates a checklist when it plans multi-step work');
      return;
    }
    ctx.print(`Tasks (${items.length}):`);
    for (const item of items) {
      const glyph = TASK_GLYPHS[item.status] ?? '[?]';
      const label = item.activeForm && item.status === 'in_progress' ? item.activeForm : item.content;
      ctx.print(`  ${glyph} ${label}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/* /doctor                                                             */
/* ------------------------------------------------------------------ */

export const doctorCommand: SlashCommand = {
  name: 'doctor',
  description: 'Run health checks on config, credentials and tooling',
  async run(_args, ctx) {
    ctx.print('Doctor:');
    let checks: Array<{ check: string; ok: boolean; detail?: string }>;
    try {
      checks = await doctor((ctx.client.config ?? {}) as Parameters<typeof doctor>[0]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify(ctx, `doctor: failed to run checks — ${message}`, 'error');
      return;
    }
    let failures = 0;
    for (const c of checks) {
      if (!c.ok) failures++;
      const mark = c.ok ? 'ok' : 'FAIL';
      const detail = c.detail ? ` — ${c.detail}` : '';
      ctx.print(`  [${mark}] ${c.check}${detail}`);
    }
    ctx.print(
      failures === 0
        ? '  all checks passed'
        : `  ${failures} check${failures === 1 ? '' : 's'} failed`,
    );
  },
};

/* ------------------------------------------------------------------ */
/* /login, /logout — delegate to cli/auth                              */
/* ------------------------------------------------------------------ */

function authIo(ctx: SlashCtx): AuthIO {
  return {
    out: (line) => ctx.print(line),
    err: (line) => ctx.print(line),
    // The TUI cannot block on stdin; an empty answer makes authMain report
    // the available providers instead of hanging.
    prompt: async () => '',
  };
}

function authOpts(ctx: SlashCtx): AuthOptions {
  return { io: authIo(ctx), env: ctx.client.env ?? process.env };
}

export const loginCommand: SlashCommand = {
  name: 'login',
  description: 'Store credentials for a provider',
  args: '[provider]',
  async run(args, ctx) {
    const provider = args.trim() || undefined;
    const onArgo = String(ctx.client.state?.().model ?? '').startsWith('argo/');
    if (provider === 'argo' || (!provider && onArgo)) {
      // Argo's browser sign-in: print the link and code into the conversation and wait.
      const { loginMain } = await import('../../cli/login.ts');
      const io = { out: (s: string) => s.trim() && ctx.print(s.trim()), err: (s: string) => s.trim() && notify(ctx, s.trim(), 'error') };
      const code = await loginMain('login', { env: ctx.client.env ?? process.env, io });
      if (code === 0) (ctx.app as { onSignedIn?: () => void }).onSignedIn?.();
      return;
    }
    try {
      const code = await authMain('login', provider, authOpts(ctx));
      if (code !== 0) {
        notify(ctx, `login failed for "${provider ?? '(none)'}" — see messages above`, 'error');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify(ctx, `login: ${message}`, 'error');
    }
  },
};

export const logoutCommand: SlashCommand = {
  name: 'logout',
  description: 'Remove stored credentials for a provider',
  args: '<provider>',
  async run(args, ctx) {
    const provider = args.trim() || undefined;
    try {
      const code = await authMain('logout', provider, authOpts(ctx));
      if (code !== 0) {
        notify(ctx, `logout failed for "${provider ?? '(none)'}" — see messages above`, 'error');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify(ctx, `logout: ${message}`, 'error');
    }
  },
};

/* ------------------------------------------------------------------ */
/* /editor                                                             */
/* ------------------------------------------------------------------ */

export function externalEditor(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const visual = env.VISUAL?.trim();
  if (visual) return visual;
  const editor = env.EDITOR?.trim();
  if (editor) return editor;
  return undefined;
}

export const editorCommand: SlashCommand = {
  name: 'editor',
  description: 'Show the external editor used by Ctrl+X E',
  run(_args, ctx) {
    const env = ctx.client.env ?? process.env;
    const editor = externalEditor(env);
    if (editor) {
      notify(ctx, `external editor: ${editor} (set via $VISUAL or $EDITOR)`);
    } else {
      notify(ctx, 'no external editor configured — set $VISUAL or $EDITOR to enable Ctrl+X E');
    }
  },
};

/* ------------------------------------------------------------------ */
/* Wave-3 stubs                                                        */
/* ------------------------------------------------------------------ */

const WAVE_3: Array<{ name: string; description: string }> = [
  { name: 'plugins', description: 'Manage plugins' },
  { name: 'hooks', description: 'Manage lifecycle hooks' },
];

export const goalCommand: SlashCommand = {
  name: 'goal',
  description: 'Persistent goal until verified done: /goal <objective>|status|pause|resume|clear',
  args: '[objective|status|pause|resume|clear]',
  async run(args, ctx) {
    const g = await import('../../core/goal.ts');
    const cwd = ctx.cwd ?? process.cwd();
    const cmd = g.parseGoalCommand(args);
    const existing = g.loadGoal(cwd);
    if (cmd.kind === 'status') {
      // Bare /goal with an active goal resumes it; with none, shows help.
      if (existing && existing.status === 'active' && args.trim() === '' && typeof ctx.submit === 'function') {
        ctx.print(g.formatGoalStatus(existing));
        await ctx.submit(g.buildGoalPrompt(existing));
        return;
      }
      ctx.print(g.formatGoalStatus(existing));
      if (!existing) ctx.print('Set one: /goal <objective>  (e.g. /goal migrate auth, tests green)');
      return;
    }
    if (cmd.kind === 'clear') { ctx.print(g.clearGoal(cwd) ? 'Goal cleared.' : 'No goal to clear.'); return; }
    if (cmd.kind === 'pause' || cmd.kind === 'resume') {
      if (!existing) { notify(ctx, 'no goal set — /goal <objective>', 'error'); return; }
      const next = cmd.kind === 'pause' ? g.pauseGoal(existing) : g.resumeGoal(existing);
      g.saveGoal(cwd, next); ctx.print(g.formatGoalStatus(next)); return;
    }
    const goal = g.createGoal(cmd.objective, {
      criteria: cmd.criteria, maxIterations: cmd.maxIterations, tokenBudget: cmd.tokenBudget,
      verifyCommand: cmd.verifyCommand ?? g.detectVerifyCommand(cwd) ?? undefined,
    });
    g.saveGoal(cwd, goal);
    ctx.print(g.formatGoalStatus(goal));
    if (typeof ctx.submit === 'function') await ctx.submit(g.buildGoalPrompt(goal));
    else ctx.print('Goal saved to .argonaut/goal.json — type /goal to start it.');
  },
};

export const cloudCommand: SlashCommand = {
  name: 'cloud',
  description: 'Hand task + diff to your Argo bot computer: /cloud [task] [--dry-run]',
  args: '[task] [--dry-run]',
  async run(args, ctx) {
    const { cloudMain } = await import('../../cli/cloud.ts');
    const argv = args.trim() ? [args.trim()] : [];
    if (args.includes('--dry-run')) argv.push('--dry-run');
    await cloudMain(argv, { cwd: ctx.cwd ?? process.cwd(), out: (s) => ctx.print(s.trimEnd()), err: (s) => notify(ctx, s.trim(), 'error') });
  },
};

export const usageCommand: SlashCommand = {
  name: 'usage',
  description: 'Show Argo plan and daily limits',
  async run(_args, ctx) {
    const { loginMain } = await import('../../cli/login.ts');
    await loginMain('whoami', { env: ctx.client.env ?? process.env, io: { out: (s) => ctx.print(s.trimEnd()), err: (s) => notify(ctx, s.trim(), 'error') } });
  },
};

export const agentsCommand: SlashCommand = {
  name: 'agents',
  description: 'List subagents (explore / review / fix run in parallel)',
  run(_args, ctx) {
    ctx.print('Subagents: explore (read-only search), review (diff critique), fix (scoped edits).');
    ctx.print('The agent spawns them automatically on multi-part tasks; ask for "3 agents in parallel" to force it.');
  },
};

export const shareCommand: SlashCommand = {
  name: 'share',
  description: 'Share this session as a file you can send',
  run(_args, ctx) {
    ctx.print('Use /export to write the session to a file, then send it. (Public share links: coming with Argo cloud.)');
  },
};

export const mcpCommand: SlashCommand = {
  name: 'mcp',
  description: 'MCP servers: configure in settings, import with `argonaut import`',
  run(_args, ctx) {
    ctx.print('MCP servers load from settings (mcpServers). Coming from Claude Code/Codex? Run: argonaut import');
  },
};

export const skillsSlashCommand: SlashCommand = {
  name: 'skills',
  description: 'Skills: `argonaut skills list` in your shell',
  run(_args, ctx) {
    ctx.print('Bundled security + coding skills are active. Manage: argonaut skills list|add|new|remove');
  },
};

export function wave3Stub(name: string, description: string): SlashCommand {
  return {
    name,
    description,
    run(_args, ctx) {
      notify(ctx, `/${name} is available in wave 3`);
    },
  };
}

export const wave3Commands: SlashCommand[] = WAVE_3.map((w) => wave3Stub(w.name, w.description));

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

export const miscCommands: SlashCommand[] = [
  helpCommand,
  exitCommand,
  btwCommand,
  planCommand,
  tasksCommand,
  doctorCommand,
  loginCommand,
  logoutCommand,
  editorCommand,
  goalCommand,
  cloudCommand,
  usageCommand,
  agentsCommand,
  shareCommand,
  mcpCommand,
  skillsSlashCommand,
  ...wave3Commands,
];

export function registerMiscCommands(registry: SlashRegistryLike): void {
  for (const c of miscCommands) registry.register(c);
}
