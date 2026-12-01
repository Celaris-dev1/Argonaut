import { describe, expect, test } from 'bun:test';
import { parseMarkdown } from '../src/tui/md/parser.ts';
import {
  renderMarkdown,
  parseInline,
  wrapSpans,
  stringWidth,
  linesToText,
} from '../src/tui/md/render.ts';
import { loadTheme } from '../src/tui/theme.ts';

const theme = loadTheme('dark');

function render(src: string, width = 40): string {
  return linesToText(renderMarkdown(parseMarkdown(src), width, theme));
}

function renderLines(src: string, width = 40) {
  return renderMarkdown(parseMarkdown(src), width, theme);
}

describe('stringWidth', () => {
  test('counts ascii as one column each', () => {
    expect(stringWidth('hello')).toBe(5);
  });

  test('counts wide CJK characters as two columns', () => {
    expect(stringWidth('日本')).toBe(4);
    expect(stringWidth('a日b')).toBe(4);
  });

  test('counts combining marks as zero width', () => {
    expect(stringWidth('e\u0301')).toBe(1);
  });
});

describe('parseInline', () => {
  test('parses bold text', () => {
    const spans = parseInline('a **bold** b', theme);
    const bold = spans.find((s) => s.text === 'bold');
    expect(bold).toBeDefined();
    expect(bold!.style.bold).toBe(true);
  });

  test('parses italic text', () => {
    const spans = parseInline('an *italic* word', theme);
    const it = spans.find((s) => s.text === 'italic');
    expect(it).toBeDefined();
    expect(it!.style.italic).toBe(true);
  });

  test('parses inline code with code background', () => {
    const spans = parseInline('use `npm i` now', theme);
    const code = spans.find((s) => s.text === 'npm i');
    expect(code).toBeDefined();
    expect(code!.style.bg).toBe(theme.colors['codeBg']);
  });

  test('parses links into underlined spans with link target', () => {
    const spans = parseInline('see [docs](https://x.y)', theme);
    const link = spans.find((s) => s.text === 'docs');
    expect(link).toBeDefined();
    expect(link!.style.underline).toBe(true);
    expect(link!.style.link).toBe('https://x.y');
  });

  test('leaves unmatched markers literal', () => {
    const spans = parseInline('a **b', theme);
    expect(spans.map((s) => s.text).join('')).toBe('a **b');
  });

  test('nests bold inside italic', () => {
    const spans = parseInline('*a **b** c*', theme);
    const b = spans.find((s) => s.text === 'b');
    expect(b).toBeDefined();
    expect(b!.style.bold).toBe(true);
    expect(b!.style.italic).toBe(true);
  });
});

describe('wrapSpans', () => {
  test('wraps on word boundaries', () => {
    const lines = wrapSpans([{ text: 'one two three four', style: {} }], 9);
    expect(lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['one two', 'three', 'four']);
  });

  test('hard-breaks over-long words', () => {
    const lines = wrapSpans([{ text: 'abcdefghij', style: {} }], 4);
    expect(lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['abcd', 'efgh', 'ij']);
  });

  test('never splits a wide character across lines', () => {
    const lines = wrapSpans([{ text: '日本語', style: {} }], 3);
    const texts = lines.map((l) => l.map((s) => s.text).join(''));
    expect(texts).toEqual(['日', '本', '語']);
    for (const t of texts) expect(stringWidth(t)).toBeLessThanOrEqual(3);
  });

  test('preserves span styles across a wrap', () => {
    const lines = wrapSpans(
      [
        { text: 'aaa ', style: {} },
        { text: 'bbb', style: { bold: true } },
      ],
      4,
    );
    const flat = lines.flat();
    const bold = flat.find((s) => s.text === 'bbb');
    expect(bold?.style.bold).toBe(true);
  });

  test('drops leading whitespace on continuation lines', () => {
    const lines = wrapSpans([{ text: 'aa   bb', style: {} }], 3);
    expect(lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['aa', 'bb']);
  });
});

