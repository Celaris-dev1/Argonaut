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
import { SlashRegistry } from './commands/registry.ts';
import type { SlashCommand } from './commands/registry.ts';
import { registerEditCommands } from './commands/edit.ts';
import { registerSessionCommands } from './commands/session.ts';
import { registerModelCommands } from './commands/model.ts';
import { registerConfigCommands } from './commands/config.ts';
import { registerMiscCommands } from './commands/misc.ts';
import { StatusBar } from './components/statusbar.ts';
import { Editor } from './input/editor.ts';
import type { EditorKey } from './input/editor.ts';
import { TuiRunLoop } from './runloop.ts';
import type { RunLoopHost } from './runloop.ts';
import { themeFor } from './theme.ts';
import type { TuiConfig } from './tuiconfig.ts';
import type { KeyEvent } from './term/keys.ts';

const PROMPT_GLYPH = '› ';
const PROMPT_WIDTH = 2;
const EDITOR_MAX_ROWS = 5;
const EDITOR_MIN_ROWS = 3;

export class Screen extends Component {
  readonly timeline: Timeline;
  readonly status: StatusBar;
  readonly editor: Editor;

  constructor(theme: Theme, client: TuiClient) {
    super();
    this.timeline = new Timeline(theme);
    this.status = new StatusBar(client);
    this.editor = new Editor();
  }

  override render(ctx: RenderCtx): void {
    // The whole frame: the App gives every component a box, but the screen always
    // covers the buffer it is drawn into.
    const w = ctx.buf.cols;
    const h = ctx.buf.rows;
    const statusY = Math.max(0, h - 1);
    const editorRows = Math.min(EDITOR_MAX_ROWS, Math.max(EDITOR_MIN_ROWS, h - 2));
    const editorY = Math.max(0, statusY - editorRows);

    this.timeline.rect = { x: 0, y: 0, w, h: editorY };
    this.editor.rect = { x: PROMPT_WIDTH, y: editorY, w: Math.max(0, w - PROMPT_WIDTH), h: editorRows };
    this.status.rect = { x: 0, y: statusY, w, h: 1 };

    this.timeline.render(ctx);
    ctx.buf.text(0, editorY, PROMPT_GLYPH);
    this.editor.render(ctx);
    this.status.render(ctx);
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

export function mountScreen(app: ScreenHost, client: TuiClient, tui: TuiConfig): () => void {
  const screen = new Screen(themeFor(tui.theme), client);

  const host: RunLoopHost = {
    toast: (msg, kind) => app.toast(msg, kind),
    appendMessage: (m) => screen.timeline.append(m),
    updateMessage: (m) => screen.timeline.update(m),
    setBusy: () => {
      app.dirty = true;
    },
  };
  const runloop = new TuiRunLoop(client, host);

  const slash = slashRegistry();
  screen.editor.onSubmit = (text) => {
    screen.editor.clear();
    const command = slashCommandFor(text, slash);
    if (command) {
      const args = text.trim().slice(command.name.length + 1).trim();
      void Promise.resolve(
        command.run(args, { app, client, print: (line) => app.toast?.(line, 'info') }),
      ).catch((err: unknown) => app.toast?.(err instanceof Error ? err.message : String(err), 'error'));
      return;
    }
    void runloop.submit(text);
  };

  const prevAction = app.onAction;
  app.onAction = (action) => {
    if (action === 'interrupt') {
      runloop.cancel();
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

  app.pushComponent(screen);
  return () => runloop.dispose();
}
