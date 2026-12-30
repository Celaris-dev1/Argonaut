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
 *   /mcp       connected MCP servers and their tools
 *   /hooks     configured hooks
 *   /agents    agents that can be used
 *   /skills    skills that can be used
 *   /trust     project settings waiting for approval
 *
 * Like the sibling command modules, the `SlashCommand`/`SlashCtx` shapes are
 * declared structurally so this file composes with the rest of the TUI
 * without a hard import cycle. Every host capability is optional and degrades
 * to a printed message, so the commands work against a minimal fake client.
 */

import { doctor } from '../../cli/doctor.ts';
import type { HooksConfig } from '../../config/extensions.ts';
import type { Untrusted } from '../../config/trust.ts';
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
  state(): { model: string; agent: string; mode: string; tokens?: { input: number; output: number } };
  setMode?(mode: string): void;
  /** Run a side question without touching session history; resolves to the answer text. */
  btw?(text: string): Promise<string>;
  /** Current task checklist, when the host tracks one. */
  tasks?(): TaskItem[] | null | Promise<TaskItem[] | null>;
  agentList?(): Array<{ name: string; description?: string; source: string }>;
  skillList?(): Promise<Array<{ name: string; description?: string }>>;
  mcpStatus?(): Array<{ name: string; state: string; where: string; tools: string[]; error?: string }>;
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
  /** Whether the user interrupted the turn that just ended. */
  interrupted?(): boolean;
  /** Whether a turn is running now. */
  busy?(): boolean;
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
  async run(_args, ctx) {
    const items = (await ctx.client.tasks?.()) ?? null;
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
/* Goals, plan and account                                             */
/* ------------------------------------------------------------------ */

/** Goals set or resumed by the user in this process, by folder. */
const confirmedGoals = new Set<string>();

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
      ctx.print(g.formatGoalStatus(existing));
      if (existing && existing.status === 'active' && args.trim() === '') {
        // The goal file may have come with the project, and its check is a command.
        if (existing.verifyCommand === null || confirmedGoals.has(cwd)) await pursueGoal(ctx, cwd);
        else ctx.print('/goal resume continues it, and runs its check after every turn.');
        return;
      }
      if (!existing) ctx.print('Set one: /goal <objective>  (e.g. /goal migrate auth, tests green)');
      return;
    }
    if (cmd.kind === 'clear') { ctx.print(g.clearGoal(cwd) ? 'Goal cleared.' : 'No goal to clear.'); return; }
    if (cmd.kind === 'pause' || cmd.kind === 'resume') {
      if (!existing) { notify(ctx, 'no goal set — /goal <objective>', 'error'); return; }
      const next = cmd.kind === 'pause' ? g.pauseGoal(existing) : g.resumeGoal(existing);
      g.saveGoal(cwd, next); ctx.print(g.formatGoalStatus(next));
      if (cmd.kind === 'resume') await pursueGoal(ctx, cwd);
      return;
    }
    const goal = g.createGoal(cmd.objective, {
      criteria: cmd.criteria, maxIterations: cmd.maxIterations, tokenBudget: cmd.tokenBudget,
      verifyCommand: cmd.verifyCommand ?? g.detectVerifyCommand(cwd) ?? undefined,
    });
    g.saveGoal(cwd, goal);
    ctx.print(g.formatGoalStatus(goal));
    await pursueGoal(ctx, cwd);
  },
};

async function pursueGoal(ctx: SlashCtx, cwd: string): Promise<void> {
  if (typeof ctx.submit !== 'function') {
    ctx.print('Goal saved to .argonaut/goal.json — type /goal to start it.');
    return;
  }
  if (ctx.busy?.()) return notify(ctx, 'wait for the current turn to end, then type /goal', 'error');
  confirmedGoals.add(cwd);
  const { runGoal } = await import('../../core/goal-runner.ts');
  await runGoal({
    cwd,
    submit: async (text) => ctx.submit!(text),
    tokens: () => {
      const used = ctx.client.state?.().tokens;
      return used ? used.input + used.output : 0;
    },
    interrupted: () => ctx.interrupted?.() ?? false,
    say: (text) => ctx.print(text),
  });
}

