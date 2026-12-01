/**
 * shell-parser — §3 static analysis of shell command lines.
 *
 * `parseShell` splits a command line into the individual sub-commands the
 * permission engine must evaluate:
 *   - separators: `&&`, `||`, `;`, `|`, `&`, newlines
 *   - subshells:  `( ... )` and command substitution `$( ... )`
 * and strips the transparent wrappers `timeout`, `nice`, `nohup`, `env`
 * and leading `VAR=value` assignments (collected into `env`).
 *
 * `evaluable` reports whether the command line contains only statically
 * analysable commands: `eval`, `source` (and its POSIX alias `.`) hide their
 * payload from parsing, so any configured deny must apply to the whole
 * invocation.
 *
 * Quoting is honoured: separators and parentheses inside single or double
 * quotes never split.
 */

export interface ParsedCommand {
  argv: string[];
  env?: Record<string, string>;
}

type Item = { t: 'w'; v: string } | { t: 'op'; v: string } | { t: 'lp' } | { t: 'rp' };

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

  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== "'") {
        word += s[j];
        j += 1;
      }
      i = j + 1; // skip closing quote (unterminated: consume to end)
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\' && (s[j + 1] === '"' || s[j + 1] === '\\' || s[j + 1] === '$')) {
          word += s[j + 1];
          j += 2;
          continue;
        }
        if (s[j] === '"') break;
        word += s[j];
        j += 1;
      }
      i = j + 1;
      continue;
    }
    if (c === '\\') {
      word += s[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      flush();
      items.push({ t: 'lp' });
      i += 2;
      continue;
    }
    if (c === '(') {
      flush();
      items.push({ t: 'lp' });
      i += 1;
      continue;
    }
    if (c === ')') {
      flush();
      items.push({ t: 'rp' });
      i += 1;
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
      } else {
        items.push({ t: 'op', v: '|' });
        i += 1;
      }
      continue;
    }
    if (c === '&') {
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
    if (c === '\n' || c === '\r') {
      flush();
      items.push({ t: 'op', v: ';' });
      i += 1;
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
  const flush = (): void => {
    if (buf.length > 0) {
      out.push(buf);
      buf = [];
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
      const end = matchingParen(items, i);
      out.push(...collectCommands(items.slice(i + 1, end - 1)));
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
        // `-k SECONDS` / `-s SECONDS` take a value; long flags do not.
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
