/**
 * The main screen: timeline above, prompt editor, status bar on the last row.
 *
 * The screen owns no state. The timeline is filled from the run loop's host
 * callbacks, the editor submits to the run loop, and the status bar reads the
 * client. `mountScreen` wires those together on an App.
 */
import type { TuiClient } from './client.ts';
import type { Theme } from './theme.ts';
import type { RenderCtx } from './ui/component.ts';
import { Component } from './ui/component.ts';
import { Timeline } from './components/timeline.ts';
import { RichRenderer } from './components/rich.ts';
import type { ToolState } from './components/rich.ts';
import type { Message } from '../core/types.ts';
import { SlashRegistry } from './commands/registry.ts';
import type { SlashCommand } from './commands/registry.ts';
import { registerEditCommands } from './commands/edit.ts';
import { registerSessionCommands } from './commands/session.ts';
import { registerModelCommands } from './commands/model.ts';
import { registerConfigCommands } from './commands/config.ts';
import { registerMiscCommands } from './commands/misc.ts';
import { StatusBar, prettyModel } from './components/statusbar.ts';
import { Editor } from './input/editor.ts';
import type { EditorKey } from './input/editor.ts';
import { TuiRunLoop } from './runloop.ts';
import type { RunLoopHost } from './runloop.ts';
import { themeFor } from './theme.ts';
import type { TuiConfig } from './tuiconfig.ts';
import type { KeyEvent } from './term/keys.ts';
import { PaletteDialog } from './dialogs/palette.ts';
import { loginTip } from '../cli/login-tip.ts';

const PROMPT_GLYPH = '❯ ';
const PROMPT_WIDTH = 2;
const EDITOR_MAX_ROWS = 5;
const EDITOR_MIN_ROWS = 1;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Screen extends Component {
  readonly timeline: Timeline;
  readonly status: StatusBar;
  readonly editor: Editor;
  readonly tools = new Map<string, ToolState>();
  /** When a turn started, or null while idle. */
  busySince: number | null = null;
  /** Shown in the welcome card. */
  cwd = '';
  /** False when signed out on an Argo model: anon free models, login unlocks more. */
  signedIn = true;
  private readonly client: TuiClient;

  constructor(theme: Theme, client: TuiClient) {
    super();
    this.client = client;
    this.timeline = new Timeline(theme, new RichRenderer(this.tools));
    this.status = new StatusBar(client);
    this.editor = new Editor();
  }

  override render(ctx: RenderCtx): void {
    const { buf, theme } = ctx;
    const w = buf.cols;
    const h = buf.rows;
    const col = (k: string) => theme.colors[k] ?? theme.colors.fg!;
    const statusY = Math.max(0, h - 1);
    const textRows = Math.max(1, this.editor.value().split('\n').length);
    const editorRows = Math.min(EDITOR_MAX_ROWS, Math.max(EDITOR_MIN_ROWS, textRows));
    const bottomRule = statusY - 1;
    const editorY = bottomRule - editorRows;
    const topRule = editorY - 1;
    const busyY = topRule - 1;

    buf.fill(0, 0, w, h, ' ', {});
    const timelineH = Math.max(0, busyY);
    this.timeline.rect = { x: 1, y: 0, w: Math.max(0, w - 2), h: timelineH };
    this.editor.rect = { x: PROMPT_WIDTH + 1, y: editorY, w: Math.max(0, w - PROMPT_WIDTH - 2), h: editorRows };
    this.status.rect = { x: 1, y: statusY, w: Math.max(0, w - 2), h: 1 };

    if (this.timeline.size() === 0) this.welcome(ctx, timelineH);
    else this.timeline.render(ctx);

    if (this.busySince !== null && busyY >= 0) {
      const secs = Math.floor((ctx.now - this.busySince) / 1000);
      const frame = SPINNER[Math.floor(ctx.now / 80) % SPINNER.length]!;
      buf.text(1, busyY, frame + ' ', { fg: col('accent') });
      buf.text(3, busyY, 'Working…', { fg: col('accent'), bold: true });
      buf.text(12, busyY, ` ${secs}s · esc to interrupt`, { fg: col('muted') });
    }

    const rule = '─'.repeat(Math.max(0, w));
    if (topRule >= 0) buf.text(0, topRule, rule, { fg: col('border') });
    buf.text(0, bottomRule, rule, { fg: col('border') });
    buf.text(1, editorY, PROMPT_GLYPH, { fg: col('accent'), bold: true });
    this.editor.render(ctx);
    if (!this.editor.value()) {
      buf.text(PROMPT_WIDTH + 1, editorY, 'Ask Argonaut to build, fix or explain anything', { fg: col('muted'), dim: true });
    }
    this.status.render(ctx);
  }

  private welcome(ctx: RenderCtx, rows: number): void {
    const { buf, theme } = ctx;
    const col = (k: string) => theme.colors[k] ?? theme.colors.fg!;
    const st = this.client.state();
    const inner = Math.min(64, Math.max(20, buf.cols - 6));
    const lines: Array<[string, Record<string, unknown>]> = [
      ['', {}],
      ['✦ Argonaut', { fg: col('accent'), bold: true }],
      ['The uncensored coding agent, by Argo.', { fg: col('fg') }],
      ['', {}],
      [`model   ${prettyModel(st.model)}`, { fg: col('muted') }],
      [`folder  ${(this.cwd || process.cwd()).replace(process.env.HOME ?? '\0', '~')}`, { fg: col('muted') }],
      ['', {}],
      ...(this.signedIn
        ? ([['/help commands · /model switch model · esc interrupt', { fg: col('muted'), dim: true }]] as Array<[string, Record<string, unknown>]>)
        : ([['Free no login: Qwen 10M/day, Sol 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day. /login = 20M/day each', { fg: col('accent'), bold: true }]] as Array<[string, Record<string, unknown>]>)),
      ['', {}],
    ];
    const top = Math.max(0, Math.min(1, rows - lines.length - 2));
    const x = 2;
    if (rows < lines.length + 2) return;
    buf.text(x, top, '╭' + '─'.repeat(inner) + '╮', { fg: col('border') });
    lines.forEach(([t, style], i) => {
      const y = top + 1 + i;
      buf.text(x, y, '│', { fg: col('border') });
      const clipped = t.length > inner - 4 ? t.slice(0, inner - 5) + '…' : t;
      buf.text(x + 3, y, clipped, style as never);
      buf.text(x + inner + 1, y, '│', { fg: col('border') });
    });
    buf.text(x, top + lines.length + 1, '╰' + '─'.repeat(inner) + '╯', { fg: col('border') });
  }

  override onKey(e: KeyEvent): boolean {
    const editorKey: EditorKey = { key: e.key, char: e.char, ctrl: e.mods.includes('ctrl'), alt: e.mods.includes('alt'), shift: e.mods.includes('shift') };
    if (this.editor.onKey(editorKey)) return true;
    return this.timeline.onKey(e) === true;
  }
}

