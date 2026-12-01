// Argonaut — pure-TS syntax highlighting (module 'hl').
// Tokenizes ~20 common languages with regex-based rules and falls back to
// plain rendering for unknown languages. No runtime deps; all colors come
// from the Theme.

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
  link?: string;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

export interface Span {
  text: string;
  style: Style;
}

export type Line = Span[];

// ---------------------------------------------------------------------------
// Theme mapping
// ---------------------------------------------------------------------------

const ROLE_KEYS = {
  keyword: 'hl.keyword',
  string: 'hl.string',
  number: 'hl.number',
  comment: 'hl.comment',
  func: 'hl.func',
  type: 'hl.type',
  ident: 'hl.ident',
  punct: 'hl.punct',
  op: 'hl.op',
  builtin: 'hl.builtin',
  tag: 'hl.tag',
  attr: 'hl.attr',
  regex: 'hl.regex',
  const: 'hl.const',
  plain: 'hl.plain',
} as const;

export type TokenRole = keyof typeof ROLE_KEYS;

function roleColor(theme: Theme, role: TokenRole): string | undefined {
  const key = ROLE_KEYS[role];
  if (theme.colors[key] !== undefined) return theme.colors[key];
  // graceful degradation onto the base palette
  const fallback: Partial<Record<TokenRole, string>> = {
    keyword: 'accent',
    string: 'success',
    number: 'warn',
    comment: 'muted',
    func: 'accent',
    type: 'diffWord',
    const: 'warn',
    builtin: 'diffWord',
    tag: 'error',
    attr: 'warn',
    regex: 'success',
    plain: 'fg',
    ident: 'fg',
    punct: 'muted',
    op: 'muted',
  };
  const fb = fallback[role];
  return fb !== undefined ? theme.colors[fb] : undefined;
}

function styleFor(theme: Theme, role: TokenRole): Style {
  const fg = roleColor(theme, role);
  const s: Style = {};
  if (fg !== undefined) s.fg = fg;
  if (role === 'comment') s.italic = true;
  if (role === 'keyword' || role === 'const') s.bold = true;
  return s;
}

// ---------------------------------------------------------------------------
// Language definitions
// ---------------------------------------------------------------------------

interface Rule {
  role: TokenRole;
  re: RegExp; // must be sticky-flag capable; matched with lastIndex
}

interface LangDef {
  name: string;
  rules: Rule[];
  keywords: string[];
  lineComment?: string[];
  blockComment?: [string, string][];
  strings?: string[]; // quote chars; backtick handled specially for template langs
  caseInsensitiveKeywords?: boolean;
}

const C_LIKE_KEYWORDS =
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield';

function kwRe(words: string[], ci = false): RegExp {
  return new RegExp(`(?:${words.join('|')})\\b`, ci ? 'iy' : 'y');
}

