import { describe, test, expect } from 'bun:test'
import { App, type AppDeps } from '../src/tui/app'
import { Component } from '../src/tui/ui/component'
import type { Dialog, RenderCtx } from '../src/tui/ui/component'
import type { KeyEvent } from '../src/tui/term/keys'

// ---- stubs -----------------------------------------------------------------

const THEME = {
  name: 'test',
  mode: 'dark' as const,
  colors: { bg: '#000', fg: '#fff', accent: '#0af', error: '#f00' },
}

class FakeTerm {
  cols = 40
  rows = 10
  out: string[] = []
  dataFns: Array<(d: Uint8Array) => void> = []
  resizeFns: Array<(s: { cols: number; rows: number }) => void> = []
  entered = 0
  exited = 0

  async enter() {
    this.entered++
  }
  async exit() {
    this.exited++
  }
  size() {
    return { cols: this.cols, rows: this.rows }
  }
  onResize(fn: (s: { cols: number; rows: number }) => void) {
    this.resizeFns.push(fn)
    return () => {
      this.resizeFns = this.resizeFns.filter((f) => f !== fn)
    }
  }
  onData(fn: (d: Uint8Array) => void) {
    this.dataFns.push(fn)
    return () => {
      this.dataFns = this.dataFns.filter((f) => f !== fn)
    }
  }
  write(s: string) {
    this.out.push(s)
  }
  isTty() {
    return false
  }
  emit(data: string) {
    const bytes = new TextEncoder().encode(data)
    for (const f of [...this.dataFns]) f(bytes)
  }
  resize(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    for (const f of this.resizeFns) f({ cols, rows })
  }
  lastFrame(): string {
    return this.out[this.out.length - 1] ?? ''
  }
}

const CLIENT = {
  state: () => ({
    model: 'test-model',
    agent: 'general',
    mode: 'default',
    sessionCost: 0,
    contextUsedPct: 0,
    tokens: { input: 0, output: 0 },
    gitBranch: 'main',
  }),
} as any

class StubBuffer {
  grid: string[][]
  constructor(public cols: number, public rows: number) {
    this.grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ' '))
  }
  set(x: number, y: number, ch: string) {
    if (y >= 0 && y < this.rows && x >= 0 && x < this.cols) this.grid[y]![x] = ch
  }
  fill(x: number, y: number, w: number, h: number, ch: string) {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.set(i, j, ch)
  }
  text(x: number, y: number, s: string) {
    for (let i = 0; i < s.length; i++) this.set(x + i, y, s.charAt(i))
  }
  clear() {
    for (const row of this.grid) row.fill(' ')
  }
  serialize(): string {
    return this.grid.map((r) => r.join('').trimEnd()).join('\n')
  }
}

function makeDeps(): AppDeps {
  return {
    theme: THEME,
    createBuffer: (cols: number, rows: number) => new StubBuffer(cols, rows),
    renderer: {
      toAnsi: (buf: unknown) => (buf as StubBuffer).serialize(),
    },
    parseKeys: (d: Uint8Array) => {
      const s = new TextDecoder().decode(d)
      return s.split('').map((ch) =>
        ch === '\r'
          ? { key: 'enter', mods: [] }
          : ch === '\x1b'
            ? { key: 'esc', mods: [] }
            : { key: 'char', char: ch, mods: [] },
      )
    },
    matchBinds: (seq: KeyEvent[]) => {
      const id = seq
        .map((e) => e.mods.map((m) => m + '+').join('') + e.key)
        .join(' ')
      if (id === 'ctrl+x') return null
      if (id === 'ctrl+x u') return 'undo'
      if (id === 'ctrl+c') return 'quit'
      return null
    },
    leaderDelayMs: 20,
    toastTtlMs: 50,
  } as any
}

// ---- components -------------------------------------------------------------

class StubComponent extends Component {
  override rect = { x: 0, y: 0, w: 40, h: 10 }
  override visible = true
  keys: KeyEvent[] = []
  consumeAll = false
  render(ctx: RenderCtx) {
    ctx.buf.text(0, 0, 'COMP')
  }
  override onKey(e: KeyEvent) {
    this.keys.push(e)
    return this.consumeAll
  }
}

