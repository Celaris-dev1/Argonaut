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

type Item = { t: 'w'; v: string } | { t: 'op'; v: string } | { t: 'lp' } | { t: 'rp' };

type QuoteMode = "'" | '"' | null;

interface Heredoc {
  delim: string;
  stripTabs: boolean;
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
  while (j < s.length && !/[\s;&|()<>]/.test(s[j])) {
    d += s[j];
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

/** Tokenize a command line into words, operators and parenthesis groups. */
function tokenize(s: string): Item[] {
  const items: Item[] = [];
  let word = '';
  const flush = (): void => {
    if (word !== '') {
      items.push({ t: 'w', v: word });
      word = '';
    }
  };

  // Quote mode to resume once the current `$( ... )` group closes.
  const resume: QuoteMode[] = [];
  let mode: QuoteMode = null;
  const heredocs: Heredoc[] = [];

  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (mode === "'") {
      if (c === "'") {
        mode = null;
        i += 1;
        continue;
      }
      word += c;
      i += 1;
      continue;
    }

    if (mode === '"') {
      if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\' || s[i + 1] === '$')) {
        word += s[i + 1];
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
        word += s.slice(i, end);
        i = end;
        continue;
      }
      if (c === '$' && s[i + 1] === '(') {
        items.push({ t: 'lp' });
        resume.push('"');
        mode = null;
        i += 2;
        continue;
      }
      if (c === '`') {
        const end = s.indexOf('`', i + 1);
        const inner = end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
        items.push({ t: 'lp' });
        items.push(...tokenize(inner));
        items.push({ t: 'rp' });
        i = end === -1 ? s.length : end + 1;
        continue;
      }
      word += c;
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
      word += s[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === '`') {
      // Backtick substitution: tokenize the inner text as a nested group.
      const end = s.indexOf('`', i + 1);
      const inner = end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
      items.push({ t: 'lp' });
      items.push(...tokenize(inner));
      items.push({ t: 'rp' });
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] === '(') {
      const end = skipArithmetic(s, i + 1);
      word += s.slice(i, end);
      i = end;
      continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      items.push({ t: 'lp' });
      resume.push(null);
      i += 2;
      continue;
    }
    if (c === '(') {
      items.push({ t: 'lp' });
      resume.push(null);
      i += 1;
      continue;
    }
    if (c === ')') {
      flush();
      items.push({ t: 'rp' });
      i += 1;
      const r = resume.pop();
      if (r !== undefined) mode = r;
      continue;
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      // Heredoc: `<<DELIM` or `<<-DELIM`.
      const stripTabs = s[i + 2] === '-';
      const after = i + (stripTabs ? 3 : 2);
      const { delim, next } = readHeredocDelim(s, after);
      word += s.slice(i, next);
      heredocs.push({ delim, stripTabs });
      i = next;
      continue;
    }
    if (c === ';') {
      // `;;` (case terminator) behaves like `;` for our purposes.
      flush();
      items.push({ t: 'op', v: ';' });
      i += s[i + 1] === ';' ? 2 : 1;
      continue;
    }
    if (c === '|') {
      flush();
      if (s[i + 1] === '|') {
        items.push({ t: 'op', v: '||' });
        i += 2;
      } else if (s[i + 1] === '&') {
        items.push({ t: 'op', v: '|' });
        i += 2;
      } else {
        items.push({ t: 'op', v: '|' });
        i += 1;
      }
      continue;
    }
    if (c === '&') {
      // `&>` / `&>>` are redirections, not background separators.
      if (s[i + 1] === '>') {
        let j = i + 1;
        while (j < s.length && s[j] === '>') j += 1;
        word += s.slice(i, j);
        i = j;
        continue;
      }
      flush();
      if (s[i + 1] === '&') {
        items.push({ t: 'op', v: '&&' });
        i += 2;
      } else {
        items.push({ t: 'op', v: '&' });
        i += 1;
      }
      continue;
    }
    if (c === '>' || c === '<') {
      // Redirection operators (`>`, `>>`, `<`, `<<<`, `>&`, `<&`, `2>&1`).
      let j = i;
      while (j < s.length && (s[j] === '>' || s[j] === '<' || s[j] === '&')) j += 1;
      word += s.slice(i, j);
      i = j;
      continue;
    }
    if (c === '\n' || c === '\r') {
      flush();
      items.push({ t: 'op', v: ';' });
      i += 1;
      if (heredocs.length > 0) i = consumeHeredocs(s, i, heredocs);
      continue;
    }
    if (c === ' ' || c === '\t') {
      flush();
      i += 1;
      continue;
    }
    word += c;
    i += 1;
  }
  flush();
  return items;
}

/** Find the index just past the `)` matching the `(` at `start`. */
function matchingParen(items: Item[], start: number): number {
  let depth = 1;
  let j = start + 1;
  while (j < items.length && depth > 0) {
    if (items[j].t === 'lp') depth += 1;
    else if (items[j].t === 'rp') depth -= 1;
    j += 1;
  }
  return j; // one past the matching rp (or end on unbalanced input)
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

  let i = 0;
  while (i < items.length) {
    const it = items[i];
    if (it.t === 'op') {
      flush();
      i += 1;
      continue;
    }
    if (it.t === 'lp') {
      // Nested commands are emitted after the enclosing command completes so
      // that `echo $(date)` yields `echo` then `date`, not a stray fragment.
      const end = matchingParen(items, i);
      pending.push(...collectCommands(items.slice(i + 1, end - 1)));
      i = end;
      continue;
    }
    if (it.t === 'rp') {
      i += 1;
      continue;
    }
    buf.push(it.v);
    i += 1;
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

  while (i < words.length) {
    const w = words[i];
    if (ASSIGN_RE.test(w)) {
      const eq = w.indexOf('=');
      env[w.slice(0, eq)] = w.slice(eq + 1);
      i += 1;
      continue;
    }
    if (w === 'env') {
      i += 1;
      // skip env's own flags (-i, -u NAME, --ignore-environment, ...)
      while (i < words.length && words[i].startsWith('-')) {
        if (words[i] === '-u' || words[i] === '--unset') i += 1;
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
      if (words[i] === '-n' || words[i] === '--adjustment') i += 2;
      else while (i < words.length && /^-\d+$/.test(words[i])) i += 1;
      continue;
    }
    if (w === 'timeout') {
      i += 1;
      while (i < words.length && words[i].startsWith('-')) {
        // `-k SECONDS` / `-s SIGNAL` take a value; other flags do not.
        if (words[i] === '-k' || words[i] === '-s') i += 1;
        i += 1;
      }
      if (i < words.length && DURATION_RE.test(words[i])) i += 1;
      continue;
    }
    break;
  }

  const argv = words.slice(i);
  return { argv, env: Object.keys(env).length > 0 ? env : undefined };
}

/** Split a command line into its statically analysable sub-commands. */
export function parseShell(cmd: string): ParsedCommand[] {
  const items = tokenize(cmd);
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
