import { describe, test, expect } from 'bun:test'
import { KeyParser, keyId, type KeyEvent } from '../src/tui/term/keys'

function parse(s: string): KeyEvent[] {
  const p = new KeyParser()
  return p.push(new TextEncoder().encode(s))
}

function one(s: string): KeyEvent {
  const evs = parse(s)
  if (evs.length !== 1) throw new Error(`expected 1 event for ${JSON.stringify(s)}, got ${evs.length}: ${JSON.stringify(evs)}`)
  return evs[0]!
}

function id(s: string): string {
  return keyId(one(s))
}

interface Golden { raw: string; want: string }
const GOLDEN: Golden[] = [
  // plain printable
  { raw: 'a', want: 'a' },
  { raw: 'z', want: 'z' },
  { raw: 'A', want: 'shift+A' },
  { raw: 'Z', want: 'shift+Z' },
  { raw: '0', want: '0' },
  { raw: '9', want: '9' },
  { raw: ' ', want: ' ' },
  { raw: '!', want: '!' },
  { raw: '@', want: '@' },
  { raw: '#', want: '#' },
  { raw: '$', want: '$' },
  { raw: '%', want: '%' },
  { raw: '^', want: '^' },
  { raw: '&', want: '&' },
  { raw: '*', want: '*' },
  { raw: '(', want: '(' },
  { raw: ')', want: ')' },
  { raw: '-', want: '-' },
  { raw: '_', want: '_' },
  { raw: '=', want: '=' },
  { raw: '+', want: '+' },
  { raw: '[', want: '[' },
  { raw: ']', want: ']' },
  { raw: '{', want: '{' },
  { raw: '}', want: '}' },
  { raw: '\\', want: '\\' },
  { raw: '|', want: '|' },
  { raw: ';', want: ';' },
  { raw: ':', want: ':' },
  { raw: "'", want: "'" },
  { raw: '"', want: '"' },
  { raw: ',', want: ',' },
  { raw: '<', want: '<' },
  { raw: '.', want: '.' },
  { raw: '>', want: '>' },
  { raw: '/', want: '/' },
  { raw: '?', want: '?' },
  { raw: '`', want: '`' },
  { raw: '~', want: '~' },
  // control chars
  { raw: '\r', want: 'enter' },
  { raw: '\n', want: 'enter' },
  { raw: '\t', want: 'tab' },
  { raw: '\x7f', want: 'backspace' },
  { raw: '\x08', want: 'backspace' },
  { raw: '\x01', want: 'ctrl+a' },
  { raw: '\x02', want: 'ctrl+b' },
  { raw: '\x03', want: 'ctrl+c' },
  { raw: '\x04', want: 'ctrl+d' },
  { raw: '\x05', want: 'ctrl+e' },
  { raw: '\x06', want: 'ctrl+f' },
  { raw: '\x07', want: 'ctrl+g' },
  { raw: '\x0b', want: 'ctrl+k' },
  { raw: '\x0c', want: 'ctrl+l' },
  { raw: '\x0e', want: 'ctrl+n' },
  { raw: '\x10', want: 'ctrl+p' },
  { raw: '\x12', want: 'ctrl+r' },
  { raw: '\x13', want: 'ctrl+s' },
  { raw: '\x14', want: 'ctrl+t' },
  { raw: '\x15', want: 'ctrl+u' },
  { raw: '\x16', want: 'ctrl+v' },
  { raw: '\x17', want: 'ctrl+w' },
  { raw: '\x18', want: 'ctrl+x' },
  { raw: '\x19', want: 'ctrl+y' },
  { raw: '\x1a', want: 'ctrl+z' },
  // CSI arrows
  { raw: '\x1b[A', want: 'up' },
  { raw: '\x1b[B', want: 'down' },
  { raw: '\x1b[C', want: 'right' },
  { raw: '\x1b[D', want: 'left' },
  // modified arrows (xterm 1;m form)
  { raw: '\x1b[1;2A', want: 'shift+up' },
  { raw: '\x1b[1;3A', want: 'alt+up' },
  { raw: '\x1b[1;5A', want: 'ctrl+up' },
  { raw: '\x1b[1;6A', want: 'ctrl+shift+up' },
  { raw: '\x1b[1;7A', want: 'ctrl+alt+up' },
  { raw: '\x1b[1;8A', want: 'ctrl+alt+shift+up' },
  { raw: '\x1b[1;5B', want: 'ctrl+down' },
  { raw: '\x1b[1;5C', want: 'ctrl+right' },
  { raw: '\x1b[1;5D', want: 'ctrl+left' },
  { raw: '\x1b[1;3C', want: 'alt+right' },
  { raw: '\x1b[1;3D', want: 'alt+left' },
  { raw: '\x1b[1;2D', want: 'shift+left' },
  // home/end
  { raw: '\x1b[H', want: 'home' },
  { raw: '\x1b[F', want: 'end' },
  { raw: '\x1b[1~', want: 'home' },
  { raw: '\x1b[4~', want: 'end' },
  { raw: '\x1b[7~', want: 'home' },
  { raw: '\x1b[8~', want: 'end' },
  { raw: '\x1b[1;5H', want: 'ctrl+home' },
  { raw: '\x1b[1;5F', want: 'ctrl+end' },
  // delete / insert / page
  { raw: '\x1b[3~', want: 'delete' },
  { raw: '\x1b[2~', want: 'insert' },
  { raw: '\x1b[5~', want: 'pageup' },
  { raw: '\x1b[6~', want: 'pagedown' },
  { raw: '\x1b[3;5~', want: 'ctrl+delete' },
  { raw: '\x1b[3;3~', want: 'alt+delete' },
  { raw: '\x1b[5;5~', want: 'ctrl+pageup' },
  { raw: '\x1b[6;5~', want: 'ctrl+pagedown' },
  // tab variants
  { raw: '\x1b[Z', want: 'shift+tab' },
  { raw: '\x1b[9;2u', want: 'shift+tab' },
  // SS3
  { raw: '\x1bOA', want: 'up' },
  { raw: '\x1bOB', want: 'down' },
  { raw: '\x1bOC', want: 'right' },
  { raw: '\x1bOD', want: 'left' },
  { raw: '\x1bOH', want: 'home' },
  { raw: '\x1bOF', want: 'end' },
  { raw: '\x1bOP', want: 'f1' },
  { raw: '\x1bOQ', want: 'f2' },
  { raw: '\x1bOR', want: 'f3' },
  { raw: '\x1bOS', want: 'f4' },
  { raw: '\x1bOM', want: 'enter' },
  // F-keys via tilde
  { raw: '\x1b[15~', want: 'f5' },
  { raw: '\x1b[17~', want: 'f6' },
  { raw: '\x1b[18~', want: 'f7' },
  { raw: '\x1b[19~', want: 'f8' },
  { raw: '\x1b[20~', want: 'f9' },
  { raw: '\x1b[21~', want: 'f10' },
  { raw: '\x1b[23~', want: 'f11' },
  { raw: '\x1b[24~', want: 'f12' },
  { raw: '\x1b[11~', want: 'f1' },
  { raw: '\x1b[12~', want: 'f2' },
  { raw: '\x1b[13~', want: 'f3' },
  { raw: '\x1b[14~', want: 'f4' },
  { raw: '\x1b[11;5~', want: 'ctrl+f1' },
  { raw: '\x1b[24;2~', want: 'shift+f12' },
  // CSI function keys (PQRS)
  { raw: '\x1b[P', want: 'f1' },
  { raw: '\x1b[Q', want: 'f2' },
  { raw: '\x1b[R', want: 'f3' },
  { raw: '\x1b[S', want: 'f4' },
  // alt + printable
  { raw: '\x1ba', want: 'alt+a' },
  { raw: '\x1bt', want: 'alt+t' },
  { raw: '\x1b1', want: 'alt+1' },
  { raw: '\x1bA', want: 'alt+shift+A' },
  { raw: '\x1b\r', want: 'alt+enter' },
  { raw: '\x1b\x7f', want: 'alt+backspace' },
  { raw: '\x1b\t', want: 'alt+tab' },
  // kitty/fixterms u-form
  { raw: '\x1b[97u', want: 'a' },
  { raw: '\x1b[97;5u', want: 'ctrl+a' },
  { raw: '\x1b[97;3u', want: 'alt+a' },
  { raw: '\x1b[65;2u', want: 'shift+A' },
  { raw: '\x1b[13u', want: 'enter' },
  { raw: '\x1b[27u', want: 'esc' },
  { raw: '\x1b[32u', want: 'space' },
  { raw: '\x1b[127;5u', want: 'ctrl+backspace' },
  // esc esc
  { raw: '\x1b\x1b', want: 'esc' },
]