/** The subset of App the screen needs. */
export interface ScreenHost {
  toast(msg: string, kind?: 'info' | 'error'): void;
  openDialog?(d: unknown): void;
  closeDialog?(): void;
  pushComponent(c: Component): void;
  dirty: boolean;
  onAction: ((a: string) => boolean) | null;
  refreshConversation: (() => Promise<void>) | null;
}

/**
 * Put the screen on the App and connect it to a run loop. Returns a stop function
 * that detaches the run loop from the bus.
 */
/** Every built-in slash command, registered once per screen. */
function slashRegistry(): SlashRegistry {
  const registry = new SlashRegistry();
  registerEditCommands(registry);
  registerSessionCommands(registry);
  registerModelCommands(registry);
  registerConfigCommands(registry);
  registerMiscCommands(registry);
  return registry;
}

/** The command a `/name args` line runs, or null when the line is an ordinary prompt. */
function slashCommandFor(text: string, registry: SlashRegistry): SlashCommand | null {
  const match = /^\/([A-Za-z][\w-]*)(\s|$)/.exec(text.trim());
  if (!match) return null;
  return registry.get(match[1]!) ?? null;
}

export function mountScreen(
  app: ScreenHost,
  client: TuiClient,
  tui: TuiConfig,
  initialPrompt?: string,
): () => void {
  const screen = new Screen(themeFor(tui.theme), client);

  const host: RunLoopHost = {
    // Errors stay in the conversation; a toast that fades is easy to miss.
    toast: (msg, kind) => (kind === 'error' ? info(msg.replace('`argonaut login`', '/login').replace('`argonaut logout`', '/logout'), 'error') : app.toast(msg, kind)),
    appendMessage: (m) => screen.timeline.append(m),
    updateMessage: (m) => screen.timeline.update(m),
    setBusy: (busy) => {
      screen.busySince = busy ? Date.now() : null;
      if (busy && !ticker) ticker = setInterval(() => (app.dirty = true), 80);
      if (!busy && ticker) {
        clearInterval(ticker);
        ticker = null;
      }
      app.dirty = true;
    },
    onToolStart: (e) => {
      screen.tools.set(e.callId, { status: 'running' });
      screen.timeline.refresh();
      app.dirty = true;
    },
    onToolProgress: (e) => {
      const running = screen.tools.get(e.callId);
      if (running?.status !== 'running') return;
      running.output = e.text;
      screen.timeline.refresh();
      app.dirty = true;
    },
    onToolEnd: (e) => {
      screen.tools.set(e.callId, { status: e.isError ? 'error' : 'success', output: e.output?.text ?? '', durationMs: e.durationMs });
      screen.timeline.refresh();
      app.dirty = true;
    },
    onAnswered: () => {
      void loginTip({ model: client.state().model, command: '/login' }).then((tip) => tip && info(tip));
    },
  };
  let ticker: ReturnType<typeof setInterval> | null = null;
  let infoSeq = 0;
  let lastInfo: { m: Message; at: number } | null = null;
  // Lines a command prints in one go become one block in the conversation.
  const info = (line: string, kind: 'info' | 'error' = 'info') => {
    const now = Date.now();
    if (kind === 'error') {
      screen.timeline.append({ id: `err-${now}-${infoSeq++}`, sessionId: '', role: 'system', parts: [{ type: 'text', text: line }], createdAt: now });
      lastInfo = null;
      app.dirty = true;
      return;
    }
    if (lastInfo && now - lastInfo.at < 200) {
      const part = lastInfo.m.parts[0] as { type: 'text'; text: string };
      lastInfo.m = { ...lastInfo.m, parts: [{ type: 'text', text: part.text + '\n' + line }] };
      lastInfo.at = now;
      screen.timeline.update(lastInfo.m);
    } else {
      const m: Message = { id: `info-${now}-${infoSeq++}`, sessionId: '', role: 'system', parts: [{ type: 'text', text: line }], createdAt: now };
      lastInfo = { m, at: now };
      screen.timeline.append(m);
    }
    app.dirty = true;
  };
  const runloop = new TuiRunLoop(client, host);

  const slash = slashRegistry();
  screen.editor.onSubmit = (text) => {
    screen.editor.clear();
    const command = slashCommandFor(text, slash);
    if (command) {
      const args = text.trim().slice(command.name.length + 1).trim();
      void Promise.resolve(
        command.run(args, { app, client, print: info, cwd: (client as { cwd?: string }).cwd, registry: slash, submit: (t: string) => runloop.submit(t), interrupted: () => runloop.wasInterrupted, busy: () => runloop.isBusy() } as never),
      ).catch((err: unknown) => app.toast?.(err instanceof Error ? err.message : String(err), 'error'));
      return;
    }
    void runloop.submit(text);
  };

  const runSlash = (name: string, args = '') => {
    const command = slash.get(name);
    if (!command) return false;
    void Promise.resolve(command.run(args, { app, client, print: info, cwd: (client as { cwd?: string }).cwd, registry: slash, submit: (t: string) => runloop.submit(t), interrupted: () => runloop.wasInterrupted, busy: () => runloop.isBusy() } as never)).catch(
      (err: unknown) => app.toast?.(err instanceof Error ? err.message : String(err), 'error'),
    );
    return true;
  };

  const prevAction = app.onAction;
  app.onAction = (action) => {
    if (action === 'interrupt') {
      runloop.cancel();
      return true;
    }
    // ctrl+x m: model picker (same path as /model).
    if (action === 'model_picker') return runSlash('model');
    // ctrl+p: command palette over slash commands + keybind actions.
    if (action === 'palette' && typeof app.openDialog === 'function') {
      const dialog = new PaletteDialog({
        commands: slash.list().map((c) => ({ name: c.name, description: c.description, args: c.args })),
        onSelect: (result) => {
          app.closeDialog?.();
          if (result.kind === 'command') runSlash(result.name, result.args);
          else if (result.action !== 'palette') app.onAction?.(result.action);
        },
      });
      void dialog.result.then(() => app.closeDialog?.());
      app.openDialog(dialog);
      return true;
    }
    return prevAction ? prevAction(action) : false;
  };

  app.refreshConversation = async () => {
    const messages = await client.activeMessages();
    screen.timeline.clear();
    for (const m of messages) screen.timeline.append(m);
    app.dirty = true;
  };

  (app as { onSignedIn?: () => void }).onSignedIn = () => {
    screen.signedIn = true;
    app.dirty = true;
  };
  if ((client.state().model ?? '').startsWith('argo/')) {
    void import('../providers/argo.ts')
      .then(async ({ loadSignIn }) => {
        const { getKeychain } = await import('../core/keychain.ts');
        screen.signedIn = (await loadSignIn(getKeychain())) !== null;
        app.dirty = true;
      })
      .catch(() => {});
  }

  app.pushComponent(screen);
  // First-task menu pick: submit once the TUI frame loop is up.
  if (initialPrompt?.trim()) {
    setTimeout(() => void runloop.submit(initialPrompt), 50);
  }
  return () => {
    if (ticker) clearInterval(ticker);
    runloop.dispose();
  };
}
