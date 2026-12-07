// keybinds: action keybinding table + matcher with leader-sequence support.
//
// DEFAULT_KEYBINDS mirrors the §6 table exactly. Sequences are written as
// space-separated key ids in the same canonical form produced by
// `keyId()` (term/keys.ts): 'ctrl+x u', 'shift+tab', 'alt+t', '?'.
//
// KeybindMap.match(seq) is a pure function over the pending key sequence:
//  - exact match            -> the bound Action
//  - strict prefix of some binding (e.g. ['ctrl+x'] with 'ctrl+x u' bound)
//                           -> null (caller keeps buffering; App owns the
//                              leader idle timer that flushes the prefix)
//  - no match               -> null (caller falls through to the editor)

export type Action =
  | 'palette'
  | 'interrupt'
  | 'rewind'
  | 'cycle_mode'
  | 'cycle_agent'
  | 'model_picker'
  | 'model_cycle'
  | 'new_session'
  | 'session_list'
  | 'undo'
  | 'redo'
  | 'compact'
  | 'background_tool'
  | 'todo_panel'
  | 'transcript'
  | 'sidebar'
  | 'diff_viewer'
  | 'find'
  | 'toggle_thinking'
  | 'which_key'
  | 'quit'
  | 'external_editor'
  | 'stash';

export interface KeyMod {
  kind: 'ctrl' | 'alt' | 'shift';
}
export interface KeyEvent {
  key: string;
  char?: string;
  mods: Array<'ctrl' | 'alt' | 'shift'>;
  raw?: string;
}

/** The §6 default table. Leader sequences are space-separated key ids. */
export const DEFAULT_KEYBINDS: Record<Action, string[]> = {
  palette: ['ctrl+p'],
  interrupt: ['esc'],
  rewind: ['ctrl+x r'],
  cycle_mode: ['shift+tab'],
  cycle_agent: ['ctrl+x a'],
  model_picker: ['ctrl+x m'],
  model_cycle: ['ctrl+x c'],
  new_session: ['ctrl+x n'],
  session_list: ['ctrl+x s'],
  undo: ['ctrl+x u'],
  redo: ['ctrl+x y'],
  compact: ['ctrl+x k'],
  background_tool: ['ctrl+b'],
  todo_panel: ['ctrl+x t'],
  transcript: ['ctrl+x v'],
  sidebar: ['ctrl+x b'],
  diff_viewer: ['ctrl+x d'],
  find: ['ctrl+f'],
  toggle_thinking: ['alt+t'],
  which_key: ['?'],
  quit: ['ctrl+c'],
  external_editor: ['ctrl+x e'],
  stash: ['ctrl+s'],
};

const ALL_ACTIONS = Object.keys(DEFAULT_KEYBINDS) as Action[];

/** Parse one canonical key id ('ctrl+x', 'shift+tab', 'a', '?') into a KeyEvent. */
export function parseKeyId(id: string): KeyEvent {
  const parts = id.toLowerCase().split('+');
  const key = parts[parts.length - 1] ?? '';
  const mods: Array<'ctrl' | 'alt' | 'shift'> = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i];
    if (m === 'ctrl' || m === 'alt' || m === 'shift') mods.push(m);
  }
  const e: KeyEvent = { key, mods };
  if (key.length === 1 && key >= 'a' && key <= 'z') {
    // printable letter: canonical events use key:'char' + char
    e.key = 'char';
    e.char = key;
  }
  return e;
}

/** Canonical id for a key event — same shape as term/keys.ts keyId(). */
export function eventId(e: KeyEvent): string {
  const parts: string[] = [];
  if (e.mods.includes('ctrl')) parts.push('ctrl');
  if (e.mods.includes('alt')) parts.push('alt');
  if (e.mods.includes('shift')) parts.push('shift');
  let k = e.key;
  if (k === 'char' && e.char !== undefined) k = e.char;
  parts.push(k);
  return parts.join('+');
}

interface CompiledBinding {
  action: Action;
  ids: string[];
}

function compile(spec: string): string[] {
  return spec
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((s) => s.length > 0);
}

export class KeybindMap {
  private bindings: CompiledBinding[] = [];

  constructor(overrides?: Record<string, string | string[]>) {
    // start from the defaults, then apply per-action overrides
    const table = new Map<string, string[]>();
    for (const a of ALL_ACTIONS) table.set(a, [...DEFAULT_KEYBINDS[a]]);
    if (overrides) {
      for (const [key, value] of Object.entries(overrides)) {
        const action = key.toLowerCase() as Action;
        if (!table.has(action)) continue; // unknown action names are ignored
        const seqs = Array.isArray(value) ? value : [value];
        table.set(action, seqs.flatMap((s) => (typeof s === 'string' ? [s] : [])));
      }
    }
    for (const [action, seqs] of table) {
      for (const seq of seqs) {
        const ids = compile(seq);
        if (ids.length === 0) continue; // empty string = unbound
        this.bindings.push({ action: action as Action, ids });
      }
    }
    // longest sequences first so a longer binding wins over a prefix
    this.bindings.sort((a, b) => b.ids.length - a.ids.length);
  }

  /** All bindings for an action (canonical id sequences). */
  for(action: Action): string[][] {
    return this.bindings.filter((b) => b.action === action).map((b) => b.ids);
  }

  /**
   * Match a pending key sequence against the table.
   * Returns the Action on an exact match, null otherwise. A strict prefix of
   * a longer binding also returns null so the caller can keep buffering.
   */
  match(seq: KeyEvent[]): Action | null {
    const ids = seq.map(eventId).map((id) => id.toLowerCase());
    if (ids.length === 0) return null;
    let prefix = false;
    for (const b of this.bindings) {
      if (b.ids.length < ids.length) continue;
      let ok = true;
      for (let i = 0; i < ids.length; i++) {
        if (b.ids[i] !== ids[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      if (b.ids.length === ids.length) return b.action;
      prefix = true;
    }
    // A prefix that is itself another full binding was already returned above
    // (longest-first ordering guarantees the exact match wins).
    void prefix;
    return null;
  }

  /** True when `seq` is a strict prefix of at least one longer binding. */
  isPrefix(seq: KeyEvent[]): boolean {
    const ids = seq.map(eventId).map((id) => id.toLowerCase());
    if (ids.length === 0) return false;
    return this.bindings.some(
      (b) => b.ids.length > ids.length && b.ids.slice(0, ids.length).every((id, i) => id === ids[i]),
    );
  }
}
