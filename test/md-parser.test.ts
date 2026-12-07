import { describe, test, expect } from 'bun:test';
import { StreamingMdParser, parseMarkdown, type MdNode } from '../src/tui/md/parser';

function types(nodes: MdNode[]): string[] {
  return nodes.map((n) => n.type);
}

describe('StreamingMdParser', () => {
  test('paragraphs split on blank lines', () => {
    const nodes = parseMarkdown('first para\nsecond line\n\nsecond para');
    expect(types(nodes)).toEqual(['paragraph', 'paragraph']);
    expect(nodes[0]!.text).toBe('first para\nsecond line');
    expect(nodes[1]!.text).toBe('second para');
  });

  test('headings with depths', () => {
    const nodes = parseMarkdown('# Title\n## Sub\n### Deep\nnot heading#');
    expect(types(nodes)).toEqual(['heading', 'heading', 'heading', 'paragraph']);
    expect(nodes[0]!.depth).toBe(1);
    expect(nodes[0]!.text).toBe('Title');
    expect(nodes[1]!.depth).toBe(2);
    expect(nodes[2]!.depth).toBe(3);
  });

  test('fenced code with language', () => {
    const nodes = parseMarkdown('```ts\nconst a = 1;\nconst b = 2;\n```');
    expect(types(nodes)).toEqual(['code']);
    expect(nodes[0]!.lang).toBe('ts');
    expect(nodes[0]!.text).toBe('const a = 1;\nconst b = 2;');
  });

  test('tilde fences and empty code', () => {
    const nodes = parseMarkdown('~~~\n~~~');
    expect(types(nodes)).toEqual(['code']);
    expect(nodes[0]!.text).toBe('');
    expect(nodes[0]!.lang).toBeUndefined();
  });

  test('lists', () => {
    const nodes = parseMarkdown('- one\n- two\n* three\n1. four');
    expect(types(nodes)).toEqual(['list']);
    expect(nodes[0]!.children!.map((c) => c.text)).toEqual(['one', 'two', 'three', 'four']);
  });

  test('nested list items nest into previous item', () => {
    const nodes = parseMarkdown('- a\n  - b\n- c');
    expect(types(nodes)).toEqual(['list']);
    expect(nodes[0]!.children!.length).toBe(2);
    expect(nodes[0]!.children![0]!.text).toBe('a\n  b');
    expect(nodes[0]!.children![1]!.text).toBe('c');
  });

  test('blockquote', () => {
    const nodes = parseMarkdown('> line one\n> line two\nafter');
    expect(types(nodes)).toEqual(['quote', 'paragraph']);
    expect(nodes[0]!.children![0]!.text).toBe('line one\nline two');
  });

  test('horizontal rules', () => {
    const nodes = parseMarkdown('---\n***\n___');
    expect(types(nodes)).toEqual(['hr', 'hr', 'hr']);
  });

  test('table detection', () => {
    const nodes = parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |');
    expect(types(nodes)).toEqual(['table']);
    expect(nodes[0]!.children!.map((c) => c.text)).toEqual(['a | b', '1 | 2']);
  });

  test('pipe in plain text is not a table', () => {
    const nodes = parseMarkdown('a | b\nno divider here');
    expect(types(nodes)).toEqual(['paragraph']);
    expect(nodes[0]!.text).toBe('a | b\nno divider here');
  });

  test('streaming: partial chunks produce same result as whole string', () => {
    const src = '# Hi\n\nSome *text* here.\n\n```js\nlet x = 1;\n```\n\n- item 1\n- item 2\n\n> quoted\n\n| h1 | h2 |\n| -- | -- |\n| a  | b  |\n';
    const whole = parseMarkdown(src);
    const p = new StreamingMdParser();
    let streamed: MdNode[] = [];
    for (let i = 0; i < src.length; i += 3) streamed = streamed.concat(p.push(src.slice(i, i + 3)));
    streamed = streamed.concat(p.flush());
    expect(streamed).toEqual(whole);
  });

  test('streaming: token-by-token', () => {
    const p = new StreamingMdParser();
    let out: MdNode[] = [];
    for (const ch of '# Title\n\nbody text') out = out.concat(p.push(ch));
    out = out.concat(p.flush());
    expect(types(out)).toEqual(['heading', 'paragraph']);
    expect(out[0]!.text).toBe('Title');
    expect(out[1]!.text).toBe('body text');
  });

  test('push holds incomplete line until newline arrives', () => {
    const p = new StreamingMdParser();
    expect(p.push('hello wor')).toEqual([]);
    // a paragraph stays open until a blank line, so the completed line is still held
    expect(p.push('ld\n')).toEqual([]);
    expect(p.flush()).toEqual([{ type: 'paragraph', text: 'hello world' }]);
  });

  test('flush emits trailing partial line and open blocks', () => {
    const p = new StreamingMdParser();
    // the fence closes the list during push; flush emits the open code block
    const out = p.push('- item\n```py\nx = 1').concat(p.flush());
    expect(types(out)).toEqual(['list', 'code']);
    expect(out[1]!.lang).toBe('py');
    expect(out[1]!.text).toBe('x = 1');
  });

  test('mixed document', () => {
    const src = '# Plan\n\nIntro text.\n\n```ts\ncode()\n```\n\n---\n\n- step one\n- step two\n\n> note\n';
    const nodes = parseMarkdown(src);
    expect(types(nodes)).toEqual(['heading', 'paragraph', 'code', 'hr', 'list', 'quote']);
    expect(nodes[2]!.lang).toBe('ts');
    expect(nodes[4]!.children!.length).toBe(2);
  });

  test('code block containing blank lines and pseudo-fences in text', () => {
    const nodes = parseMarkdown('```\na\n\nb\n```');
    expect(types(nodes)).toEqual(['code']);
    expect(nodes[0]!.text).toBe('a\n\nb');
  });

  test('heading closes open paragraph', () => {
    const nodes = parseMarkdown('text\n# Head');
    expect(types(nodes)).toEqual(['paragraph', 'heading']);
  });
});
