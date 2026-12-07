/**
 * ui-router: screen/dialog stack manager used by App.
 *
 * Owns a stack of routed entries (screens or dialogs), hands out result
 * promises for dialogs, and tracks focus so it can be restored when a
 * dialog is dismissed.
 */
import { Component } from './ui/component'
import type { Dialog, RenderCtx, ScreenName } from './ui/component'

export type { ScreenName }

/** A routed entry on the stack. */
export interface RouteEntry {
  /** Stable id, useful for replace-by-id or debugging. */
  id: string
  /** 'screen' for base screens, 'dialog' for modal overlays. */
  kind: 'screen' | 'dialog'
  /** Screen name when kind === 'screen'. */
  screen?: ScreenName
  /** The component that renders this entry. */
  component: Component
  /** Whether this entry holds keyboard focus (topmost focused entry wins). */
  focused: boolean
}

export interface RouteChange {
  type: 'push' | 'replace' | 'dismiss' | 'clear'
  entry?: RouteEntry
  /** Entry that regained focus after the change, if any. */
  focus?: RouteEntry
}

/** Result promise plumbing for dialogs. */
interface ResultSlot {
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
  settled: boolean
}

export class Router {
  private stack: RouteEntry[] = []
  private results = new Map<string, ResultSlot>()
  private listeners: Array<(c: RouteChange) => void> = []
  private nextId = 0

  /** Subscribe to stack changes; returns unsubscribe. */
  onChange(fn: (c: RouteChange) => void): () => void {
    this.listeners.push(fn)
    return () => {
      const i = this.listeners.indexOf(fn)
      if (i >= 0) this.listeners.splice(i, 1)
    }
  }

  entries(): readonly RouteEntry[] {
    return this.stack
  }

  top(): RouteEntry | undefined {
    return this.stack[this.stack.length - 1]
  }

