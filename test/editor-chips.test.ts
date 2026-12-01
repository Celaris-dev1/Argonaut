import { describe, expect, test } from 'bun:test';
import { ChipTray } from '../src/tui/input/chips';
import type { ImagePart } from '../src/core/types';

const img = (mime = 'image/png'): ImagePart => ({
  type: 'image',
  mime,
  data: new Uint8Array([1, 2, 3]),
});

describe('ChipTray.addImage', () => {
  test('returns sequential [Image #N] markers', () => {
    const tray = new ChipTray();
    expect(tray.addImage(img())).toBe('[Image #1]');
    expect(tray.addImage(img())).toBe('[Image #2]');
    expect(tray.addImage(img('image/jpeg'))).toBe('[Image #3]');
  });

  test('chips are listed with payloads', () => {
    const tray = new ChipTray();
    const a = img();
    tray.addImage(a);
    const chip = tray.get('[Image #1]');
    expect(chip).toBeDefined();
    expect(chip!.kind).toBe('image');
    expect(chip!.image).toBe(a);
  });
});

describe('ChipTray.addPaste', () => {
  test('small pastes pass through unchanged', () => {
    const tray = new ChipTray();
    const text = 'line1\nline2\nline3';
    expect(tray.addPaste(text)).toBe(text);
    expect(tray.list()).toHaveLength(0);
  });

  test('large pastes collapse to [Pasted text #N +X lines]', () => {
    const tray = new ChipTray();
    const text = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
    const marker = tray.addPaste(text);
    expect(marker).toBe('[Pasted text #1 +12 lines]');
    const chip = tray.get(marker)!;
    expect(chip.kind).toBe('paste');
    expect(chip.text).toBe(text);
    expect(chip.lines).toBe(12);
  });

  test('exactly 10 lines does not collapse, 11 does', () => {
    const tray = new ChipTray();
    const ten = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n');
    expect(tray.addPaste(ten)).toBe(ten);
    const eleven = ten + '\nl10';
    expect(tray.addPaste(eleven)).toBe('[Pasted text #1 +11 lines]');
  });

  test('custom collapse threshold is honored', () => {
    const tray = new ChipTray({ collapseLines: 2 });
    expect(tray.addPaste('a\nb\nc')).toBe('[Pasted text #1 +3 lines]');
  });

  test('trailing newline does not inflate line count', () => {
    const tray = new ChipTray();
    const ten = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n') + '\n';
    expect(tray.addPaste(ten)).toBe(ten);
  });
});

describe('ChipTray.resolve', () => {
  test('strips image markers and returns images in order', () => {
    const tray = new ChipTray();
    const a = img();
    const b = img('image/jpeg');
    tray.addImage(a);
    tray.addImage(b);
    const { text, images } = tray.resolve('look at [Image #1] and [Image #2] please');
    expect(text).toBe('look at and please');
    expect(images).toEqual([a, b]);
  });

  test('expands paste chips back to full text', () => {
    const tray = new ChipTray();
    const big = Array.from({ length: 15 }, (_, i) => `row ${i}`).join('\n');
    const marker = tray.addPaste(big);
    const { text, images } = tray.resolve(`summary:\n${marker}\nend`);
    expect(text).toBe(`summary:\n${big}\nend`);
    expect(images).toEqual([]);
  });

  test('mixed chips resolve together', () => {
    const tray = new ChipTray();
    const a = img();
    tray.addImage(a);
    const big = Array.from({ length: 20 }, () => 'x').join('\n');
    const marker = tray.addPaste(big);
    const { text, images } = tray.resolve(`[Image #1] check ${marker}`);
    expect(images).toEqual([a]);
    expect(text).toBe(`check ${big}`);
  });

  test('unknown markers stay literal', () => {
    const tray = new ChipTray();
    const { text, images } = tray.resolve('see [Image #9] and [Pasted text #4 +2 lines]');
    expect(text).toBe('see [Image #9] and [Pasted text #4 +2 lines]');
    expect(images).toEqual([]);
  });

  test('duplicate markers resolve each occurrence', () => {
    const tray = new ChipTray();
    const a = img();
    tray.addImage(a);
    const { text, images } = tray.resolve('[Image #1] then [Image #1]');
    expect(images).toEqual([a, a]);
    expect(text).toBe('then');
  });

  test('reset clears chips and sequence numbers', () => {
    const tray = new ChipTray();
    tray.addImage(img());
    tray.reset();
    expect(tray.list()).toHaveLength(0);
    expect(tray.addImage(img())).toBe('[Image #1]');
  });
});
