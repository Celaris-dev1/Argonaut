import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { RawTerm, type TermSize } from '../src/tui/term/raw';

interface FakeInput extends PassThrough {
  isTTY: boolean;
  rawModes: boolean[];
  setRawMode(mode: boolean): void;
}

interface FakeOutput extends PassThrough {
  isTTY: boolean;
  columns: number;
  rows: number;
  written(): string;
}

function makeInput(isTTY = true): FakeInput {
  const stream = new PassThrough() as unknown as FakeInput;
  stream.isTTY = isTTY;
  stream.rawModes = [];
  stream.setRawMode = (mode: boolean) => {
    stream.rawModes.push(mode);
  };
  return stream;
}

function makeOutput(isTTY = true, cols = 100, rows = 40): FakeOutput {
  const stream = new PassThrough() as unknown as FakeOutput;
  stream.isTTY = isTTY;
  stream.columns = cols;
  stream.rows = rows;
  const chunks: string[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  stream.written = () => chunks.join('');
  return stream;
}

const ALT_ON = '\x1b[?1049h';
const ALT_OFF = '\x1b[?1049l';
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const MOUSE_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';

describe('RawTerm', () => {
  test('enter enables raw mode and emits alt-screen/paste/mouse sequences', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    await term.enter();

    expect(input.rawModes).toEqual([true]);
    const written = output.written();
    expect(written).toContain(ALT_ON);
    expect(written).toContain(PASTE_ON);
    expect(written).toContain(MOUSE_ON);

    await term.exit();
  });

  test('keys arrive even when an earlier prompt left the input paused', async () => {
    const input = makeInput(true);
    input.pause();
    const term = new RawTerm(input as never, makeOutput(true) as never);
    const seen: string[] = [];
    term.onData((b) => seen.push(new TextDecoder().decode(b)));
    input.write('x');
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(['x']);
  });

  test('enter is idempotent', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    await term.enter();
    await term.enter();

    expect(input.rawModes).toEqual([true]);
    expect(countOccurrences(output.written(), ALT_ON)).toBe(1);

    await term.exit();
  });

  test('exit restores the terminal and is idempotent', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    await term.enter();
    await term.exit();
    await term.exit();

    expect(input.rawModes).toEqual([true, false]);
    const written = output.written();
    expect(written).toContain(ALT_OFF);
    expect(written).toContain(PASTE_OFF);
    expect(written).toContain(MOUSE_OFF);
    expect(countOccurrences(written, ALT_OFF)).toBe(1);
  });

  test('exit before enter is a no-op', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    await term.exit();

    expect(input.rawModes).toEqual([]);
    expect(output.written()).toBe('');
  });

  test('piped (non-tty) streams emit no escape sequences but still toggle raw mode', async () => {
    const input = makeInput(false);
    const output = makeOutput(false);
    const term = new RawTerm(input as never, output as never);

    await term.enter();
    await term.exit();

    expect(output.written()).toBe('');
    expect(term.isTty()).toBe(false);
  });

  test('isTty requires both streams to be ttys', async () => {
    const both = new RawTerm(makeInput(true) as never, makeOutput(true) as never);
    expect(both.isTty()).toBe(true);

    const inputOnly = new RawTerm(makeInput(true) as never, makeOutput(false) as never);
    expect(inputOnly.isTty()).toBe(false);

    const outputOnly = new RawTerm(makeInput(false) as never, makeOutput(true) as never);
    expect(outputOnly.isTty()).toBe(false);
  });

  test('size reads from the output stream', () => {
    const term = new RawTerm(makeInput(true) as never, makeOutput(true, 132, 50) as never);
    expect(term.size()).toEqual({ cols: 132, rows: 50 });
  });

  test('size falls back to env vars then defaults', () => {
    const output = makeOutput(true);
    output.columns = 0;
    output.rows = 0;
    const term = new RawTerm(makeInput(true) as never, output as never);

    const prevCols = process.env.COLUMNS;
    const prevLines = process.env.LINES;
    try {
      process.env.COLUMNS = '90';
      process.env.LINES = '30';
      expect(term.size()).toEqual({ cols: 90, rows: 30 });

      delete process.env.COLUMNS;
      delete process.env.LINES;
      expect(term.size()).toEqual({ cols: 80, rows: 24 });
    } finally {
      if (prevCols === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = prevCols;
      if (prevLines === undefined) delete process.env.LINES;
      else process.env.LINES = prevLines;
    }
  });

  test('onData forwards bytes and unsubscribes', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    const received: Uint8Array[] = [];
    const off = term.onData((d) => received.push(d));

    input.write(Buffer.from('abc'));
    await tick();
    expect(received.map((b) => new TextDecoder().decode(b))).toEqual(['abc']);

    off();
    input.write(Buffer.from('def'));
    await tick();
    expect(received.length).toBe(1);

    await term.exit();
  });

  test('multiple onData listeners all fire', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    let a = 0;
    let b = 0;
    term.onData(() => a++);
    term.onData(() => b++);

    input.write(Buffer.from('x'));
    await tick();

    expect(a).toBe(1);
    expect(b).toBe(1);

    await term.exit();
  });

  test('onResize fires with the new size and unsubscribes', async () => {
    const input = makeInput(true);
    const output = makeOutput(true, 80, 24);
    const term = new RawTerm(input as never, output as never);

    const sizes: TermSize[] = [];
    const off = term.onResize((s) => sizes.push(s));

    output.columns = 120;
    output.rows = 40;
    output.emit('resize');
    expect(sizes).toEqual([{ cols: 120, rows: 40 }]);

    off();
    output.columns = 60;
    output.rows = 20;
    output.emit('resize');
    expect(sizes.length).toBe(1);

    await term.exit();
  });

  test('write passes strings straight through', () => {
    const output = makeOutput(true);
    const term = new RawTerm(makeInput(true) as never, output as never);

    term.write('hello');
    expect(output.written()).toBe('hello');
  });

  test('process exit restores the terminal', async () => {
    const input = makeInput(true);
    const output = makeOutput(true);
    const term = new RawTerm(input as never, output as never);

    await term.enter();
    // Simulate the process exiting without an explicit `exit()` call.
    process.emit('exit' as never, 0 as never);

    expect(input.rawModes).toEqual([true, false]);
    expect(output.written()).toContain(ALT_OFF);

    // A later explicit exit must not double-restore.
    await term.exit();
    expect(countOccurrences(output.written(), ALT_OFF)).toBe(1);
  });

  test('exit removes the process exit handler', async () => {
    const before = process.listenerCount('exit');
    const term = new RawTerm(makeInput(true) as never, makeOutput(true) as never);

    await term.enter();
    expect(process.listenerCount('exit')).toBe(before + 1);

    await term.exit();
    expect(process.listenerCount('exit')).toBe(before);
  });
});

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