function buildLang(def: {
  name: string;
  keywords: string | string[];
  lineComment?: string[];
  blockComment?: [string, string][];
  strings?: string[];
  ci?: boolean;
  extra?: Rule[];
}): LangDef {
  const words: string[] = typeof def.keywords === 'string' ? def.keywords.split(/\s+/).filter(Boolean) : def.keywords;
  const rules: Rule[] = [];
  // comments first
  for (const lc of def.lineComment ?? []) {
    rules.push({ role: 'comment', re: new RegExp(`${escapeRe(lc)}[^\\n]*`, 'y') });
  }
  for (const [open, close] of def.blockComment ?? []) {
    rules.push({
      role: 'comment',
      re: new RegExp(`${escapeRe(open)}[\\s\\S]*?(?:${escapeRe(close)}|$)`, 'y'),
    });
  }
  // strings
  for (const q of def.strings ?? []) {
    rules.push({ role: 'string', re: stringRe(q) });
  }
  rules.push({ role: 'string', re: /`(?:\\[\s\S]|[^\\`])*`?/y });
  // numbers
  rules.push({ role: 'number', re: /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?)/y });
  // identifiers / keywords
  const kw = kwRe(words, def.ci);
  rules.push({ role: 'keyword', re: kw });
  if (def.extra) rules.push(...def.extra);
  rules.push({ role: 'ident', re: /[A-Za-z_$][\w$]*/y });
  // operators & punctuation
  rules.push({ role: 'op', re: /[+\-*/%=<>!&|^~?:]+/y });
  rules.push({ role: 'punct', re: /[{}()[\];,.@#\\]/y });
  return {
    name: def.name,
    rules,
    keywords: words,
    lineComment: def.lineComment,
    blockComment: def.blockComment,
    strings: def.strings,
    caseInsensitiveKeywords: def.ci,
  };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stringRe(q: string): RegExp {
  const e = escapeRe(q);
  // allows backslash escapes; unterminated string consumes to EOL
  return new RegExp(`${e}(?:\\\\[\\s\\S]|[^\\\\${e}\\n])*${e}?`, 'y');
}

const JS_KEYWORDS = C_LIKE_KEYWORDS.split(' ').concat(['async', 'await', 'of', 'from', 'as', 'delete']);
const TS_KEYWORDS = JS_KEYWORDS.concat([
  'type', 'namespace', 'declare', 'abstract', 'readonly', 'keyof', 'infer', 'satisfies', 'override', 'any', 'unknown', 'never', 'string', 'number', 'boolean', 'object', 'symbol', 'bigint',
]);
const PY_KEYWORDS =
  'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case';
const RUST_KEYWORDS =
  'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while';
const GO_KEYWORDS =
  'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false';
const JAVA_KEYWORDS =
  'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var true false null record sealed yields';
const CS_KEYWORDS =
  'abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double dynamic else enum event explicit extern false finally fixed float for foreach get goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed set short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while record';
const RUBY_KEYWORDS =
  'alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield attr_accessor attr_reader attr_writer require require_relative';
const PHP_KEYWORDS =
  'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield true false null';
const SHELL_KEYWORDS =
  'if then else elif fi for while until do done case esac function in select time coproc return break continue local export readonly declare typeset unset shift source alias eval exec exit trap set echo cd';
const SQL_KEYWORDS =
  'SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP INDEX VIEW JOIN INNER LEFT RIGHT OUTER FULL ON GROUP BY ORDER HAVING LIMIT OFFSET UNION ALL DISTINCT AS AND OR NOT NULL TRUE FALSE PRIMARY KEY FOREIGN REFERENCES DEFAULT UNIQUE CHECK CONSTRAINT EXISTS BETWEEN LIKE IN IS CASE WHEN THEN ELSE END BEGIN COMMIT ROLLBACK TRANSACTION WITH RECURSIVE RETURNING CASCADE';
const CSS_KEYWORDS =
  'important media supports keyframes import charset font-face page root and or not only from to';

const LANGS: Record<string, LangDef> = {
  typescript: buildLang({ name: 'typescript', keywords: TS_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ["'", '"'] }),
  javascript: buildLang({ name: 'javascript', keywords: JS_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ["'", '"'] }),
  python: buildLang({ name: 'python', keywords: PY_KEYWORDS, lineComment: ['#'], strings: ["'", '"'], extra: [{ role: 'op', re: /->/y }] }),
  rust: buildLang({ name: 'rust', keywords: RUST_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"'], extra: [{ role: 'builtin', re: /\b[a-z]\w*!/y }] }),
  go: buildLang({ name: 'go', keywords: GO_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ["'", '"'] }),
  java: buildLang({ name: 'java', keywords: JAVA_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  csharp: buildLang({ name: 'csharp', keywords: CS_KEYWORDS, lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  ruby: buildLang({ name: 'ruby', keywords: RUBY_KEYWORDS, lineComment: ['#'], strings: ['"', "'"] }),
  php: buildLang({ name: 'php', keywords: PHP_KEYWORDS, lineComment: ['//', '#'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  bash: buildLang({ name: 'bash', keywords: SHELL_KEYWORDS, lineComment: ['#'], strings: ['"', "'"] }),
  sql: buildLang({ name: 'sql', keywords: SQL_KEYWORDS, lineComment: ['--'], blockComment: [['/*', '*/']], strings: ["'"], ci: true }),
  json: buildLang({ name: 'json', keywords: ['true', 'false', 'null'], strings: ['"'] }),
  yaml: buildLang({ name: 'yaml', keywords: ['true', 'false', 'null', 'yes', 'no', 'on', 'off'], lineComment: ['#'], strings: ['"', "'"], ci: true }),
  toml: buildLang({ name: 'toml', keywords: ['true', 'false'], lineComment: ['#'], strings: ['"', "'"] }),
  css: buildLang({ name: 'css', keywords: CSS_KEYWORDS, blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  html: buildLang({ name: 'html', keywords: [], strings: ['"', "'"], extra: [] }),
  markdown: buildLang({ name: 'markdown', keywords: [], strings: [] }),
  c: buildLang({ name: 'c', keywords: ('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while NULL true false').split(' '), lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  cpp: buildLang({ name: 'cpp', keywords: ('alignas alignof auto bool break case catch char class const constexpr continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator private protected public register return short signed sizeof static static_cast struct switch template this throw true try typedef typeid typename union unsigned using virtual void volatile while').split(' '), lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  swift: buildLang({ name: 'swift', keywords: 'associatedtype class deinit enum extension func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as any catch false is nil super self throw throws true try'.split(' '), lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  kotlin: buildLang({ name: 'kotlin', keywords: 'as break class continue do else false for fun if in interface is null object return super this throw true try typealias val var when while by catch constructor delegate dynamic field file get import init param property receiver set where abstract actual annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg'.split(' '), lineComment: ['//'], blockComment: [['/*', '*/']], strings: ['"', "'"] }),
  zig: buildLang({ name: 'zig', keywords: 'align allowzero and anyframe anytype asm async await break callconv catch comptime comptime_float comptime_int const continue defer else enum errdefer error export extern fn for if inline noalias nosuspend opaque or packed pub resume return linksection struct suspend switch test threadlocal try union unreachable usingnamespace var volatile while true false null undefined'.split(' '), lineComment: ['//'], strings: ['"', "'"] }),
};

const ALIASES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  py: 'python', python3: 'python', rb: 'ruby', golang: 'go', rs: 'rust',
  cs: 'csharp', 'c#': 'csharp', 'c++': 'cpp', 'cc': 'cpp', 'hpp': 'cpp', h: 'c',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', shellsession: 'bash',
  yml: 'yaml', kt: 'kotlin', kts: 'kotlin', swift: 'swift', m: 'objc',
  html: 'html', xml: 'html', vue: 'html', svelte: 'html', htm: 'html',
  md: 'markdown', markdown: 'markdown', jsonc: 'json', json5: 'json',
  postgres: 'sql', postgresql: 'sql', mysql: 'sql', sqlite: 'sql',
  text: 'plain', txt: 'plain', plaintext: 'plain', '': 'plain',
};

export function supportedLangs(): string[] {
  return Object.keys(LANGS).concat(Object.keys(ALIASES)).sort();
}

function resolveLang(lang: string): LangDef | null {
  const l = lang.trim().toLowerCase();
  if (l === '' || l === 'plain' || l === 'text' || l === 'txt') return null;
  const key = ALIASES[l] ?? l;
  return LANGS[key] ?? null;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Tok {
  role: TokenRole;
  text: string;
}

function tokenize(code: string, lang: LangDef): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = code.length;
  let ws = '';
  while (i < n) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      ws += ch;
      i++;
      continue;
    }
    if (ws) {
      toks.push({ role: 'plain', text: ws });
      ws = '';
    }
    let matched = false;
    for (const rule of lang.rules) {
      rule.re.lastIndex = i;
      const m = rule.re.exec(code);
      if (m && m[0].length > 0 && m.index === i) {
        let role = rule.role;
        // refine identifiers: function call vs type vs plain ident
        if (role === 'ident') {
          const word = m[0];
          if (lang.keywords.includes(word)) role = 'keyword';
          else if (code[i + word.length] === '(') role = 'func';
          else if (/^[A-Z]/.test(word)) role = 'type';
          else role = 'ident';
        }
        toks.push({ role, text: m[0]! });
        i += m[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      toks.push({ role: 'plain', text: ch! });
      i++;
    }
  }
  if (ws) toks.push({ role: 'plain', text: ws });
  return toks;
}

// HTML/XML: tag-aware mini tokenizer
function tokenizeHtml(code: string): Tok[] {
  const toks: Tok[] = [];
  const re = /(<!--[\s\S]*?-->)|(<\/?)([A-Za-z][\w:.-]*)?|(\s*)([A-Za-z_][\w:.-]*)(=)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\/?>)|([^<\s][^<]*?(?=<|$))|(\s+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) toks.push({ role: 'comment', text: m[1]! });
    else if (m[2]) {
      toks.push({ role: 'punct', text: m[2]! });
      if (m[3]) toks.push({ role: 'tag', text: m[3]! });
    } else if (m[5]) {
      if (m[4]) toks.push({ role: 'plain', text: m[4]! });
      toks.push({ role: 'attr', text: m[5]! });
      toks.push({ role: 'op', text: m[6]! });
      toks.push({ role: 'string', text: m[7]! });
    } else if (m[8]) toks.push({ role: 'punct', text: m[8]! });
    else if (m[9]) toks.push({ role: 'plain', text: m[9]! });
    else if (m[10]) toks.push({ role: 'plain', text: m[10]! });
  }
  return toks;
}

// Markdown: headings, fences, inline code, bold/italic
function tokenizeMarkdown(code: string): Tok[] {
  const toks: Tok[] = [];
  for (const rawLine of code.split('\n')) {
    const line = rawLine;
    const h = /^(#{1,6}\s.*)$/.exec(line);
    if (h) {
      toks.push({ role: 'keyword', text: h[1]! });
      toks.push({ role: 'plain', text: '\n' });
      continue;
    }
    const fence = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      toks.push({ role: 'punct', text: (fence[1] ?? '') + (fence[2] ?? '') });
      if (fence[3]) toks.push({ role: 'type', text: fence[3] });
      toks.push({ role: 'plain', text: '\n' });
      continue;
    }
    const re = /(`[^`\n]*`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(https?:\/\/\S+)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) toks.push({ role: 'plain', text: line.slice(last, m.index) });
      if (m[1]) toks.push({ role: 'string', text: m[1]! });
      else if (m[2] || m[3]) toks.push({ role: 'keyword', text: (m[2] ?? m[3])! });
      else if (m[4] || m[5]) toks.push({ role: 'type', text: (m[4] ?? m[5])! });
      else if (m[6]) toks.push({ role: 'func', text: m[6]! });
      last = m.index + m[0].length;
    }
    if (last < line.length) toks.push({ role: 'plain', text: line.slice(last) });
    toks.push({ role: 'plain', text: '\n' });
  }
  // trim trailing newline token duplication
  if (toks.length && toks[toks.length - 1]!.text === '\n' && code.endsWith('\n')) {
    // keep — matches other tokenizers' behavior of preserving structure
  }
  return toks;
}