describe('KeyParser golden cases', () => {
  test(`parses ${GOLDEN.length} golden inputs`, () => {
    expect(GOLDEN.length).toBeGreaterThanOrEqual(100)
  })

  for (const g of GOLDEN) {
    test(`${JSON.stringify(g.raw)} -> ${g.want}`, () => {
      expect(id(g.raw)).toBe(g.want)
    })
  }
})

describe('KeyParser incremental behavior', () => {
  test('splits a byte stream into multiple events', () => {
    const evs = parse('hi\x1b[A\r')
    expect(evs.map(keyId)).toEqual(['h', 'i', 'up', 'enter'])
  })

  test('handles chunked CSI across pushes', () => {
    const p = new KeyParser()
    const enc = new TextEncoder()
    expect(p.push(enc.encode('\x1b'))).toEqual([])
    expect(p.push(enc.encode('['))).toEqual([])
    expect(p.push(enc.encode('1'))).toEqual([])
    expect(p.push(enc.encode(';5'))).toEqual([])
    const out = p.push(enc.encode('A'))
    expect(out.map(keyId)).toEqual(['ctrl+up'])
  })

  test('lone ESC emits via flush after delay', async () => {
    const p = new KeyParser()
    p.escDelay = 5
    const got: KeyEvent[] = []
    p.onKey((e) => got.push(e))
    p.push(new TextEncoder().encode('\x1b'))
    expect(got).toEqual([])
    await new Promise((r) => setTimeout(r, 30))
    expect(got.map(keyId)).toEqual(['esc'])
  })

  test('ESC followed quickly by a sequence is not esc', async () => {
    const p = new KeyParser()
    p.escDelay = 50
    const got: KeyEvent[] = []
    p.onKey((e) => got.push(e))
    p.push(new TextEncoder().encode('\x1b'))
    await new Promise((r) => setTimeout(r, 5))
    p.push(new TextEncoder().encode('[A'))
    expect(got.map(keyId)).toEqual(['up'])
  })

  test('flush() returns pending esc synchronously', () => {
    const p = new KeyParser()
    p.push(new TextEncoder().encode('\x1b'))
    const out = p.flush()
    expect(out.map(keyId)).toEqual(['esc'])
    // second flush is a no-op
    expect(p.flush()).toEqual([])
  })

  test('swallows unknown CSI sequences (e.g. mouse, DA reply)', () => {
    expect(parse('\x1b[<0;5;8M')).toEqual([])
    expect(parse('\x1b[?62;c')).toEqual([])
    const evs = parse('\x1b[<0;5;8Mx')
    expect(evs.map(keyId)).toEqual(['x'])
  })

  test('swallows bracketed paste as no key events', () => {
    expect(parse('\x1b[200~hello world\x1b[201~')).toEqual([])
  })

  test('multi-byte UTF-8 char parses as one char event', () => {
    const evs = parse('é')
    expect(evs.length).toBe(1)
    expect(evs[0]!.key).toBe('char')
    expect(evs[0]!.char).toBe('é')
  })

  test('onKey listener receives events', () => {
    const p = new KeyParser()
    const got: string[] = []
    const off = p.onKey((e) => got.push(keyId(e)))
    p.push(new TextEncoder().encode('ab'))
    expect(got).toEqual(['a', 'b'])
    off()
    p.push(new TextEncoder().encode('c'))
    expect(got).toEqual(['a', 'b'])
  })

  test('raw field echoes input bytes', () => {
    expect(one('\x1b[1;5A').raw).toBe('\x1b[1;5A')
    expect(one('a').raw).toBe('a')
    expect(one('\x1b[Z').raw).toBe('\x1b[Z')
  })
})

describe('keyId', () => {
  test('modifier ordering is ctrl,alt,shift', () => {
    expect(keyId({ key: 'x', mods: ['shift', 'ctrl', 'alt'] })).toBe('ctrl+alt+shift+x')
  })
  test('char events use their char', () => {
    expect(keyId({ key: 'char', char: 'q', mods: [] })).toBe('q')
    expect(keyId({ key: 'char', char: 'Q', mods: ['shift'] })).toBe('shift+Q')
  })
  test('named keys pass through', () => {
    expect(keyId({ key: 'pagedown', mods: [] })).toBe('pagedown')
    expect(keyId({ key: 'f2', mods: ['alt'] })).toBe('alt+f2')
  })
})
