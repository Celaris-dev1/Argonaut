/**
 * shell-parser — §3 static analysis of shell command lines.
 *
 * `parseShell` splits a command line into the individual sub-commands the
 * permission engine must evaluate:
 *   - separators: `&&`, `||`, `;`, `|`, `|&`, `&`, newlines
 *   - subshells:  `( ... )`, command substitution `$( ... )` and `` ` ... ` ``
 * and strips the transparent wrappers `timeout`, `nice`, `nohup`, `env`
 * plus leading `VAR=value` assignments (collected into `env`).
 *
 * `evaluable` reports whether the command line contains only statically
 * analysable commands: `eval`, `source` (and its POSIX alias `.`) hide their
 * payload from parsing, so any configured deny must apply to the whole
 * invocation.
 *
 * Quoting is honoured: separators and parentheses inside single or double
 * quotes never split, while `$( ... )` inside double quotes is still parsed.
 * Arithmetic expansion `$(( ... ))`, parameter expansion `${ ... }`, heredoc
 * bodies and redirections are treated as literal text, never as sub-commands.
 */

export interface ParsedCommand {
  argv: string[];
  env?: Record<string, string>;
}

/** A word is a sequence of literal fragments and nested command groups. */
type Frag = { t: 's'; v: string } | { t: 'g'; items: Item[] };
type Item = { t: 'w'; frags: Frag[] } | { t: 'op'; v: string };

type QuoteMode = "'" | '"' | null;

interface Heredoc {
  delim: string;
  stripTabs: boolean;
}

interface TokenizeResult {
  items: Item[];
  next: number;
}

/** Read a heredoc delimiter starting at `i`; returns the delimiter and next index. */
function readHeredocDelim(s: string, i: number): { delim: string; next: number } {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
  if (s[i] === "'" || s[i] === '"') {
    const q = s[i];
    let j = i + 1;
    let d = '';
    while (j < s.length && s[j] !== q) {
      d += s[j];
      j += 1;
    }
    return { delim: d, next: j + 1 };
  }
  let j = i;
  let d = '';
  while (j < s.length && !/[\s;&|()<>]/.test(s.charAt(j))) {
    d += s.charAt(j);
    j += 1;
  }
  return { delim: d, next: j };
}

/** Skip heredoc bodies after a newline; returns the index after them. */
function consumeHeredocs(s: string, i: number, queue: Heredoc[]): number {
  for (const hd of queue) {
    while (i < s.length) {
      const nl = s.indexOf('\n', i);
      const line = nl === -1 ? s.slice(i) : s.slice(i, nl);
      i = nl === -1 ? s.length : nl + 1;
      const cmp = hd.stripTabs ? line.replace(/^\t+/, '') : line;
      if (cmp === hd.delim) break;
    }
  }
  queue.length = 0;
  return i;
}