  /** Topmost focused entry (searches down past unfocused overlays). */
  focused(): RouteEntry | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const entry = this.stack[i];
      if (entry?.focused) return entry
    }
    return undefined
  }

  /** True when a dialog is on top (input should route to it). */
  hasDialog(): boolean {
    const t = this.top()
    return !!t && t.kind === 'dialog'
  }

  /** Find an entry by id. */
  get(id: string): RouteEntry | undefined {
    return this.stack.find((e) => e.id === id)
  }

  /** Internal: push a pre-built entry, taking focus. */
  private pushEntry(entry: RouteEntry): RouteEntry {
    if (entry.focused) {
      const prevFocus = this.focused()
      if (prevFocus) prevFocus.focused = false
    }
    this.stack.push(entry)
    this.emit({ type: 'push', entry, focus: entry })
    return entry
  }

  /**
   * Push a screen onto the stack. Screens do not steal focus by default
   * unless `focused` is set (e.g. a full-screen takeover).
   */
  pushScreen(screen: ScreenName, component: Component, opts?: { id?: string; focused?: boolean }): RouteEntry {
    return this.pushEntry({
      id: opts?.id ?? `screen-${++this.nextId}`,
      kind: 'screen',
      screen,
      component,
      focused: opts?.focused ?? false,
    })
  }

  /**
   * Push a dialog. Returns the Dialog (its `result` promise is wired) and
   * takes focus; the previously focused entry is remembered for restore.
   */
  pushDialog(dialog: Dialog, opts?: { id?: string }): Dialog {
    const id = opts?.id ?? `dialog-${++this.nextId}`
    const slot: ResultSlot = { resolve: () => {}, reject: () => {}, settled: false }
    const entry: RouteEntry = { id, kind: 'dialog', component: dialog, focused: true }
    this.pushEntry(entry)
    this.results.set(id, slot)
    // Wire the dialog's own result promise if it exposes one.
    if ('result' in dialog && dialog.result instanceof Promise) {
      dialog.result.then(
        (v) => this.settle(id, v),
        (e) => this.settleError(id, e),
      )
    }
    return dialog
  }

  /**
   * Await a dialog's result. Resolves with the value passed to
   * `resolveDialog(id, value)` (or the dialog's own `result` promise),
   * rejects if cancelled via `cancelDialog(id, error)`.
   */
  result<T = unknown>(id: string): Promise<T> {
    const slot = this.results.get(id)
    if (!slot) return Promise.reject(new Error(`no dialog with id ${id}`))
    return new Promise<T>((resolve, reject) => {
      const origResolve = slot.resolve
      const origReject = slot.reject
      slot.resolve = (v) => {
        origResolve(v)
        resolve(v as T)
      }
      slot.reject = (e) => {
        origReject(e)
        reject(e)
      }
    })
  }

  /** Resolve a dialog's result and dismiss it. */
  resolveDialog(id: string, value: unknown): void {
    this.settle(id, value)
    this.dismissDialog(id)
  }

  /** Reject a dialog's result and dismiss it. */
  cancelDialog(id: string, error?: unknown): void {
    this.settleError(id, error ?? new Error('dialog cancelled'))
    this.dismissDialog(id)
  }

  /** Remove the top entry (or a specific id). Restores focus below. */
  dismissDialog(id?: string): RouteEntry | undefined {
    let idx: number
    if (id === undefined) {
      if (this.stack.length === 0) return undefined
      idx = this.stack.length - 1
    } else {
      idx = this.stack.findIndex((e) => e.id === id)
      if (idx < 0) return undefined
    }
    const [entry] = this.stack.splice(idx, 1)
    if (!entry) return undefined
    this.results.delete(entry.id)
    const focus = this.restoreFocus()
    this.emit({ type: 'dismiss', entry, focus })
    return entry
  }

  /** Replace the top entry in place (keeps stack depth). */
  replace(component: Component, opts?: { id?: string; kind?: 'screen' | 'dialog'; screen?: ScreenName }): RouteEntry {
    const id = opts?.id ?? `entry-${++this.nextId}`
    const kind = opts?.kind ?? 'screen'
    const prevFocus = this.focused()
    if (prevFocus) prevFocus.focused = false
    const entry: RouteEntry = { id, kind, screen: opts?.screen, component, focused: true }
    const old = this.stack.length ? this.stack[this.stack.length - 1] : undefined
    if (old) {
      this.stack[this.stack.length - 1] = entry
      this.results.delete(old.id)
    } else {
      this.stack.push(entry)
    }
    if (kind === 'dialog') this.results.set(id, { resolve: () => {}, reject: () => {}, settled: false })
    this.emit({ type: 'replace', entry, focus: entry })
    return entry
  }

  /** Pop everything above the base screen and refocus it. */
  clearToScreen(): void {
    while (this.stack.length > 1) this.dismissDialog()
    const base = this.stack[0]
    if (this.stack.length === 1 && base) base.focused = true
    this.emit({ type: 'clear', focus: this.focused() })
  }

  /** Mark a specific entry as focus holder. */
  focus(id: string): RouteEntry | undefined {
    const entry = this.get(id)
    if (!entry) return undefined
    for (const e of this.stack) e.focused = e === entry
    return entry
  }

  private restoreFocus(): RouteEntry | undefined {
    // Focus returns to the topmost remaining entry that was focused before,
    // else the topmost screen.
    if (this.stack.length === 0) return undefined
    const top = this.stack[this.stack.length - 1]
    for (const e of this.stack) e.focused = e === top
    return top
  }

  private settle(id: string, value: unknown): void {
    const slot = this.results.get(id)
    if (slot && !slot.settled) {
      slot.settled = true
      slot.resolve(value)
    }
  }

  private settleError(id: string, error: unknown): void {
    const slot = this.results.get(id)
    if (slot && !slot.settled) {
      slot.settled = true
      slot.reject(error)
    }
  }

  private emit(c: RouteChange): void {
    for (const fn of [...this.listeners]) fn(c)
  }
}

/** Minimal stub dialog for tests / simple use. */
export class StubDialog extends Component implements Dialog {
  result?: Promise<unknown>
  private _resolve?: (v: unknown) => void

  constructor(public id: string, private renderFn?: (ctx: RenderCtx) => void) {
    super()
    this.result = new Promise<unknown>((res) => {
      this._resolve = res
    })
  }

  render(ctx: RenderCtx): void {
    this.renderFn?.(ctx)
  }

  dismiss(): void {
    this._resolve?.(undefined)
  }

  /** Programmatic completion (e.g. user picked an option). */
  complete(value: unknown): void {
    this._resolve?.(value)
  }
}
