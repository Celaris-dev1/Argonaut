import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { truncate } from '../src/tools/truncate';

const LIMITS = { max_lines: 2000, max_bytes: 50 * 1024 };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-truncate-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function lines(n: number, prefix = 'line'): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n');
}

describe('truncate', () => {
  test('passes small text through untouched', () => {
    const text = 'hello\nworld';
    const out = truncate(text, LIMITS, dir);
    expect(out.text).toBe(text);
    expect(out.truncated).toBeUndefined();
    expect(out.spilledToFile).toBeUndefined();
  });

  test('passes empty text through untouched', () => {
    const out = truncate('', LIMITS, dir);
    expect(out.text).toBe('');
    expect(out.truncated).toBeUndefined();
  });

  test('keeps text exactly at the line limit', () => {
    const text = lines(10);
    const out = truncate(text, { max_lines: 10, max_bytes: 1_000_000 }, dir);
    expect(out.truncated).toBeUndefined();
    expect(out.text).toBe(text);
  });

  test('truncates by line count and reports the loss', () => {
    const text = lines(100);
    const out = truncate(text, { max_lines: 10, max_bytes: 1_000_000 }, dir);

    expect(out.truncated).toBe(true);
    expect(out.text.startsWith(lines(10))).toBe(true);
    expect(out.text).toContain('[truncated: showing 10 of 100 lines');
    expect(out.text).not.toContain('line 11');
  });

  test('truncates by byte count', () => {
    const text = 'x'.repeat(5000);
    const out = truncate(text, { max_lines: 1_000_000, max_bytes: 1000 }, dir);

    expect(out.truncated).toBe(true);
    const body = out.text.slice(0, out.text.indexOf('\n\n[truncated:'));
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(1000);
    expect(out.text).toContain('of 5000 bytes');
  });

  test('prefers a line boundary when cutting by bytes', () => {
    const text = lines(50);
    const out = truncate(text, { max_lines: 1_000_000, max_bytes: 40 }, dir);
    const body = out.text.slice(0, out.text.indexOf('\n\n[truncated:'));
    expect(body.endsWith('line 5')).toBe(true);
    expect(body).not.toContain('line 6');
  });

  test('never splits a multi-byte code point', () => {
    const text = 'é'.repeat(1000); // 2 bytes each
    const out = truncate(text, { max_lines: 1_000_000, max_bytes: 101 }, dir);
    const body = out.text.slice(0, out.text.indexOf('\n\n[truncated:'));
    expect(body).not.toContain('\uFFFD');
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(101);
  });

  test('writes the full original text to a spill file', () => {
    const text = lines(500);
    const out = truncate(text, { max_lines: 5, max_bytes: 1_000_000 }, dir);

    expect(out.spilledToFile).toBeDefined();
    const path = out.spilledToFile!;
    expect(path.startsWith(dir)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(out.text).toContain(`full output: ${path}`);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  test('creates the spill directory when missing', () => {
    const nested = join(dir, 'a', 'b', 'c');
    const out = truncate(lines(100), { max_lines: 1, max_bytes: 1_000_000 }, nested);
    expect(out.spilledToFile!.startsWith(nested)).toBe(true);
  });

  test('spill file names are unique across calls', () => {
    const a = truncate(lines(100), { max_lines: 1, max_bytes: 1_000_000 }, dir);
    const b = truncate(lines(100), { max_lines: 1, max_bytes: 1_000_000 }, dir);
    expect(a.spilledToFile).not.toBe(b.spilledToFile);
  });

  test('falls back to defaults for garbage limits', () => {
    const text = lines(2500);
    const out = truncate(text, { max_lines: 0, max_bytes: -5 }, dir);
    expect(out.truncated).toBe(true);
    expect(out.text).toContain('showing 2000 of 2500 lines');
  });

  test('falls back to defaults for non-numeric limits', () => {
    const text = lines(2500);
    const out = truncate(text, { max_lines: NaN, max_bytes: Infinity }, dir);
    expect(out.text).toContain('showing 2000 of 2500 lines');
  });

  test('still returns truncated text when the spill write fails', async () => {
    // A file path used as a directory makes mkdirSync fail.
    const blocker = join(dir, 'blocker');
    await Bun.write(blocker, 'x');
    const out = truncate(lines(100), { max_lines: 2, max_bytes: 1_000_000 }, join(blocker, 'sub'));

    expect(out.truncated).toBe(true);
    expect(out.spilledToFile).toBeUndefined();
    expect(out.text).toContain('could not be saved');
    expect(out.text).toContain('showing 2 of 100 lines');
  });

  test('byte limit wins when both limits overflow', () => {
    const text = lines(1000);
    const out = truncate(text, { max_lines: 500, max_bytes: 200 }, dir);
    const body = out.text.slice(0, out.text.indexOf('\n\n[truncated:'));
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(200);
    expect(out.text).toContain('of 1000 lines');
  });
});
