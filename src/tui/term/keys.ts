// term-keys: incremental terminal key input parser.
// Turns raw bytes from the tty into structured KeyEvents, handling
// control chars, CSI/SS3 escape sequences, alt-prefixed keys, UTF-8 text,
// bracketed paste, and Esc-vs-escape-sequence disambiguation (a lone Esc
// is emitted after an idle delay via flush()).

export type KeyMod = 'ctrl' | 'alt' | 'shift'

export interface KeyEvent {
  /** canonical key name: 'a','enter','esc','tab','up','f2','backspace','delete','home','end','pageup','pagedown','char' */
  key: string
  /** for printable characters (key === 'char' or named key with text) */
  char?: string
  mods: KeyMod[]
  raw?: string
}

const ESC = 0x1b
const BRACKET = 0x5b // '['
const TILDE = 0x7e // '~'

// C0 control chars that map to named keys
const CTRL_NAMES: Record<string, string> = {
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\x08': 'backspace',
  '\x1b': 'esc',
}

// CSI final byte -> key name (no params)
const CSI_SIMPLE: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'tab', // shift+tab (back-tab)
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4',
}

// SS3 (ESC O <byte>) sequences
const SS3: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4',
  M: 'enter', // numpad enter
  X: 'f2', // some xterm variants
}

// tilde-terminated CSI sequences: ESC [ <num> ~
const CSI_TILDE: Record<number, string> = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
}

// control codepoints reported by the kitty/fixterms `u` form
const U_NAMED: Record<number, string> = {
  9: 'tab',
  13: 'enter',
  27: 'esc',
  32: 'space',
  127: 'backspace',
}

// modifier bit encoding used by CSI params (xterm style): mod = 1 + bits
function modsFromParam(p: number | undefined): KeyMod[] {
  const mods: KeyMod[] = []
  if (p === undefined || p <= 1) return mods
  const bits = p - 1
  if (bits & 1) mods.push('shift')
  if (bits & 2) mods.push('alt')
  if (bits & 4) mods.push('ctrl')
  return mods
}

/** Decode one UTF-8 codepoint starting at buf[i]. Returns null if incomplete. */
function decodeUtf8(buf: number[], i: number): { ch: string; len: number } | null {
  const b = buf[i]
  if (b === undefined) return null
  if (b < 0x80) return { ch: String.fromCharCode(b), len: 1 }
  let len: number
  if (b >= 0xc0 && b < 0xe0) len = 2
  else if (b >= 0xe0 && b < 0xf0) len = 3
  else if (b >= 0xf0 && b < 0xf8) len = 4
  else return { ch: String.fromCharCode(b), len: 1 } // invalid lead; treat as latin1
  if (i + len > buf.length) return null
  const bytes = buf.slice(i, i + len)
  for (let k = 1; k < len; k++) {
    if (((bytes[k] ?? 0) & 0xc0) !== 0x80) return { ch: String.fromCharCode(b), len: 1 }
  }
  try {
    const ch = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
    return { ch, len }
  } catch {
    return { ch: String.fromCharCode(b), len: 1 }
  }
}

export class KeyParser {
  private buf: number[] = []
  private listeners: ((e: KeyEvent) => void)[] = []
  /** idle timer for lone-Esc disambiguation; owned by caller per contract */
  private timer: ReturnType<typeof setTimeout> | null = null
  private escPending = false
  private pasteMode = false
  /** ms to wait before treating a lone ESC as the esc key */
  escDelay = 25

  onKey(fn: (e: KeyEvent) => void): () => void {
    this.listeners.push(fn)
    return () => {
      const i = this.listeners.indexOf(fn)
      if (i >= 0) this.listeners.splice(i, 1)
    }
  }

  private emit(e: KeyEvent) {
    for (const fn of this.listeners) fn(e)
  }

  /** Feed raw bytes; returns all complete KeyEvents parsed from them. */
  push(data: Uint8Array): KeyEvent[] {
    const out: KeyEvent[] = []
    for (let i = 0; i < data.length; i++) this.buf.push(data[i] ?? 0)
    for (;;) {
      const e = this.step()
      if (!e) break
      out.push(e)
      this.emit(e)
    }
    return out
  }