/** Find the index just past the `))` matching an arithmetic `$((` at `start`. */
function skipArithmetic(s: string, start: number): number {
  let depth = 0;
  let j = start;
  while (j < s.length) {
    if (s[j] === '(') depth += 1;
    else if (s[j] === ')') {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
    j += 1;
  }
  return s.length;
}

/**
 * Tokenize `s` from `start`. When `stopAtParen` is set, parsing ends at the
 * `)` that closes the enclosing group and `next` points just past it.
 */
function tokenize(s: string, start = 0, stopAtParen = false): TokenizeResult {
  const items: Item[] = [];
  let frags: Frag[] = [];
  let cur = '';

  const flushWord = (): void => {
    if (cur !== '') {
      frags.push({ t: 's', v: cur });
      cur = '';
    }
    if (frags.length > 0) {
      items.push({ t: 'w', frags });
      frags = [];
    }
  };
  const pushOp = (v: string): void => {
    flushWord();
    items.push({ t: 'op', v });
  };

  // Quote mode to resume once the current `$( ... )` group closes.
  const resume: QuoteMode[] = [];
  let mode: QuoteMode = null;
  const heredocs: Heredoc[] = [];

  let i = start;
  while (i < s.length) {
    const c = s[i];

    if (mode === "'") {
      if (c === "'") {
        mode = null;
        i += 1;
        continue;
      }
      cur += c;
      i += 1;
      continue;
    }

    if (mode === '"') {
      if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\' || s[i + 1] === '$')) {
        cur += s[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') {
        mode = null;
        i += 1;
        continue;
      }
      if (c === '$' && s[i + 1] === '(' && s[i + 2] === '(') {
        const end = skipArithmetic(s, i + 1);
        cur += s.slice(i, end);
        i = end;
        continue;
      }
      if (c === '$' && s[i + 1] === '(') {
        if (cur !== '') {
          frags.push({ t: 's', v: cur });
          cur = '';
        }
        const inner = tokenize(s, i + 2, true);
        frags.push({ t: 'g', items: inner.items });
        i = inner.next;
        mode = '"';
        continue;
      }
      if (c === '`') {
        const end = s.indexOf('`', i + 1);
        const innerText = end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
        if (cur !== '') {
          frags.push({ t: 's', v: cur });
          cur = '';
        }
        frags.push({ t: 'g', items: tokenize(innerText).items });
        i = end === -1 ? s.length : end + 1;
        continue;
      }
      cur += c;
      i += 1;
      continue;
    }

    // ---- unquoted ----
    if (c === "'") {
      mode = "'";
      i += 1;
      continue;
    }
    if (c === '"') {
      mode = '"';
      i += 1;
      continue;
    }
    if (c === '\\') {
      cur += s[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1);
      const innerText = end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
      if (cur !== '') {
        frags.push({ t: 's', v: cur });
        cur = '';
      }
      frags.push({ t: 'g', items: tokenize(innerText).items });
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] === '(') {
      const end = skipArithmetic(s, i + 1);
      cur += s.slice(i, end);
      i = end;
      continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      if (cur !== '') {
        frags.push({ t: 's', v: cur });
        cur = '';
      }
      const inner = tokenize(s, i + 2, true);
      frags.push({ t: 'g', items: inner.items });
      i = inner.next;
      continue;
    }
    if (c === '(') {
      if (cur !== '') {
        frags.push({ t: 's', v: cur });
        cur = '';
      }
      const inner = tokenize(s, i + 1, true);
      frags.push({ t: 'g', items: inner.items });
      i = inner.next;
      continue;
    }
    if (c === ')') {
      if (stopAtParen) {
        flushWord();
        return { items, next: i + 1 };
      }
      cur += c;
      i += 1;
      continue;
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      // Heredoc: `<<DELIM` or `<<-DELIM`.
      const stripTabs = s[i + 2] === '-';
      const after = i + (stripTabs ? 3 : 2);
      const { delim, next } = readHeredocDelim(s, after);
      cur += s.slice(i, next);
      heredocs.push({ delim, stripTabs });
      i = next;
      continue;
    }
    if (c === ';') {
      // `;;` (case terminator) behaves like `;` for our purposes.
      pushOp(';');
      i += s[i + 1] === ';' ? 2 : 1;
      continue;
    }
    if (c === '|') {
      if (s[i + 1] === '|') {
        pushOp('||');
        i += 2;
      } else if (s[i + 1] === '&') {
        pushOp('|');
        i += 2;
      } else {
        pushOp('|');
        i += 1;
      }
      continue;
    }
    if (c === '&') {
      // `&>` / `&>>` are redirections, not background separators.
      if (s[i + 1] === '>') {
        let j = i + 1;
        while (j < s.length && s[j] === '>') j += 1;
        cur += s.slice(i, j);
        i = j;
        continue;
      }
      if (s[i + 1] === '&') {
        pushOp('&&');
        i += 2;
      } else {
        pushOp('&');
        i += 1;
      }
      continue;
    }
    if (c === '>' || c === '<') {
      // Redirection operators (`>`, `>>`, `<`, `<<<`, `>&`, `<&`, `2>&1`).
      let j = i;
      while (j < s.length && (s[j] === '>' || s[j] === '<' || s[j] === '&')) j += 1;
      cur += s.slice(i, j);
      i = j;
      continue;
    }
    if (c === '\n' || c === '\r') {
      pushOp(';');
      i += 1;
      if (heredocs.length > 0) i = consumeHeredocs(s, i, heredocs);
      continue;
    }
    if (c === ' ' || c === '\t') {
      flushWord();
      i += 1;
      continue;
    }
    cur += c;
    i += 1;
  }
  flushWord();
  return { items, next: i };
}