// CSS: selectors, properties, values
function tokenizeCss(code: string): Tok[] {
  const toks: Tok[] = [];
  const re = /(\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([.#]?[A-Za-z_][\w-]*(?=\s*\{))|([\w-]+)(?=\s*:)|(-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|fr|deg)?)|([{}:;,()])|(\s+|.)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) toks.push({ role: 'comment', text: m[1]! });
    else if (m[2]) toks.push({ role: 'string', text: m[2]! });
    else if (m[3]) toks.push({ role: 'tag', text: m[3]! });
    else if (m[4]) toks.push({ role: 'attr', text: m[4]! });
    else if (m[5]) toks.push({ role: 'number', text: m[5]! });
    else if (m[6]) toks.push({ role: 'punct', text: m[6]! });
    else if (m[7]) toks.push({ role: 'plain', text: m[7]! });
  }
  return toks;
}

// Shell: strings, variables, comments
// Shell: strings, variables, comments
function tokenizeShell(code: string): Tok[] {
  const toks: Tok[] = [];
  const kw: string[] = LANGS['bash']!.keywords;
  const kwAlt = kw.map(escapeRe).join("|");
  const re = new RegExp(
    "(#.*$)|(\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*')|(\\$\\{[^}]*\\}|\\$\\w+|\\$[?$#@!*0-9])|\\b(" + kwAlt + ")\\b|(\\s+)|([^\\s#\"'\\$]+)",
    "gm",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) toks.push({ role: 'comment', text: m[1]! });
    else if (m[2]) {
      const q = m[2];
      if (q[0] === '"') {
        const parts = q.split(/(\$\{[^}]*\}|\$\w+|\$[?$#@!*0-9])/);
        for (const part of parts) {
          if (!part) continue;
          if (/^\$/.test(part)) toks.push({ role: 'builtin', text: part });
          else toks.push({ role: 'string', text: part });
        }
      } else {
        toks.push({ role: 'string', text: q });
      }
    } else if (m[3]) toks.push({ role: 'builtin', text: m[3]! });
    else if (m[4]) toks.push({ role: 'keyword', text: m[4]! });
    else if (m[5]) toks.push({ role: 'plain', text: m[5]! });
    else if (m[6]) {
      const chunk = m[6];
      if (/[|&;<>()`\\]/.test(chunk)) toks.push({ role: 'op', text: chunk });
      else toks.push({ role: 'plain', text: chunk });
    }
  }
  return toks;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Split token stream into lines (each line is an array of styled spans). */
export function highlight(code: string, lang: string, theme: Theme): Line[] {
  const def = resolveLang(lang);
  let toks: Tok[];
  if (!def) {
    toks = [{ role: 'plain', text: code }];
  } else if (def.name === 'html') {
    toks = tokenizeHtml(code);
  } else if (def.name === 'markdown') {
    toks = tokenizeMarkdown(code);
  } else if (def.name === 'css') {
    toks = tokenizeCss(code);
  } else if (def.name === 'bash') {
    toks = tokenizeShell(code);
  } else {
    toks = tokenize(code, def);
  }
  return toLines(toks, theme);
}

function toLines(toks: Tok[], theme: Theme): Line[] {
  const lines: Line[] = [];
  let cur: Line = [];
  for (const t of toks) {
    const parts = t.text.split('\n');
    for (let k = 0; k < parts.length; k++) {
      if (k > 0) {
        lines.push(cur);
        cur = [];
      }
      if (parts[k]) cur.push({ text: parts[k]!, style: styleFor(theme, t.role) });
    }
  }
  lines.push(cur);
  return lines;
}

/** Convenience: single flat list of spans (no line splitting). */
export function highlightFlat(code: string, lang: string, theme: Theme): Span[] {
  return highlight(code, lang, theme).flat();
}

/** Plain fallback: whole input as one unstyled span per line. */
export function highlightPlain(code: string, theme: Theme): Line[] {
  const style: Style = {};
  const fg = theme.colors['fg'];
  if (fg !== undefined) style.fg = fg;
  const lines = code.split('\n');
  // preserve trailing newline semantics: "a\n" -> ["a", ""]
  if (code.endsWith('\n')) lines.pop();
  return lines.map((l) => (l ? [{ text: l, style }] : []));
}

/** Default built-in theme used when callers don't have one yet. */
export function defaultTheme(): Theme {
  return {
    name: 'argonaut-dark',
    mode: 'dark',
    colors: {
      bg: '#1e1e2e',
      fg: '#cdd6f4',
      muted: '#9399b2',
      accent: '#89b4fa',
      error: '#f38ba8',
      warn: '#fab387',
      success: '#a6e3a1',
      diffAdd: '#a6e3a1',
      diffDel: '#f38ba8',
      diffWord: '#94e2d5',
      codeBg: '#181825',
      user: '#89b4fa',
      assistant: '#cdd6f4',
      tool: '#b4befe',
      thinking: '#9399b2',
      perm: '#fab387',
      border: '#585b70',
      sel: '#45475a',
      'hl.keyword': '#cba6f7',
      'hl.string': '#a6e3a1',
      'hl.number': '#fab387',
      'hl.comment': '#9399b2',
      'hl.func': '#89b4fa',
      'hl.type': '#94e2d5',
      'hl.ident': '#cdd6f4',
      'hl.punct': '#9399b2',
      'hl.op': '#f5c2e7',
      'hl.builtin': '#94e2d5',
      'hl.tag': '#f38ba8',
      'hl.attr': '#fab387',
      'hl.regex': '#a6e3a1',
      'hl.const': '#fab387',
      'hl.plain': '#cdd6f4',
    },
  };
}
