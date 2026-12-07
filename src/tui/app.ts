// App orchestrator: frame loop, key dispatch order, dialog stack, toasts.
// Sibling wave-2 modules are imported type-only; runtime implementations are
// injectable via AppDeps (tests use stubs) or lazily loaded defaults.
import type { RawTerm } from './term/raw'
import type { TermCaps } from './term/caps'
import type { CellBuffer, Style } from './term/buffer'
import { Renderer } from './term/renderer'
import type { KeyEvent } from './term/keys'
import type { Action } from './keybinds'
import type { Component, Dialog, RenderCtx, Rect } from './ui/component'
import type { Theme } from './theme'
import type { TuiConfig } from './tuiconfig'
import type { TuiClient } from './client'

export interface Toast {
  msg: string
  kind: 'info' | 'error'
  until: number
}

export interface AppDeps {
  createBuffer(cols: number, rows: number): CellBuffer
  renderer?: Pick<Renderer, 'frame'> & { toAnsi?(buf: CellBuffer): string }
  parseKeys(data: Uint8Array): KeyEvent[]
  matchBinds(seq: KeyEvent[]): Action | null
  theme: Theme
  leaderDelayMs?: number
  toastTtlMs?: number
}

const DEFAULT_TOAST_TTL = 3500
const DEFAULT_LEADER_DELAY = 300

function isLeaderStart(e: KeyEvent): boolean {
  return e.mods.includes('ctrl') || e.mods.includes('alt') || e.key === 'esc'
}

export class App {
  readonly client: TuiClient
  readonly term: RawTerm
  readonly caps: TermCaps
  tui: TuiConfig

  deps: AppDeps
  editor: Component | null = null
  components: Component[] = []
  dialogs: Dialog[] = []
  toasts: Toast[] = []
  dirty = true
  running = false

  /** Optional hook: return true if the action was handled (skips default toast). */
  onAction: ((a: Action) => boolean) | null = null
  /** Re-render the timeline from the session's messages, after a rollback changed them. */
  refreshConversation: (() => Promise<void>) | null = null

