import { describe, expect, test } from 'bun:test';
import { closestText, locate } from '../src/tools/match.ts';

/** Apply one located edit the way the tools do. */
function apply(content: string, old: string, next: string): string | undefined {
  const found = locate(content, old, next);
  if (found === undefined || found.hits.length !== 1) return undefined;
  const at = content.indexOf(found.needle);
  return content.slice(0, at) + found.replacement + content.slice(at + found.needle.length);
}

describe('locate', () => {
  test('prefers the exact text', () => {
    expect(apply('a b a\n', 'b', 'c')).toBe('a c a\n');
  });

  test('ignores trailing whitespace in the file and in the snippet', () => {
    expect(apply('if (x) {  \n  go();\n}\n', 'if (x) {\n  go();   \n}', 'if (y) {\n  go();\n}')).toBe('if (y) {\n  go();\n}\n');
  });

  test('matches typographic quotes, and keeps unchanged lines as they are in the file', () => {
    const file = 'title: \u201CHello\u201D\nbody: it\u2019s fine\n';
    expect(apply(file, 'title: "Hello"\nbody: it\'s fine', 'title: "Hello"\nbody: new')).toBe('title: \u201CHello\u201D\nbody: new\n');
  });

  test('re-indents the replacement when the snippet lost its indentation', () => {
    const file = 'class A {\n    run() {\n        go();\n    }\n}\n';
    const out = apply(file, 'run() {\n    go();\n}', 'run() {\n    if (ok) {\n        go();\n    }\n}');
    expect(out).toBe('class A {\n    run() {\n        if (ok) {\n            go();\n        }\n    }\n}\n');
  });

  test('re-indents from spaces to tabs', () => {
    expect(apply('\tif x:\n\t\tgo()\n', '  if x:\n    go()', '  if x:\n    stop()')).toBe('\tif x:\n\t\tstop()\n');
  });

  test('drops line numbers copied from read, also when only the first line lacks one', () => {
    const file = 'a() {\n  one();\n  two();\n}\n';
    expect(apply(file, '2|   one();\n3|   two();', '2|   one();\n3|   three();')).toBe('a() {\n  one();\n  three();\n}\n');
    expect(apply(file, '  one();\n3|   two();\n4| }', '  one();\n3|   three();\n4| }')).toBe('a() {\n  one();\n  three();\n}\n');
    expect(apply(file, '2:   one();\n3:   two();\n', '  one();\n')).toBe('a() {\n  one();\n}\n');
  });

  test('keeps numbers that are part of the text or belong to other lines', () => {
    expect(apply('1| x\n2| y\n', '1| x\n2| y', '1| x\n2| z')).toBe('1| x\n2| z\n');
    expect(locate('one\ntwo\nthree\n', '7| two\n8| three', '7| two\n8| four')).toBeUndefined();
    expect(locate('one\ntwo\nthree\n', '2| two\n9| three', '2| two')).toBeUndefined();
  });

  test('refuses inconsistent indentation', () => {
    expect(locate('a:\n    b\n  c\n', 'a:\n  b\n  c', 'a:\n  d')).toBeUndefined();
  });

  test('reports every tolerant match so the caller can refuse an ambiguous one', () => {
    expect(locate('  go();\n    go();\n', 'go(); ', 'x')?.hits.length).toBe(2);
  });

  test('keeps CRLF line endings', () => {
    expect(apply('a  \r\nb\r\nc\r\n', 'a\nb', 'a\nx\ny')).toBe('a  \r\nx\r\ny\r\nc\r\n');
  });

  test('deleting whole lines leaves no empty line behind', () => {
    expect(apply('a\nb  \nc\n', 'b\n', '')).toBe('a\nc\n');
  });
});

describe('closestText', () => {
  test('shows the most similar lines with their numbers', () => {
    const file = 'one\nfunction total(items) {\n  return sum(items);\n}\n';
    expect(closestText(file, 'function total(list) {\n  return sum(list);\n}')).toContain('2: function total(items) {');
  });

  test('is empty when nothing is close', () => {
    expect(closestText('alpha\nbeta\n', 'const gamma = delta;')).toBe('');
  });
});