/** Flatten token items into a list of raw word-lists (one per sub-command). */
function collectCommands(items: Item[]): string[][] {
  const out: string[][] = [];
  let buf: string[] = [];
  let pending: string[][] = [];
  const flush = (): void => {
    if (buf.length > 0) {
      out.push(buf);
      buf = [];
    }
    if (pending.length > 0) {
      out.push(...pending);
      pending = [];
    }
  };

  for (const it of items) {
    if (it.t === 'op') {
      flush();
      continue;
    }
    let text = '';
    for (const f of it.frags) {
      if (f.t === 's') text += f.v;
      else pending.push(...collectCommands(f.items));
    }
    if (text !== '') buf.push(text);
  }
  flush();
  return out;
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/i;

/**
 * Strip transparent wrappers from a raw word list.
 * Leading `VAR=value` assignments are collected; `timeout`, `nice`, `nohup`
 * and `env` (with their flags/arguments) are removed from the front.
 */
function stripWrappers(words: string[]): { argv: string[]; env?: Record<string, string> } {
  const env: Record<string, string> = {};
  let i = 0;
  const wordAt = (k: number): string => words[k] ?? '';

  while (i < words.length) {
    const w = wordAt(i);
    if (ASSIGN_RE.test(w)) {
      const eq = w.indexOf('=');
      env[w.slice(0, eq)] = w.slice(eq + 1);
      i += 1;
      continue;
    }
    if (w === 'env') {
      i += 1;
      // skip env's own flags (-i, -u NAME, --ignore-environment, ...)
      while (i < words.length && wordAt(i).startsWith('-')) {
        if (wordAt(i) === '-u' || wordAt(i) === '--unset') i += 1;
        i += 1;
      }
      continue;
    }
    if (w === 'nohup') {
      i += 1;
      continue;
    }
    if (w === 'nice') {
      i += 1;
      if (wordAt(i) === '-n' || wordAt(i) === '--adjustment') i += 2;
      else while (i < words.length && /^-\d+$/.test(wordAt(i))) i += 1;
      continue;
    }
    if (w === 'timeout') {
      i += 1;
      while (i < words.length && wordAt(i).startsWith('-')) {
        // `-k SECONDS` / `-s SIGNAL` take a value; other flags do not.
        if (wordAt(i) === '-k' || wordAt(i) === '-s') i += 1;
        i += 1;
      }
      if (i < words.length && DURATION_RE.test(wordAt(i))) i += 1;
      continue;
    }
    break;
  }

  const argv = words.slice(i);
  return { argv, env: Object.keys(env).length > 0 ? env : undefined };
}

/** Split a command line into its statically analysable sub-commands. */
export function parseShell(cmd: string): ParsedCommand[] {
  const { items } = tokenize(cmd);
  const raw = collectCommands(items);
  const out: ParsedCommand[] = [];
  for (const words of raw) {
    const { argv, env } = stripWrappers(words);
    if (argv.length === 0) continue; // pure assignment or empty segment
    out.push(env ? { argv, env } : { argv });
  }
  return out;
}

/** False when `eval`, `source` or `.` appears — any deny then applies. */
export function evaluable(cmd: string): boolean {
  for (const { argv } of parseShell(cmd)) {
    const head = argv[0];
    if (head === 'eval' || head === 'source' || head === '.') return false;
  }
  return true;
}