  private pendingSeq: KeyEvent[] = []
  private leaderTimer: ReturnType<typeof setTimeout> | null = null
  private quitResolve: (() => void) | null = null
  private quitRequested = false
  private exitCode = 0
  private dataOff: (() => void) | null = null
  private resizeOff: (() => void) | null = null
  private frameTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    client: TuiClient,
    term: RawTerm,
    caps: TermCaps,
    tui: TuiConfig,
    deps?: AppDeps,
  ) {
    this.client = client
    this.term = term
    this.caps = caps
    this.tui = tui
    this.deps = deps as AppDeps
    this.dataOff = this.term.onData((d) => {
      for (const e of this.deps.parseKeys(d)) this.handleKey(e)
    })
    this.resizeOff = this.term.onResize(() => {
      this.dirty = true
    })
  }

  // ---- lifecycle -----------------------------------------------------------

  async run(): Promise<number> {
    if (!this.deps) this.deps = await loadDefaultDeps(this.tui)
    this.deps.renderer ??= new Renderer(this.term, this.caps)
    this.running = true
    await this.term.enter()
    this.frameTimer = setInterval(() => this.tick(), 16)
    if (this.quitRequested) {
      // quit() was called before run(); resolve immediately
    } else {
      await new Promise<void>((res) => {
        this.quitResolve = res
      })
    }
    if (this.frameTimer) clearInterval(this.frameTimer)
    this.dataOff?.()
    this.resizeOff?.()
    this.running = false
    await this.term.exit()
    return this.exitCode
  }

  /**
   * Hot reload: adopt a new tui.jsonc. Keybinds and theme are rebuilt from it; the
   * next frame draws with them.
   */
  async applyTuiConfig(tui: TuiConfig): Promise<void> {
    this.tui = tui
    this.deps = await loadDefaultDeps(tui)
    this.dirty = true
  }

  quit(code = 0): void {
    this.exitCode = code
    this.quitRequested = true
    const res = this.quitResolve
    this.quitResolve = null
    res?.()
  }

  tick(): void {
    this.pruneToasts(Date.now())
    if (this.dirty) {
      this.dirty = false
      this.draw()
    }
  }

  // ---- structure -----------------------------------------------------------

  pushComponent(c: Component): void {
    this.components.push(c)
    this.dirty = true
  }

  removeComponent(c: Component): void {
    const i = this.components.indexOf(c)
    if (i >= 0) this.components.splice(i, 1)
    this.dirty = true
  }

  setEditor(c: Component | null): void {
    this.editor = c
    this.dirty = true
  }

  openDialog(d: Dialog): void {
    this.dialogs.push(d)
    d.rect = this.dialogRect()
    this.dirty = true
  }

  closeDialog(): void {
    this.dialogs.pop()
    this.dirty = true
  }

  topDialog(): Dialog | null {
    return this.dialogs[this.dialogs.length - 1] ?? null
  }

  toast(msg: string, kind: 'info' | 'error' = 'info'): void {
    const ttl = this.deps?.toastTtlMs ?? DEFAULT_TOAST_TTL
    this.toasts.push({ msg, kind, until: Date.now() + ttl })
    this.dirty = true
  }

  pruneToasts(now: number): void {
    const before = this.toasts.length
    this.toasts = this.toasts.filter((t) => t.until > now)
    if (this.toasts.length !== before) this.dirty = true
  }

  // ---- key dispatch --------------------------------------------------------

  handleKey(e: KeyEvent): void {
    // 1. focused dialog
    const d = this.topDialog()
    if (d) {
      const consumed = d.onKey ? d.onKey(e) : false
      if (consumed === true) {
        this.dirty = true
        return
      }
      if (e.key === 'esc') {
        this.closeDialog()
        return
      }
    }

    // 2. focused component (topmost visible first)
    for (let i = this.components.length - 1; i >= 0; i--) {
      const c = this.components[i]
      if (!c || c.visible === false) continue
      const consumed = c.onKey ? c.onKey(e) : false
      if (consumed === true) {
        this.clearPending()
        this.dirty = true
        return
      }
    }

    // 3. global keybinds (with leader-sequence buffering)
    this.pendingSeq.push(e)
    const action = this.deps.matchBinds(this.pendingSeq)
    if (action) {
      this.clearPending()
      this.handleAction(action)
      return
    }
    if (this.pendingSeq.length === 1 && isLeaderStart(e)) {
      // could be the start of a leader sequence like 'ctrl+x u'
      if (this.leaderTimer) clearTimeout(this.leaderTimer)
      const delay = this.deps.leaderDelayMs ?? DEFAULT_LEADER_DELAY
      this.leaderTimer = setTimeout(() => this.flushPending(), delay)
      return
    }
    this.flushPending()
  }

  private flushPending(): void {
    if (this.leaderTimer) {
      clearTimeout(this.leaderTimer)
      this.leaderTimer = null
    }
    const seq = this.pendingSeq
    this.pendingSeq = []
    // 4. input editor gets whatever no one else consumed
    for (const e of seq) {
      if (this.editor && this.editor.onKey) this.editor.onKey(e)
    }
    this.dirty = true
  }

  private clearPending(): void {
    if (this.leaderTimer) {
      clearTimeout(this.leaderTimer)
      this.leaderTimer = null
    }
    this.pendingSeq = []
  }

  private handleAction(a: Action): void {
    if (a === 'quit') {
      this.quit(0)
      return
    }
    if (this.onAction && this.onAction(a)) return
    this.toast(a, 'info')
  }

  // ---- rendering -----------------------------------------------------------

  private dialogRect(): Rect {
    const { cols, rows } = this.term.size()
    const w = Math.max(10, Math.min(cols - 4, 64))
    const h = Math.max(3, Math.min(rows - 4, 20))
    return {
      x: Math.max(0, Math.floor((cols - w) / 2)),
      y: Math.max(0, Math.floor((rows - h) / 2)),
      w,
      h,
    }
  }

  draw(): void {
    const { cols, rows } = this.term.size()
    const buf = this.deps.createBuffer(cols, rows)
    buf.clear()
    const top = this.topDialog()
    const ctx: RenderCtx = { buf, theme: this.deps.theme, focused: true, now: Date.now() }

    for (const c of this.components) {
      if (c.visible === false) continue
      if (!c.rect) c.rect = { x: 0, y: 0, w: cols, h: rows }
      c.render(ctx)
    }

    this.dialogs.forEach((d, i) => {
      if (!d.rect) d.rect = this.dialogRect()
      d.render({ ...ctx, focused: d === top && i === this.dialogs.length - 1 })
    })

    // toasts: top-right pills, newest at the top
    const tc = (k: string) => this.deps.theme?.colors?.[k] ?? k
    let ty = 0
    for (let i = this.toasts.length - 1; i >= 0 && ty < rows - 3; i--) {
      const t = this.toasts[i]
      if (!t) continue
      const label = ` ${t.kind === 'error' ? '✕' : '•'} ${t.msg} `
      const text = label.length > cols - 2 ? label.slice(0, Math.max(0, cols - 3)) + '… ' : label
      const x = Math.max(0, cols - text.length - 1)
      buf.text(x, ty, text, t.kind === 'error' ? { fg: '#ffffff', bg: tc('error'), bold: true } : { fg: tc('fg'), bg: tc('sel') })
      ty++
    }

    const r = this.deps.renderer
    if (r) {
      if (r.toAnsi) this.term.write(r.toAnsi(buf))
      else r.frame(buf)
    }
  }
}

/** Lazily load the real wave-2 runtime modules (used when deps are not injected). */
export async function loadDefaultDeps(tui?: TuiConfig): Promise<AppDeps> {
  const [{ CellBuffer }, { KeyParser }, { KeybindMap }, { themeFor }] = await Promise.all([
    import('./term/buffer'),
    import('./term/keys'),
    import('./keybinds'),
    import('./theme'),
  ])
  const parser = new KeyParser()
  const binds = new KeybindMap(tui?.keybinds)
  const theme = themeFor(tui?.theme)
  return {
    theme,
    createBuffer: (cols, rows) => new CellBuffer(cols, rows),
    parseKeys: (d) => parser.push(d),
    matchBinds: (seq) => binds.match(seq),
  }
}