  /**
   * Flush pending state: if a lone ESC has been sitting with no following
   * bytes, emit the 'esc' key. Call from an idle timer.
   */
  flush(): KeyEvent[] {
    const out: KeyEvent[] = []
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.escPending && this.buf.length <= 1) {
      this.escPending = false
      this.buf.length = 0
      const e: KeyEvent = { key: 'esc', mods: [], raw: '\x1b' }
      this.emit(e)
      out.push(e)
    }
    return out
  }

  /** Arm the idle timer after seeing a lone ESC. Caller may also drive flush(). */
  private armEscTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.escPending = true
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.escDelay)
  }

  /** Try to parse one event from the head of the buffer. */
  private step(): KeyEvent | null {
    if (this.buf.length === 0) return null

    // bracketed paste: swallow everything up to the closing marker
    if (this.pasteMode) return this.consumePaste()

    const b = this.buf[0]
    if (b === undefined) return null

    // a pending lone ESC now has following bytes -> it was a sequence
    if (this.escPending && this.buf.length > 1) {
      this.escPending = false
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
    }

    if (b !== ESC) {
      // UTF-8 text
      if (b >= 0x80) {
        const dec = decodeUtf8(this.buf, 0)
        if (!dec) return null
        this.buf.splice(0, dec.len)
        return { key: 'char', char: dec.ch, mods: [], raw: dec.ch }
      }
      this.buf.shift()
      return this.parseSimple(b)
    }

    // ESC at head
    if (this.buf.length === 1) {
      // might be a lone esc; wait for more bytes or flush()
      this.armEscTimer()
      return null
    }

    const b1 = this.buf[1]
    if (b1 === undefined) return null
    if (b1 === BRACKET) return this.parseCsi()
    if (b1 === 0x4f /* O */) return this.parseSs3()
    if (b1 === ESC) {
      // ESC ESC -> a single esc (the second may start another sequence)
      this.buf.shift()
      this.buf.shift()
      return { key: 'esc', mods: [], raw: '\x1b\x1b' }
    }
    // Alt + key
    this.buf.shift()
    this.buf.shift()
    const inner = this.parseSimple(b1)
    return { ...inner, mods: ['alt', ...inner.mods], raw: '\x1b' + String.fromCharCode(b1) }
  }

  private consumePaste(): KeyEvent | null {
    const marker = [ESC, BRACKET, 0x32, 0x30, 0x31, TILDE] // ESC [ 2 0 1 ~
    for (let i = 0; i + marker.length <= this.buf.length; i++) {
      let hit = true
      for (let k = 0; k < marker.length; k++) {
        if (this.buf[i + k] !== marker[k]) {
          hit = false
          break
        }
      }
      if (hit) {
        this.buf.splice(0, i + marker.length)
        this.pasteMode = false
        return this.step() ?? null
      }
    }
    // keep a tail that could be a partial marker, drop the rest
    const keep = marker.length - 1
    if (this.buf.length > keep) this.buf.splice(0, this.buf.length - keep)
    return null
  }

  private parseSimple(b: number): KeyEvent {
    const ch = String.fromCharCode(b)
    if (b < 0x20 || b === 0x7f) {
      const named = CTRL_NAMES[ch]
      if (named) return { key: named, mods: [], raw: ch }
      // other control chars: ctrl+letter
      const letter = String.fromCharCode(b + 0x40).toLowerCase()
      return { key: letter, mods: ['ctrl'], raw: ch }
    }
    if (b >= 0x61 && b <= 0x7a) {
      return { key: 'char', char: ch, mods: [], raw: ch }
    }
    if (b >= 0x41 && b <= 0x5a) {
      return { key: 'char', char: ch, mods: ['shift'], raw: ch }
    }
    return { key: 'char', char: ch, mods: [], raw: ch }
  }

  private parseCsi(): KeyEvent | null {
    // scan for final byte in range 0x40-0x7e
    let end = -1
    for (let i = 2; i < this.buf.length; i++) {
      const c = this.buf[i] ?? 0
      if (c >= 0x40 && c <= 0x7e) {
        end = i
        break
      }
    }
    if (end === -1) return null // incomplete; wait for more bytes

    const paramsStr = ascii(this.buf, 2, end)
    const final = String.fromCharCode(this.buf[end] ?? 0)
    const raw = ascii(this.buf, 0, end + 1)
    this.buf.splice(0, end + 1)

    // bracketed paste start
    if (final === '~' && paramsStr === '200') {
      this.pasteMode = true
      return this.step() ?? null
    }
    // bracketed paste end (stray)
    if (final === '~' && paramsStr === '201') {
      return this.step() ?? null
    }

    // private-mode / mouse / device-attribute replies we don't claim: skip
    if (paramsStr.startsWith('?') || paramsStr.startsWith('<') || paramsStr.startsWith('>')) {
      return this.step() ?? null
    }

    // tilde form: ESC [ n ; m ~
    if (final === '~') {
      const parts = paramsStr.split(';')
      const n = parseInt(parts[0] || '0', 10)
      const name = CSI_TILDE[n]
      if (!name) return this.step() ?? null
      const mods = modsFromParam(parts[1] ? parseInt(parts[1], 10) : undefined)
      return { key: name, mods, raw }
    }

    // u form (kitty/fixterms): ESC [ codepoint ; mods u
    if (final === 'u') {
      const parts = paramsStr.split(';')
      const cp = parseInt(parts[0] || '0', 10)
      if (!cp) return this.step() ?? null
      const mods = modsFromParam(parts[1] ? parseInt(parts[1], 10) : undefined)
      const named = U_NAMED[cp]
      if (named) return { key: named, mods, raw }
      const ch = String.fromCodePoint(cp)
      return { key: 'char', char: ch, mods, raw }
    }

    // simple / modified cursor & function keys: ESC [ 1 ; m A
    const named = CSI_SIMPLE[final]
    if (named) {
      const parts = paramsStr.split(';')
      let mods: KeyMod[] = []
      if (parts.length >= 2) {
        mods = modsFromParam(parseInt(parts[1] ?? '', 10))
      } else if (final === 'Z') {
        mods = ['shift']
      }
      return { key: named, mods, raw }
    }

    // unknown CSI: swallow it
    return this.step() ?? null
  }

  private parseSs3(): KeyEvent | null {
    if (this.buf.length < 3) return null
    const b2 = this.buf[2]
    if (b2 === undefined) return null
    const raw = ascii(this.buf, 0, 3)
    this.buf.splice(0, 3)
    const named = SS3[String.fromCharCode(b2)]
    if (named) return { key: named, mods: [], raw }
    return this.step() ?? null
  }
}

function ascii(buf: number[], from: number, to: number): string {
  let s = ''
  for (let i = from; i < to; i++) s += String.fromCharCode(buf[i] ?? 0)
  return s
}

/** Canonical id for a key event, e.g. 'ctrl+x', 'shift+tab', 'alt+t', 'enter'. */
export function keyId(e: KeyEvent): string {
  const parts: string[] = []
  if (e.mods.includes('ctrl')) parts.push('ctrl')
  if (e.mods.includes('alt')) parts.push('alt')
  if (e.mods.includes('shift')) parts.push('shift')
  let k = e.key
  if (k === 'char' && e.char !== undefined) k = e.char
  parts.push(k)
  return parts.join('+')
}
