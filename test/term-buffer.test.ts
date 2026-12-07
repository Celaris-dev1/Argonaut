// term-buffer: cell grid used by components and the renderer.
import { describe, test, expect } from 'bun:test';
import { CellBuffer } from '../src/tui/term/buffer.ts';

const row = (b: CellBuffer, y: number): string =>
  Array.from({ length: b.cols }, (_, x) => b.get(x, y)?.ch ?? '').join('');

describe('CellBuffer', () => {
  test('starts blank with the requested size', () => {
    const b = new CellBuffer(4, 2);
    expect(b.cols).toBe(4);
    expect(b.rows).toBe(2);
    expect(b.cells.length).toBe(8);
    expect(row(b, 0)).toBe('    ');
    expect(b.get(0, 0)).toEqual({ ch: ' ', style: {} });
  });

  test('get returns undefined outside the buffer', () => {
    const b = new CellBuffer(2, 2);
    expect(b.get(2, 0)).toBeUndefined();
    expect(b.get(0, -1)).toBeUndefined();
  });

  test('set writes one cell and ignores out-of-range writes', () => {
    const b = new CellBuffer(3, 1);
    b.set(1, 0, 'x', { bold: true });
    b.set(9, 0, 'y');
    b.set(-1, 0, 'z');
    expect(row(b, 0)).toBe(' x ');
    expect(b.get(1, 0)!.style).toEqual({ bold: true });
  });

  test('text writes left to right and stops at the right edge', () => {
    const b = new CellBuffer(5, 1);
    b.text(1, 0, 'abcdef');
    expect(row(b, 0)).toBe(' abcd');
  });

  test('text is wide-char aware: a CJK char takes two cells', () => {
    const b = new CellBuffer(6, 1);
    b.text(0, 0, '日a');
    expect(b.get(0, 0)).toMatchObject({ ch: '日', wide: true });
    expect(b.get(1, 0)!.ch).toBe('');
    expect(b.get(2, 0)!.ch).toBe('a');
  });

  test('a wide char that does not fit at the edge is not split', () => {
    const b = new CellBuffer(3, 1);
    b.text(2, 0, '日');
    expect(row(b, 0)).toBe('   ');
  });

  test('overwriting half of a wide pair blanks the other half', () => {
    const b = new CellBuffer(4, 1);
    b.text(0, 0, '日');
    b.set(1, 0, 'x');
    expect(b.get(0, 0)!.ch).toBe(' ');
    expect(b.get(0, 0)!.wide).toBeUndefined();
    expect(b.get(1, 0)!.ch).toBe('x');
  });

  test('a combining mark attaches to the previous cell', () => {
    const b = new CellBuffer(3, 1);
    b.text(0, 0, 'éx');
    expect(b.get(0, 0)!.ch).toBe('é');
    expect(b.get(1, 0)!.ch).toBe('x');
  });

  test('fill paints a rectangle', () => {
    const b = new CellBuffer(4, 3);
    b.fill(1, 1, 2, 2, '#', { fg: '#fff' });
    expect(row(b, 0)).toBe('    ');
    expect(row(b, 1)).toBe(' ## ');
    expect(row(b, 2)).toBe(' ## ');
    expect(b.get(2, 2)!.style).toEqual({ fg: '#fff' });
  });

  test('clear resets every cell to a blank with the given style', () => {
    const b = new CellBuffer(2, 2);
    b.text(0, 0, 'hi');
    b.clear({ bg: '#000' });
    expect(row(b, 0)).toBe('  ');
    expect(b.get(1, 1)!.style).toEqual({ bg: '#000' });
  });
});