class StubDialog extends Component implements Dialog {
  override rect = { x: 0, y: 0, w: 20, h: 5 }
  override visible = true
  keys: KeyEvent[] = []
  consumeAll = true
  closed = false
  render(ctx: RenderCtx) {
    ctx.buf.text(0, 0, 'DIALOG')
  }
  override onKey(e: KeyEvent) {
    this.keys.push(e)
    return this.consumeAll
  }
  dismiss() {
    this.closed = true
  }
}

function key(k: string, mods: string[] = [], char?: string): KeyEvent {
  return { key: k, mods: mods as any, char }
}

// ---- tests --------------------------------------------------------------------

describe('App orchestrator', () => {
  function boot() {
    const term = new FakeTerm()
    const app = new App(CLIENT, term as any, {} as any, {}, makeDeps())
    return { term, app }
  }

  test('run() enters/exits term and returns quit code', async () => {
    const { term, app } = boot()
    const p = app.run()
    await Bun.sleep(5)
    expect(term.entered).toBe(1)
    app.quit(3)
    expect(await p).toBe(3)
    expect(term.exited).toBe(1)
  })

  test('quit before run still terminates run()', async () => {
    const { app } = boot()
    app.quit(7)
    expect(await app.run()).toBe(7)
  })

  test('dispatch order: dialog consumes before components', async () => {
    const { term, app } = boot()
    const comp = new StubComponent()
    const dlg = new StubDialog()
    app.pushComponent(comp)
    app.openDialog(dlg)
    const p = app.run()
    await Bun.sleep(5)
    term.emit('a')
    expect(dlg.keys.length).toBe(1)
    expect(comp.keys.length).toBe(0)
    app.quit()
    await p
  })

  test('dialog closes on esc when it does not consume', async () => {
    const { term, app } = boot()
    const dlg = new StubDialog()
    dlg.consumeAll = false
    app.openDialog(dlg)
    const p = app.run()
    await Bun.sleep(5)
    term.emit('\x1b')
    expect(app.dialogs.length).toBe(0)
    app.quit()
    await p
  })

  test('component consumes before keybinds; keybinds fire when unconsumed', async () => {
    const { term, app } = boot()
    const comp = new StubComponent()
    comp.consumeAll = true
    app.pushComponent(comp)
    let fired: string | null = null
    app.onAction = (a) => {
      fired = a
      return true
    }
    const p = app.run()
    await Bun.sleep(5)
    term.emit('c')
    expect(comp.keys.length).toBe(1)
    expect(fired).toBe(null)
    app.quit()
    await p
  })

  test('leader sequence ctrl+x u triggers undo', async () => {
    const { app } = boot()
    const actions: string[] = []
    app.onAction = (a) => {
      actions.push(a)
      return true
    }
    app.handleKey(key('x', ['ctrl']))
    app.handleKey(key('u'))
    await Bun.sleep(10)
    expect(actions).toEqual(['undo'])
  })

  test('leader timeout flushes pending keys to editor', async () => {
    const { app } = boot()
    const comp = new StubComponent()
    app.setEditor(comp)
    app.handleKey(key('x', ['ctrl']))
    expect(comp.keys.length).toBe(0) // buffered while leader window open
    await Bun.sleep(40)
    expect(comp.keys.length).toBe(1) // flushed to editor
  })

  test('quit action exits run loop with code 0', async () => {
    const { app } = boot()
    const p = app.run()
    await Bun.sleep(5)
    app.handleKey(key('c', ['ctrl']))
    expect(await p).toBe(0)
  })

  test('toasts render and expire', async () => {
    const { term, app } = boot()
    app.toast('hello', 'error')
    app.tick()
    expect(term.lastFrame()).toContain('[error] hello')
    await Bun.sleep(70)
    app.tick()
    expect(term.lastFrame()).not.toContain('hello')
  })

  test('frames render components and dialog stack', async () => {
    const { term, app } = boot()
    const comp = new StubComponent()
    const dlg = new StubDialog()
    app.pushComponent(comp)
    app.tick()
    expect(term.lastFrame()).toContain('COMP')
    app.openDialog(dlg)
    app.tick()
    expect(term.lastFrame()).toContain('DIALOG')
    app.closeDialog()
    app.tick()
    expect(term.lastFrame()).not.toContain('DIALOG')
  })

  test('resize marks dirty and redraws', async () => {
    const { term, app } = boot()
    app.pushComponent(new StubComponent())
    app.tick()
    const before = term.out.length
    term.resize(60, 12)
    app.tick()
    expect(term.out.length).toBeGreaterThan(before)
  })
})
