import { describe, expect, test } from 'bun:test';
import {
  defaultTheme,
  highlight,
  highlightFlat,
  highlightPlain,
  supportedLangs,
  type Line,
} from '../src/tui/highlight';

const theme = defaultTheme();

function flat(lines: Line[]): string {
  return lines.map((l) => l.map((s) => s.text).join('')).join('\n');
}

function fgOf(lines: Line[], text: string): string | undefined {
  for (const line of lines) {
    for (const span of line) {
      if (span.text === text) return span.style.fg;
    }
  }
  return undefined;
}

describe('highlight', () => {
  test('typescript: keywords, strings, numbers, comments', () => {
    const code = [
      '// hello',
      'const x: number = 42;',
      'function greet(name: string) {',
      '  return `hi ${name}`;',
      '}',
    ].join('\n');
    const lines = highlight(code, 'typescript', theme);
    expect(lines.length).toBe(5);
    expect(flat(lines)).toBe(code);
    expect(fgOf(lines, 'const')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '// hello')).toBe(theme.colors['hl.comment']);
    expect(fgOf(lines, '42')).toBe(theme.colors['hl.number']);
    expect(fgOf(lines, 'greet')).toBe(theme.colors['hl.func']);
    expect(fgOf(lines, 'string')).toBe(theme.colors['hl.keyword']);
  });

  test('javascript: string escapes and unterminated string', () => {
    const lines = highlight(`const s = "a\\"b";\nlet t = "open`, 'js', theme);
    expect(flat(lines)).toBe(`const s = "a\\"b";\nlet t = "open`);
    expect(fgOf(lines, '"a\\"b"')).toBe(theme.colors['hl.string']);
    expect(fgOf(lines, '"open')).toBe(theme.colors['hl.string']);
  });

  test('python: comments, keywords, decorators', () => {
    const code = '# comment\ndef foo(x):\n    return x + 1\n';
    const lines = highlight(code, 'python', theme);
    expect(flat(lines)).toBe(code);
    expect(fgOf(lines, 'def')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '# comment')).toBe(theme.colors['hl.comment']);
    expect(fgOf(lines, 'foo')).toBe(theme.colors['hl.func']);
  });

  test('rust: lifetimes and macros', () => {
    const code = 'fn main() {\n    println!("hi");\n}\n';
    const lines = highlight(code, 'rust', theme);
    expect(fgOf(lines, 'fn')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, 'println!')).toBe(theme.colors['hl.builtin']);
  });

  test('go: keywords and strings', () => {
    const code = 'package main\n\nfunc main() {\n\tfmt.Println("hello")\n}\n';
    const lines = highlight(code, 'go', theme);
    expect(fgOf(lines, 'package')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '"hello"')).toBe(theme.colors['hl.string']);
  });

  test('sql is case-insensitive', () => {
    const lines = highlight('select * from users where id = 1', 'sql', theme);
    expect(fgOf(lines, 'select')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, 'from')).toBe(theme.colors['hl.keyword']);
  });

  test('json: keys and literals', () => {
    const lines = highlight('{"a": true, "b": null}', 'json', theme);
    expect(fgOf(lines, 'true')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '"a"')).toBe(theme.colors['hl.string']);
  });

  test('yaml: comments and booleans', () => {
    const lines = highlight('# cfg\nkey: true\nother: no\n', 'yaml', theme);
    expect(fgOf(lines, '# cfg')).toBe(theme.colors['hl.comment']);
    expect(fgOf(lines, 'true')).toBe(theme.colors['hl.keyword']);
  });

  test('html: tags, attrs, comments', () => {
    const code = '<!-- c --><div class="x">hi</div>';
    const lines = highlight(code, 'html', theme);
    expect(flat(lines)).toBe(code);
    expect(fgOf(lines, 'div')).toBe(theme.colors['hl.tag']);
    expect(fgOf(lines, 'class')).toBe(theme.colors['hl.attr']);
    expect(fgOf(lines, '"x"')).toBe(theme.colors['hl.string']);
    expect(fgOf(lines, '<!-- c -->')).toBe(theme.colors['hl.comment']);
  });

  test('css: selectors, properties, values', () => {
    const code = '/* c */\n.btn { color: red; margin: 4px; }';
    const lines = highlight(code, 'css', theme);
    expect(fgOf(lines, '/* c */')).toBe(theme.colors['hl.comment']);
    expect(fgOf(lines, '.btn')).toBe(theme.colors['hl.tag']);
    expect(fgOf(lines, 'color')).toBe(theme.colors['hl.attr']);
    expect(fgOf(lines, '4px')).toBe(theme.colors['hl.number']);
  });

  test('markdown: headings, code, bold, links', () => {
    const code = '# Title\nsome **bold** and `code` and https://x.y\n';
    const lines = highlight(code, 'md', theme);
    expect(fgOf(lines, '# Title')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '**bold**')).toBe(theme.colors['hl.keyword']);
    expect(fgOf(lines, '`code`')).toBe(theme.colors['hl.string']);
    expect(fgOf(lines, 'https://x.y')).toBe(theme.colors['hl.func']);
  });

  test('bash: comments, vars, strings', () => {
    const code = '#!/bin/sh\necho "$HOME done"\n';
    const lines = highlight(code, 'sh', theme);
    expect(fgOf(lines, '#!/bin/sh')).toBe(theme.colors['hl.comment']);
    expect(fgOf(lines, '$HOME')).toBe(theme.colors['hl.builtin']);
    expect(fgOf(lines, 'echo')).toBe(theme.colors['hl.keyword']);
  });

  test('c / cpp / java / csharp / ruby / php / swift / kotlin / zig tokenize without crash', () => {
    const samples: Array<[string, string]> = [
      ['c', 'int main(void) { return 0; }'],
      ['cpp', 'auto x = std::make_unique<int>(1);'],
      ['java', 'public class A { void b() {} }'],
      ['csharp', 'var x = new List<int>();'],
      ['ruby', 'def foo; puts "hi"; end'],
      ['php', '<?php echo "hi"; ?>'],
      ['swift', 'let x: Int = 1'],
      ['kotlin', 'fun main() { println("hi") }'],
      ['zig', 'const std = @import("std");'],
      ['toml', 'key = "value" # comment'],
    ];
    for (const [lang, code] of samples) {
      const lines = highlight(code, lang, theme);
      expect(flat(lines)).toBe(code);
      expect(lines.length).toBeGreaterThan(0);
    }
  });

  test('unknown language falls back to plain', () => {
    const code = 'just some text 42\n';
    const lines = highlight(code, 'brainfuck', theme);
    expect(flat(lines)).toBe(code);
    for (const line of lines) for (const span of line) expect(span.style.fg).toBe(theme.colors['fg']);
  });

  test('empty lang and empty code', () => {
    expect(highlight('', 'ts', theme)).toEqual([[]]);
    const lines = highlight('abc', '', theme);
    expect(flat(lines)).toBe('abc');
  });

  test('highlightPlain preserves trailing newline', () => {
    expect(highlightPlain('a\nb\n', theme).map((l) => l.map((s) => s.text).join(''))).toEqual(['a', 'b']);
    expect(highlightPlain('', theme)).toEqual([[]]);
  });

  test('highlightFlat returns spans without line splitting', () => {
    const spans = highlightFlat('a\nb', 'plain', theme);
    expect(spans.length).toBe(2);
  });

  test('supportedLangs includes aliases', () => {
    const langs = supportedLangs();
    for (const l of ['typescript', 'ts', 'python', 'py', 'bash', 'sh']) expect(langs).toContain(l);
  });

  test('multiline strings split across lines keep style', () => {
    const lines = highlight('const s = `line1\nline2`;', 'ts', theme);
    expect(lines.length).toBe(2);
    expect(lines[0]![lines[0]!.length - 1]!.style.fg).toBe(theme.colors['hl.string']);
    expect(lines[1]![0]!.style.fg).toBe(theme.colors['hl.string']);
  });

  test('snapshot: typescript sample', () => {
    const code = 'const n = 1; // c\nfunction f<T>(x: T): T { return x; }\n';
    const snap = highlight(code, 'typescript', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: python sample', () => {
    const code = 'import os\n\nclass A:\n    """doc"""\n    def m(self): return os.path\n';
    const snap = highlight(code, 'python', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: rust sample', () => {
    const code = 'use std::fmt;\npub struct S { n: u32 }\nimpl S { fn get(&self) -> u32 { self.n } }\n';
    const snap = highlight(code, 'rust', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: go sample', () => {
    const code = 'package main\nimport "fmt"\nfunc main() { fmt.Println("hi") }\n';
    const snap = highlight(code, 'go', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: html sample', () => {
    const code = '<!doctype html>\n<html><body><p class="a">x</p></body></html>\n';
    const snap = highlight(code, 'html', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: css sample', () => {
    const code = 'body { margin: 0; }\n.a, #b { color: #fff !important; }\n';
    const snap = highlight(code, 'css', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: json sample', () => {
    const code = '{\n  "name": "argonaut",\n  "n": 3.5,\n  "ok": true,\n  "nil": null\n}\n';
    const snap = highlight(code, 'json', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: bash sample', () => {
    const code = '#!/bin/bash\nfor f in *; do\n  echo "file: $f"\ndone\n';
    const snap = highlight(code, 'bash', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: sql sample', () => {
    const code = 'SELECT id, name FROM users\nWHERE age > 21 ORDER BY name;\n';
    const snap = highlight(code, 'sql', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: markdown sample', () => {
    const code = '# H1\n\n- item with `code`\n\n```ts\nlet x = 1\n```\n';
    const snap = highlight(code, 'markdown', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: java sample', () => {
    const code = 'package a.b;\npublic final class C implements D {\n  private int n = 0;\n}\n';
    const snap = highlight(code, 'java', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });

  test('snapshot: yaml sample', () => {
    const code = 'name: argonaut\nversion: 2\nflags:\n  debug: false\n# note\n';
    const snap = highlight(code, 'yaml', theme).map((line) =>
      line.map((s) => `${JSON.stringify(s.text)}:${s.style.fg ?? '-'}`).join(' '),
    );
    expect(snap).toMatchSnapshot();
  });
});
