import { describe, test, expect } from 'bun:test'
import { Router, StubDialog, type RouteEntry } from '../src/tui/router'
import type { Component, RenderCtx } from '../src/tui/ui/component'
import type { KeyEvent } from '../src/tui/term/keys'

function makeComp(name = 'comp'): Component {
  const c: Component = {
    rect: { x: 0, y: 0, w: 10, h: 10 },
    visible: true,
    name,
    render(_ctx: RenderCtx): void {},
    invalidate(): void {},
  } as Component & { name: string }
  return c
}

describe('ui-router', () => {
  test('pushScreen and pushDialog manage stack and focus', () => {
    const r = new Router()
    const base = r.pushScreen('chat', makeComp('base'), { id: 'base' })
    expect(r.top()?.id).toBe('base')
    expect(r.hasDialog()).toBe(false)

    const d = r.pushDialog(new StubDialog('d1'), { id: 'd1' })
    expect(r.hasDialog()).toBe(true)
    expect(r.focused()?.id).toBe('d1')
    expect(base.focused).toBe(false)
    expect(d).toBeInstanceOf(StubDialog)
  })

  test('dismissDialog restores focus to previous entry', () => {
    const r = new Router()
    r.pushScreen('chat', makeComp('base'), { id: 'base', focused: true })
    r.pushDialog(new StubDialog('d1'), { id: 'd1' })
    r.pushDialog(new StubDialog('d2'), { id: 'd2' })
    expect(r.focused()?.id).toBe('d2')

    r.dismissDialog('d2')
    expect(r.focused()?.id).toBe('d1')
    r.dismissDialog('d1')
    expect(r.focused()?.id).toBe('base')
    expect(r.hasDialog()).toBe(false)
  })

  test('result promise resolves via resolveDialog', async () => {
    const r = new Router()
    r.pushScreen('chat', makeComp())
    r.pushDialog(new StubDialog('pick'), { id: 'pick' })
    const p = r.result<string>('pick')
    r.resolveDialog('pick', 'yes')
    expect(await p).toBe('yes')
    expect(r.get('pick')).toBeUndefined()
  })

  test('result promise rejects via cancelDialog', async () => {
    const r = new Router()
    r.pushScreen('chat', makeComp())
    r.pushDialog(new StubDialog('q'), { id: 'q' })
    const p = r.result('q')
    r.cancelDialog('q', new Error('nope'))
    await expect(p).rejects.toThrow('nope')
  })

  test('dialog own result promise settles router result', async () => {
    const r = new Router()
    r.pushScreen('chat', makeComp())
    const d = new StubDialog('own')
    r.pushDialog(d, { id: 'own' })
    const p = r.result<string>('own')
    d.complete('chosen')
    // allow microtask for the wired promise
    expect(await p).toBe('chosen')
  })

  test('replace swaps top entry and emits change', () => {
    const r = new Router()
    r.pushScreen('chat', makeComp('a'), { id: 'a' })
    const changes: string[] = []
    r.onChange((c) => changes.push(c.type))
    r.replace(makeComp('b'), { id: 'b' })
    expect(r.top()?.id).toBe('b')
    expect(r.get('a')).toBeUndefined()
    expect(changes).toEqual(['replace'])
  })

  test('clearToScreen pops all dialogs and refocuses base', () => {
    const r = new Router()
    r.pushScreen('chat', makeComp('base'), { id: 'base' })
    r.pushDialog(new StubDialog('d1'), { id: 'd1' })
    r.pushDialog(new StubDialog('d2'), { id: 'd2' })
    r.clearToScreen()
    expect(r.entries().length).toBe(1)
    expect(r.top()?.id).toBe('base')
    expect(r.focused()?.id).toBe('base')
  })

  test('onChange subscription fires with entry payloads and can unsubscribe', () => {
    const r = new Router()
    const seen: RouteEntry[] = []
    const off = r.onChange((c) => {
      if (c.entry) seen.push(c.entry)
    })
    r.pushScreen('chat', makeComp(), { id: 's1' })
    r.pushDialog(new StubDialog('d'), { id: 'd' })
    off()
    r.dismissDialog()
    expect(seen.map((e) => e.id)).toEqual(['s1', 'd'])
  })

  test('focus() moves focus explicitly', () => {
    const r = new Router()
    r.pushScreen('chat', makeComp('a'), { id: 'a', focused: true })
    r.pushScreen('chat', makeComp('b'), { id: 'b' })
    expect(r.focused()?.id).toBe('a') // screens don't steal focus by default
    r.focus('b')
    expect(r.focused()?.id).toBe('b')
    r.focus('a')
    expect(r.focused()?.id).toBe('a')
  })

  test('dismiss on empty stack is a no-op', () => {
    const r = new Router()
    expect(r.dismissDialog()).toBeUndefined()
    expect(r.top()).toBeUndefined()
  })

  test('components keep working through router (onKey passthrough)', () => {
    const r = new Router()
    let handled = false
    const comp = makeComp('k')
    comp.onKey = (_e: KeyEvent) => {
      handled = true
      return true
    }
    r.pushScreen('chat', comp, { id: 'k', focused: true })
    const top = r.focused()
    top!.component.onKey!({ key: 'a', mods: [] } as KeyEvent)
    expect(handled).toBe(true)
  })
})
