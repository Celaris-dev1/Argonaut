/**
 * cmd-model — the model/session status slash commands.
 *
 * Owns: /model /agent /mode /effort /compact [focus] /context /cost /status
 *
 * These commands are thin adapters over TuiClient: they validate arguments,
 * forward to the client, and print human-readable feedback through the
 * SlashCtx printer. No I/O happens here beyond what the client itself does,
 * so everything is testable with a fake client.
 *
 * The command/registry interfaces are declared structurally (matching the
 * wave-2 shared contract) so this module composes with the rest of the TUI
 * without a hard import cycle.
 */

import { BUNDLED_MODELS, isArgoPaid, isPaidPlan, sortModelsForPicker } from '../../providers/models.ts';
import { ModelPickerDialog } from '../dialogs/model.ts';
import { prettyModel } from '../components/statusbar.ts';
import type { EffortLevel, ModelInfo, PermissionMode, Usage } from '../../core/types.ts';

/* ------------------------------------------------------------------ */
/* Shared slash-command vocabulary (structural, per contract §6)       */
/* ------------------------------------------------------------------ */

export interface SlashCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: SlashCtx): Promise<void> | void;
}

/** The slice of App that status/model commands need. */
export interface SlashApp {
  toast?(msg: string, kind?: 'info' | 'error'): void;
  openDialog?(d: unknown): void;
}

/** The slice of TuiClient that these commands need. */
export interface SlashClient {
  setModel(spec: string): void;
  setAgent(name: string): void;
  setMode(m: PermissionMode): void;
  setEffort(e: EffortLevel): void;
  compact(focus?: string): Promise<void>;
  state(): {
    model: string;
    agent: string;
    mode: PermissionMode;
    sessionCost: number;
    contextUsedPct: number;
    tokens: Usage;
    gitBranch: string;
    /** Signed-in Argo plan name, when known. */
    plan?: string;
  };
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

const MODES: readonly PermissionMode[] = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'];
const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];