describe('renderMarkdown', () => {
  test('renders a paragraph', () => {
    expect(render('hello world')).toBe('hello world');
  });

  test('wraps paragraphs to the requested width', () => {
    const lines = renderLines('the quick brown fox jumps over the lazy dog', 12);
    for (const line of lines) {
      expect(stringWidth(line.map((s) => s.text).join(''))).toBeLessThanOrEqual(12);
    }
    expect(lines.length).toBeGreaterThan(1);
  });

  test('renders headings with a marker and bold style', () => {
    const lines = renderLines('# Title');
    const text = linesToText(lines);
    expect(text).toContain('Title');
    expect(text.startsWith('# ')).toBe(true);
    const span = lines[0]!.find((s) => s.text.includes('Title'));
    expect(span?.style.bold).toBe(true);
  });

  test('renders a bullet list with bullets', () => {
    const text = render('- alpha\n- beta');
    expect(text).toContain('• alpha');
    expect(text).toContain('• beta');
  });

  test('renders blockquotes with a bar prefix', () => {
    const text = render('> quoted line');
    expect(text).toContain('│ quoted line');
  });

  test('renders a horizontal rule', () => {
    const text = render('---');
    expect(text).toContain('─');
  });

  test('separates blocks with a blank line', () => {
    const nodes = [
      { type: 'paragraph' as const, text: 'first' },
      { type: 'paragraph' as const, text: 'second' },
    ];
    const lines = renderMarkdown(nodes, 40, theme);
    expect(linesToText(lines)).toBe('first\n\nsecond');
  });

  test('renders code blocks with the code background', () => {
    const lines = renderLines('```ts\nconst x = 1;\n```');
    const spans = lines.flat();
    expect(spans.some((s) => s.style.bg === theme.colors['codeBg'])).toBe(true);
    expect(linesToText(lines)).toContain('const x = 1;');
  });

  test('delegates code highlighting to the highlight module', () => {
    const lines = renderLines('```ts\nconst x = 1;\n```');
    const spans = lines.flat();
    // `const` is a keyword and should be styled bold by the highlighter.
    const kw = spans.find((s) => s.text.includes('const'));
    expect(kw).toBeDefined();
    expect(kw!.style.bold).toBe(true);
  });

  test('code block lines fit within the width', () => {
    const lines = renderLines('```\n' + 'x'.repeat(100) + '\n```', 20);
    for (const line of lines) {
      expect(stringWidth(line.map((s) => s.text).join(''))).toBeLessThanOrEqual(20);
    }
  });

  test('renders a table with a header separator', () => {
    const text = render('| a | b |\n| --- | --- |\n| 1 | 2 |');
    expect(text).toContain('a');
    expect(text).toContain('1');
    expect(text).toContain('─');
    expect(text).toContain('│');
  });

  test('renders inline emphasis inside paragraphs', () => {
    const lines = renderLines('this is **bold** text');
    const bold = lines.flat().find((s) => s.text === 'bold');
    expect(bold?.style.bold).toBe(true);
  });

  test('handles empty input', () => {
    expect(renderMarkdown([], 40, theme)).toEqual([]);
  });

  test('renders multiple blocks in order', () => {
    const text = render('# H\n\npara\n\n- item');
    const idxH = text.indexOf('H');
    const idxP = text.indexOf('para');
    const idxL = text.indexOf('item');
    expect(idxH).toBeLessThan(idxP);
    expect(idxP).toBeLessThan(idxL);
  });

  test('is deterministic across repeated renders', () => {
    const src = '# Title\n\nSome **bold** and `code`.\n\n- a\n- b\n\n```js\nlet y = 2;\n```';
    expect(render(src)).toBe(render(src));
  });

  test('unknown language falls back gracefully', () => {
    const text = render('```notalang\nplain text here\n```');
    expect(text).toContain('plain text here');
  });
});