export const cloudCommand: SlashCommand = {
  name: 'cloud',
  description: 'Run a task on a cloud computer: /cloud [task | list | watch | pull | stop]',
  args: '[task | list | watch | pull | stop]',
  async run(args, ctx) {
    const { cloudMain } = await import('../../cli/cloud.ts');
    const dryRun = /(?:^|\s)--dry-run$/.test(args.trim());
    const text = args.trim().replace(/\s*--dry-run$/, '');
    await cloudMain([...(dryRun ? ['--dry-run'] : []), '--', text], { follow: false, cwd: ctx.cwd ?? process.cwd(), out: (s) => ctx.print(s.trimEnd()), err: (s) => notify(ctx, s.trim(), 'error') });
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

function row(name: string, about: string | undefined): string {
  return `  ${name}${about ? `: ${about.split('\n')[0]}` : ''}`;
}

export const agentsCommand: SlashCommand = {
  name: 'agents',
  description: 'List the agents you and the model can use',
  run(_args, ctx) {
    const agents = ctx.client.agentList?.() ?? [];
    if (agents.length === 0) return ctx.print('No agents.');
    ctx.print(agents.map((a) => row(a.source === 'builtin' ? a.name : `${a.name} (${a.source})`, a.description)).join('\n'));
  },
};

export const mcpCommand: SlashCommand = {
  name: 'mcp',
  description: 'Show MCP servers and their tools',
  run(_args, ctx) {
    const servers = ctx.client.mcpStatus?.() ?? [];
    if (servers.length === 0) return ctx.print('No MCP servers. Add one in your shell: argonaut mcp add <name> <command or URL>');
    for (const s of servers) {
      ctx.print(row(`${s.name} (${s.state})`, s.error ?? s.where));
      if (s.tools.length > 0) ctx.print(`    ${s.tools.join(', ')}`);
    }
  },
};

export const skillsSlashCommand: SlashCommand = {
  name: 'skills',
  description: 'List the skills the model can use',
  async run(_args, ctx) {
    const skills = (await ctx.client.skillList?.()) ?? [];
    if (skills.length === 0) return ctx.print('No skills. Add one in your shell: argonaut skills add <source>');
    ctx.print(skills.map((s) => row(s.name, s.description)).join('\n'));
  },
};

export const hooksCommand: SlashCommand = {
  name: 'hooks',
  description: 'List the hooks that are active',
  run(_args, ctx) {
    const loaded = ctx.client.config as { config?: { hooks?: HooksConfig } } | undefined;
    const rows = Object.entries(loaded?.config?.hooks ?? {}).flatMap(([event, matchers]) =>
      matchers.flatMap((m) => m.hooks.map((h) => row(m.matcher ? `${event} (${m.matcher})` : event, h.command))),
    );
    ctx.print(rows.length > 0 ? rows.join('\n') : 'No hooks. Add them under "hooks" in settings.json.');
  },
};

export const trustCommand: SlashCommand = {
  name: 'trust',
  description: 'Show project settings that were ignored until you approve them',
  run(_args, ctx) {
    const pending = (ctx.client.config as { untrusted?: Untrusted[] } | undefined)?.untrusted ?? [];
    if (pending.length === 0) return ctx.print('Nothing was ignored.');
    for (const u of pending) ctx.print([u.path, ...u.items.map((i) => `  ${i}`)].join('\n'));
    ctx.print('To approve, run `argonaut trust` in your shell and start again.');
  },
};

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
  mcpCommand,
  skillsSlashCommand,
  hooksCommand,
  trustCommand,
];

export function registerMiscCommands(registry: SlashRegistryLike): void {
  for (const c of miscCommands) registry.register(c);
}
