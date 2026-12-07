import { describe, expect, test } from 'bun:test';
import {
  SlashComplete,
  inSlashToken,
  slashFuzzyScore,
  type SlashCommandLike,
  type SlashRegistryLike,
} from '../src/tui/input/slashcomplete';

function makeRegistry(cmds: SlashCommandLike[]): SlashRegistryLike {
  return { list: () => cmds };
}

const commands: SlashCommandLike[] = [
  { name: 'help', description: 'Show help' },
  { name: 'model', description: 'Switch model', args: '[name]' },
  { name: 'compact', description: 'Compact the conversation' },
  { name: 'clear', description: 'Clear the screen' },
  { name: 'mcp', description: 'Manage MCP servers (wave 3)' },
];

/** Tiny fake buffer capturing text calls. */
class FakeBuf {
  lines = new Map<number, string>();
  text(x: number, y: number, s: string): void {
    const prev = this.lines.get(y) ?? '';
    const arr = prev.split('');
    for (let i = 0; i < s.length; i++) arr[x + i] = s.charAt(i);
    this.lines.set(y, arr.map((c) => c ?? ' ').join(''));
  }
  fill(x: number, y: number, w: number, _h: number, ch: string): void {
    const prev = this.lines.get(y) ?? '';
    const arr = prev.split('');
    for (let i = 0; i < w; i++) arr[x + i] = ch;
    this.lines.set(y, arr.map((c) => c ?? ' ').join(''));
  }
}

describe('slashFuzzyScore', () => {
  test('prefix beats substring beats subsequence', () => {
    const prefix = slashFuzzyScore('mo', 'model');
    const sub = slashFuzzyScore('de', 'model');
    const seq = slashFuzzyScore('ml', 'model');
    expect(prefix).toBeGreaterThan(sub);
    expect(sub).toBeGreaterThan(seq);
  });

  test('no match returns -1', () => {
    expect(slashFuzzyScore('zz', 'model')).toBe(-1);
  });

  test('empty query matches everything with score 0', () => {
    expect(slashFuzzyScore('', 'model')).toBe(0);
  });
});

describe('inSlashToken', () => {
  test('true for bare slash and partial command', () => {
    expect(inSlashToken('/')).toBe(true);
    expect(inSlashToken('/mo')).toBe(true);
  });

  test('true for exact command with trailing space (arg hint phase)', () => {
    expect(inSlashToken('/model ')).toBe(true);
  });

  test('false once args are being typed or token is not first', () => {
    expect(inSlashToken('/model gpt')).toBe(false);
    expect(inSlashToken('hello /mo')).toBe(false);
    expect(inSlashToken('')).toBe(false);
  });
});

describe('SlashComplete', () => {
  const reg = makeRegistry(commands);

  test('opens on slash input and lists matching commands sorted by score', () => {
    const sc = new SlashComplete(reg);
    expect(sc.update('/m')).toBe(true);
    const names = sc.items().map((i) => i.name);
    expect(names).toContain('model');
    expect(names).toContain('mcp');
    expect(names).toContain('compact');
    // prefix match first
    expect(names[0]).toBe('model');
  });

  test('shows descriptions and argument hints in items', () => {
    const sc = new SlashComplete(reg);
    sc.update('/model');
    const item = sc.items().find((i) => i.name === 'model')!;
    expect(item.description).toBe('Switch model');
    expect(item.args).toBe('[name]');
    expect(item.insert).toBe('/model');
  });

  test('closes when no commands match', () => {
    const sc = new SlashComplete(reg);
    expect(sc.update('/zzz')).toBe(false);
    expect(sc.visible).toBe(false);
  });

  test('closes when input leaves the slash token', () => {
    const sc = new SlashComplete(reg);
    sc.update('/mo');
    expect(sc.visible).toBe(true);
    sc.update('/model gpt');
    expect(sc.visible).toBe(false);
  });

  test('keyboard navigation wraps and tab cycles', () => {
    const sc = new SlashComplete(reg);
    sc.update('/m');
    const first = sc.selectedIndex();
    const n = sc.items().length;
    sc.onKey({ key: 'down' });
    expect(sc.selectedIndex()).toBe((first + 1) % n);
    sc.onKey({ key: 'up' });
    sc.onKey({ key: 'up' });
    expect(sc.selectedIndex()).toBe((first - 1 + n) % n);
    sc.onKey({ key: 'tab' });
    expect(sc.selectedIndex()).toBe(first);
  });

  test('accept returns completed command with trailing space when it takes args', () => {
    const sc = new SlashComplete(reg);
    sc.update('/mod');
    const accepted = sc.accept();
    expect(accepted).toBe('/model ');
    expect(sc.visible).toBe(false);
  });

  test('accept returns bare command when it takes no args', () => {
    const sc = new SlashComplete(reg);
    sc.update('/cle');
    expect(sc.accept()).toBe('/clear');
  });

  test('esc closes and consumes the key', () => {
    const sc = new SlashComplete(reg);
    sc.update('/m');
    expect(sc.onKey({ key: 'esc' })).toBe(true);
    expect(sc.visible).toBe(false);
  });

  test('enter is not consumed (editor submits)', () => {
    const sc = new SlashComplete(reg);
    sc.update('/m');
    expect(sc.onKey({ key: 'enter' })).toBe(false);
  });

  test('arg hint appears for exact command followed by space', () => {
    const sc = new SlashComplete(reg);
    sc.update('/model ');
    expect(sc.visible).toBe(true);
    const hint = sc.argHint();
    expect(hint).not.toBeNull();
    expect(hint!.args).toBe('[name]');
  });

  test('render draws rows with selection marker and truncates to width', () => {
    const sc = new SlashComplete(reg, { width: 30 });
    sc.update('/m');
    const buf = new FakeBuf();
    sc.render(buf, 0, 0, { fg: 'ansi7' }, { fg: 'ansi8' });
    const first = sc.items()[sc.selectedIndex()]!.name;
    const line0 = buf.lines.get(0)!;
    expect(line0.startsWith(`› /${first}`)).toBe(true);
    expect(line0.length).toBeLessThanOrEqual(30);
    // other rows use plain marker
    const line1 = buf.lines.get(1)!;
    expect(line1.startsWith('  /')).toBe(true);
  });

  test('render includes arg hint row when present', () => {
    const sc = new SlashComplete(reg, { width: 40 });
    sc.update('/model ');
    const buf = new FakeBuf();
    sc.render(buf, 0, 0);
    const texts = [...buf.lines.values()].join('\n');
    expect(texts).toContain('args: [name]');
  });

  test('render is a no-op when closed', () => {
    const sc = new SlashComplete(reg);
    sc.update('/zzz');
    const buf = new FakeBuf();
    sc.render(buf, 0, 0);
    expect(buf.lines.size).toBe(0);
  });

  test('maxRows limits visible rows', () => {
    const many: SlashCommandLike[] = Array.from({ length: 15 }, (_, i) => ({
      name: `cmd${i}`,
      description: `command ${i}`,
    }));
    const sc = new SlashComplete(makeRegistry(many), { maxRows: 5 });
    sc.update('/');
    expect(sc.items().length).toBe(15);
    expect(sc.visibleRows()).toBe(5);
  });
});