function firstArg(args: string): string {
  return args.trim().split(/\s+/)[0] ?? '';
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function fmtUsd(n: number): string {
  return `$${(Number.isFinite(n) ? n : 0).toFixed(4)}`;
}

function fmtTokens(u: Usage): string {
  const total = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return `${fmtNum(u.input ?? 0)} in / ${fmtNum(u.output ?? 0)} out (${fmtNum(total)} total)`;
}

/** Fire a toast when the host app supports it; printing always happens. */
function notify(ctx: SlashCtx, msg: string, kind: 'info' | 'error' = 'info'): void {
  ctx.print(msg);
  try {
    ctx.app.toast?.(msg, kind);
  } catch {
    /* toast is best-effort */
  }
}

/* ------------------------------------------------------------------ */
/* /model                                                              */
/* ------------------------------------------------------------------ */

export const modelCommand: SlashCommand = {
  name: 'model',
  description: 'Show or switch the active model',
  args: '[provider/model]',
  run(args, ctx) {
    const spec = args.trim();
    const app = ctx.app as { openDialog?: (d: unknown) => void; closeDialog?: () => void };
    if (spec === '' && typeof app.openDialog === 'function') {
      // A searchable menu: recommended Argo models first, then Argo free/paid, then own keys.
      const state = ctx.client.state();
      const current = state.model;
      const dialog = new ModelPickerDialog(
        sortModelsForPicker(BUNDLED_MODELS),
        current ? [current] : [],
        (chosen: string) => {
          ctx.client.setModel(chosen);
          notify(ctx, `Model: ${prettyModel(chosen)}`);
        },
        { current, plan: state.plan },
      );
      void dialog.result.then(() => app.closeDialog?.());
      app.openDialog(dialog);
      return;
    }
    if (spec === '') {
      notify(ctx, `model: ${ctx.client.state().model} (pass a spec to switch, e.g. /model anthropic/claude-sonnet-4)`);
      return;
    }
    ctx.client.setModel(spec);
    const plan = ctx.client.state().plan;
    if (spec.startsWith('argo/') && isArgoPaid(spec) && plan !== undefined && !isPaidPlan(plan)) {
      notify(
        ctx,
        `model set to ${prettyModel(spec)} \u2014 note: it needs Navigator/Desktop, so Argo will serve a substitute on your free plan. Upgrade: argoai.top/plans`,
      );
    } else {
      notify(ctx, `model set to ${prettyModel(spec)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/* /agent                                                              */
/* ------------------------------------------------------------------ */

export const agentCommand: SlashCommand = {
  name: 'agent',
  description: 'Show or switch the active agent',
  args: '[name]',
  run(args, ctx) {
    const name = args.trim();
    if (name === '') {
      notify(ctx, `agent: ${ctx.client.state().agent} (pass a name to switch, e.g. /agent plan)`);
      return;
    }
    ctx.client.setAgent(name);
    notify(ctx, `agent set to ${name}`);
  },
};

/* ------------------------------------------------------------------ */
/* /mode                                                               */
/* ------------------------------------------------------------------ */

export const modeCommand: SlashCommand = {
  name: 'mode',
  description: 'Show or set the permission mode',
  args: '[ask|accept-edits|plan|dont-ask|yolo]',
  run(args, ctx) {
    const raw = firstArg(args);
    if (raw === '') {
      const current = ctx.client.state().mode;
      notify(ctx, `mode: ${current} (options: ${MODES.join(', ')})`);
      return;
    }
    const mode = MODES.find((m) => m === raw || m.replace(/-/g, '') === raw.replace(/-/g, '').toLowerCase());
    if (!mode) {
      notify(ctx, `unknown mode "${raw}" — options: ${MODES.join(', ')}`, 'error');
      return;
    }
    ctx.client.setMode(mode);
    notify(ctx, `permission mode set to ${mode}`);
  },
};

/* ------------------------------------------------------------------ */
/* /effort                                                             */
/* ------------------------------------------------------------------ */

export const effortCommand: SlashCommand = {
  name: 'effort',
  description: 'Show or set the reasoning effort level',
  args: '[low|medium|high|max]',
  run(args, ctx) {
    const raw = firstArg(args);
    if (raw === '') {
      notify(ctx, `effort: (options: ${EFFORTS.join(', ')})`);
      return;
    }
    const effort = EFFORTS.find((e) => e === raw.toLowerCase());
    if (!effort) {
      notify(ctx, `unknown effort "${raw}" — options: ${EFFORTS.join(', ')}`, 'error');
      return;
    }
    ctx.client.setEffort(effort);
    notify(ctx, `effort set to ${effort}`);
  },
};

/* ------------------------------------------------------------------ */
/* /compact [focus]                                                    */
/* ------------------------------------------------------------------ */

export const compactCommand: SlashCommand = {
  name: 'compact',
  description: 'Summarize older history to free context space',
  args: '[focus]',
  async run(args, ctx) {
    const focus = args.trim() || undefined;
    await ctx.client.compact(focus);
    notify(ctx, focus ? `compacted (focus: ${focus})` : 'compacted');
  },
};

/* ------------------------------------------------------------------ */
/* /context                                                            */
/* ------------------------------------------------------------------ */

export const contextCommand: SlashCommand = {
  name: 'context',
  description: 'Show context window usage',
  run(_args, ctx) {
    const pct = ctx.client.state().contextUsedPct;
    const bar = barFor(pct);
    notify(ctx, `context: ${bar} ${fmtNum(pct)}% used`);
  },
};

function barFor(pct: number, width = 20): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const filled = Math.round((clamped / 100) * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
}

/* ------------------------------------------------------------------ */
/* /cost                                                               */
/* ------------------------------------------------------------------ */

export const costCommand: SlashCommand = {
  name: 'cost',
  description: 'Show session spend',
  run(_args, ctx) {
    notify(ctx, `cost: ${fmtUsd(ctx.client.state().sessionCost)} this session`);
  },
};

/* ------------------------------------------------------------------ */
/* /status                                                             */
/* ------------------------------------------------------------------ */

export const statusCommand: SlashCommand = {
  name: 'status',
  description: 'Show model, agent, mode, tokens, cost and git branch',
  run(_args, ctx) {
    const s = ctx.client.state();
    const lines = [
      `model:   ${s.model}`,
      `agent:   ${s.agent}`,
      `mode:    ${s.mode}`,
      `tokens:  ${fmtTokens(s.tokens)}`,
      `context: ${barFor(s.contextUsedPct)} ${fmtNum(s.contextUsedPct)}% used`,
      `cost:    ${fmtUsd(s.sessionCost)}`,
      `branch:  ${s.gitBranch || '(none)'}`,
    ];
    ctx.print(lines.join('\n'));
  },
};

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

/** All commands owned by this module, in registration order. */
export const modelCommands: SlashCommand[] = [
  modelCommand,
  agentCommand,
  modeCommand,
  effortCommand,
  compactCommand,
  contextCommand,
  costCommand,
  statusCommand,
];

/** Register every command in this set onto a slash registry. */
export function registerModelCommands(registry: SlashRegistryLike): void {
  for (const cmd of modelCommands) registry.register(cmd);
}

/** Convenience for the palette: model candidates the picker can offer. */
export function describeModel(m: ModelInfo): string {
  return `${m.provider}/${m.id}`;
}
