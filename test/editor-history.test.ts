import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputHistory, historyFilePath } from '../src/tui/input/history';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-history-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function make(opts: Partial<ConstructorParameters<typeof InputHistory>[0]> = {}): InputHistory {
  return new InputHistory({ file: join(dir, 'history.json'), ...opts });
}

describe('InputHistory recall', () => {
  test('prev walks backwards and next restores the draft', () => {
    const h = make();
    h.add('first');
    h.add('second');
    h.add('third');

    expect(h.prev('draft')).toBe('third');
    expect(h.prev('draft')).toBe('second');
    expect(h.prev('draft')).toBe('first');
    // At the oldest entry, further Up is a no-op.
    expect(h.prev('draft')).toBeNull();

    expect(h.next('')).toBe('second');
    expect(h.next('')).toBe('third');
    // Past the newest entry the original draft comes back.
    expect(h.next('')).toBe('draft');
    expect(h.navigating()).toBe(false);
  });

  test('prev returns null on empty history', () => {
    const h = make();
    expect(h.prev('anything')).toBeNull();
    expect(h.navigating()).toBe(false);
  });

  test('next without prior prev returns null', () => {
    const h = make();
    h.add('one');
    expect(h.next('')).toBeNull();
  });

  test('add ignores blanks and immediate duplicates', () => {
    const h = make();
    h.add('');
    h.add('   ');
    h.add('hello');
    h.add('hello');
    h.add('world');
    expect(h.all()).toEqual(['hello', 'world']);
  });

  test('add trims trailing whitespace but keeps leading indentation', () => {
    const h = make();
    h.add('  indented line\n\n');
    expect(h.all()).toEqual(['  indented line']);
  });

  test('add resets an in-progress navigation', () => {
    const h = make();
    h.add('a');
    h.add('b');
    expect(h.prev('')).toBe('b');
    expect(h.navigating()).toBe(true);
    h.add('c');
    expect(h.navigating()).toBe(false);
    expect(h.prev('')).toBe('c');
  });

  test('respects the entry limit, dropping oldest first', () => {
    const h = make({ limit: 3 });
    for (const s of ['a', 'b', 'c', 'd', 'e']) h.add(s);
    expect(h.all()).toEqual(['c', 'd', 'e']);
    expect(h.size()).toBe(3);
  });
});

describe('InputHistory search (Ctrl+R)', () => {
  test('returns newest-first matches, case-insensitive', () => {
    const h = make();
    h.add('fix the parser');
    h.add('add tests');
    h.add('Fix the renderer');
    h.add('unrelated');

    expect(h.search('fix')).toEqual(['Fix the renderer', 'fix the parser']);
  });

  test('empty query returns full history newest first', () => {
    const h = make();
    h.add('one');
    h.add('two');
    expect(h.search('')).toEqual(['two', 'one']);
  });

  test('collapses duplicate entries', () => {
    const h = make();
    h.add('dup');
    h.add('other');
    h.add('dup');
    expect(h.search('dup')).toEqual(['dup']);
  });

  test('returns empty array when nothing matches', () => {
    const h = make();
    h.add('alpha');
    expect(h.search('zzz')).toEqual([]);
  });
});

describe('InputHistory stash (Ctrl+S)', () => {
  test('stash and popStash behave as a LIFO stack', () => {
    const h = make();
    h.stash('draft one');
    h.stash('draft two');
    expect(h.popStash()).toBe('draft two');
    expect(h.popStash()).toBe('draft one');
    expect(h.popStash()).toBeNull();
  });

  test('stash ignores empty input', () => {
    const h = make();
    h.stash('');
    expect(h.stashes()).toEqual([]);
    expect(h.popStash()).toBeNull();
  });
});

describe('InputHistory persistence', () => {
  test('entries survive a reload from the same file', () => {
    const file = join(dir, 'history.json');
    const first = new InputHistory({ file });
    first.add('persisted prompt');
    first.stash('parked draft');

    const second = new InputHistory({ file });
    expect(second.all()).toEqual(['persisted prompt']);
    expect(second.popStash()).toBe('parked draft');
  });

  test('writes a versioned JSON document', async () => {
    const file = join(dir, 'history.json');
    const h = new InputHistory({ file });
    h.add('hello');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.entries).toEqual(['hello']);
    expect(Array.isArray(raw.stash)).toBe(true);
  });

  test('tolerates a corrupt history file', async () => {
    const file = join(dir, 'history.json');
    await writeFile(file, '{not json');
    const h = new InputHistory({ file });
    expect(h.all()).toEqual([]);
    h.add('recovered');
    expect(h.all()).toEqual(['recovered']);
  });

  test('tolerates a missing history file', () => {
    const h = new InputHistory({ file: join(dir, 'nested', 'deep', 'history.json') });
    expect(h.all()).toEqual([]);
    h.add('creates dirs');
    const again = new InputHistory({ file: join(dir, 'nested', 'deep', 'history.json') });
    expect(again.all()).toEqual(['creates dirs']);
  });

  test('persist:false never touches disk', () => {
    const h = new InputHistory({ persist: false });
    h.add('ephemeral');
    expect(h.path()).toBeNull();
    expect(h.all()).toEqual(['ephemeral']);
  });

  test('clear empties entries and stashes on disk', () => {
    const file = join(dir, 'history.json');
    const h = new InputHistory({ file });
    h.add('a');
    h.stash('b');
    h.clear();
    const reloaded = new InputHistory({ file });
    expect(reloaded.all()).toEqual([]);
    expect(reloaded.stashes()).toEqual([]);
  });
});

describe('historyFilePath', () => {
  test('derives a per-project path under the data dir', () => {
    const env = { HOME: '/home/tester' } as NodeJS.ProcessEnv;
    const a = historyFilePath('/work/project-a', env);
    const b = historyFilePath('/work/project-b', env);
    expect(a).toContain(join('argonaut', 'history', 'project-a-'));
    expect(a).not.toBe(b);
    expect(a.endsWith('.json')).toBe(true);
  });

  test('is stable for the same project directory', () => {
    const env = { HOME: '/home/tester' } as NodeJS.ProcessEnv;
    expect(historyFilePath('/work/project', env)).toBe(historyFilePath('/work/project', env));
  });

  test('honours ARGO_DATA_HOME', () => {
    const env = { HOME: '/home/tester', ARGO_DATA_HOME: '/custom/data' } as NodeJS.ProcessEnv;
    expect(historyFilePath('/work/project', env).startsWith(join('/custom/data/history/'))).toBe(true);
  });
});
