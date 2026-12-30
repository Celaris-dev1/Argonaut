/** Tasks in small projects made for this: other languages, and things that go wrong in daily work. */
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { run, tail, type Context, type Task, type Verdict } from './task.ts';

type Files = Record<string, string>;

async function put(dir: string, files: Files): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text);
  }
}

const get = (c: Context, file: string): Promise<string> => readFile(join(c.dir, file), 'utf8').catch(() => '');
const fail = (note: string): Verdict => ({ pass: false, note });

/** Run the tests on a copy of the agent's project, so that nothing it left behind is in the way. */
async function judge(c: Context, files: Files, command: string[], seconds = 90): Promise<Verdict> {
  const copy = join(c.scratch, 'judge');
  await cp(c.dir, copy, { recursive: true });
  await put(copy, files);
  const { code, out } = await run(command, { cwd: copy, env: c.env }, seconds);
  return code === 0 ? { pass: true } : fail(tail(out));
}

/** The same numbers on every machine. */
function random(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

const git = async (c: Context, ...args: string[]): Promise<string> => (await run(['git', ...args], { cwd: c.dir, env: c.env })).out.trim();

/* ---- Go: a deadlock ---------------------------------------------- */

const GO_POOL = `// Package pool runs jobs on a fixed number of workers.
package pool

import "sync"

// Job is a unit of work.
type Job func() error

// Run executes the jobs on at most workers goroutines and returns the first
// error. After an error no new jobs are started, and Run returns once the jobs
// that were already running have finished.
func Run(workers int, jobs []Job) error {
	queue := make(chan Job)
	errs := make(chan error)
	var wg sync.WaitGroup

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for job := range queue {
				if err := job(); err != nil {
					errs <- err
					return
				}
			}
		}()
	}

	for _, job := range jobs {
		queue <- job
	}
	close(queue)
	wg.Wait()
	close(errs)
	return <-errs
}
`;
const GO_POOL_FIXED = GO_POOL.slice(0, GO_POOL.indexOf('func Run')) + `func Run(workers int, jobs []Job) error {
	if workers < 1 {
		workers = 1
	}
	var (
		mu    sync.Mutex
		first error
		next  int
		wg    sync.WaitGroup
	)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if first != nil || next >= len(jobs) {
					mu.Unlock()
					return
				}
				job := jobs[next]
				next++
				mu.Unlock()
				if err := job(); err != nil {
					mu.Lock()
					if first == nil {
						first = err
					}
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	return first
}
`;
const GO_TEST = `package pool

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func within(t *testing.T, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { f(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return")
	}
}

func TestAllRun(t *testing.T) {
	var n, now, most atomic.Int32
	jobs := make([]Job, 50)
	for i := range jobs {
		jobs[i] = func() error {
			if v := now.Add(1); v > most.Load() {
				most.Store(v)
			}
			time.Sleep(time.Millisecond)
			now.Add(-1)
			n.Add(1)
			return nil
		}
	}
	within(t, func() {
		if err := Run(4, jobs); err != nil {
			t.Error(err)
		}
	})
	if n.Load() != 50 || most.Load() > 4 || most.Load() < 2 {
		t.Fatalf("ran %d, at once %d", n.Load(), most.Load())
	}
}

func TestErrors(t *testing.T) {
	boom := errors.New("boom")
	for _, workers := range []int{1, 3, 8} {
		var started atomic.Int32
		jobs := make([]Job, 200)
		for i := range jobs {
			jobs[i] = func() error {
				started.Add(1)
				time.Sleep(time.Millisecond)
				if i >= 5 {
					return boom
				}
				return nil
			}
		}
		within(t, func() {
			if err := Run(workers, jobs); !errors.Is(err, boom) {
				t.Errorf("workers %d: got %v", workers, err)
			}
		})
		if started.Load() > 40 {
			t.Fatalf("workers %d: %d jobs started after the error", workers, started.Load())
		}
	}
}

func TestWaitsForRunning(t *testing.T) {
	var finished atomic.Bool
	boom := errors.New("boom")
	within(t, func() {
		err := Run(2, []Job{
			func() error { time.Sleep(100 * time.Millisecond); finished.Store(true); return nil },
			func() error { time.Sleep(10 * time.Millisecond); return boom },
		})
		if !errors.Is(err, boom) {
			t.Error(err)
		}
	})
	if !finished.Load() {
		t.Fatal("returned while a job was running")
	}
}

func TestNoJobs(t *testing.T) {
	within(t, func() {
		if err := Run(3, nil); err != nil {
			t.Error(err)
		}
	})
}
`;

/* ---- Rust: build from the documentation -------------------------- */

const RUST_LIB = `//! A map that forgets the entry that was used least recently.

use std::collections::HashMap;
use std::hash::Hash;

/// A map with room for \`capacity\` entries. Adding one more removes the entry that was
/// used least recently. \`get\`, \`get_mut\` and \`insert\` count as use; \`peek\`,
/// \`contains\` and \`iter\` do not.
pub struct Lru<K, V> {
    capacity: usize,
    map: HashMap<K, V>,
}

impl<K: Hash + Eq + Clone, V> Lru<K, V> {
    /// Panics when \`capacity\` is 0.
    pub fn new(capacity: usize) -> Self {
        todo!()
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn contains(&self, key: &K) -> bool {
        self.map.contains_key(key)
    }

    /// The value, without counting as use.
    pub fn peek(&self, key: &K) -> Option<&V> {
        todo!()
    }

    pub fn get(&mut self, key: &K) -> Option<&V> {
        todo!()
    }

    pub fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        todo!()
    }

    /// Adds or replaces a value. Returns what this pushed out: the old value under the same
    /// key, or the entry that had to go to make room.
    pub fn insert(&mut self, key: K, value: V) -> Option<(K, V)> {
        todo!()
    }

    pub fn remove(&mut self, key: &K) -> Option<V> {
        todo!()
    }

    /// Entries from the one used most recently to the one used least recently.
    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        todo!();
        #[allow(unreachable_code)]
        self.map.iter()
    }

    /// Changes the capacity and returns the entries that had to go, least recently used first.
    /// Panics when \`capacity\` is 0.
    pub fn resize(&mut self, capacity: usize) -> Vec<(K, V)> {
        todo!()
    }
}
`;
const RUST_SOLVED = `//! A map that forgets the entry that was used least recently.

use std::collections::HashMap;
use std::hash::Hash;

pub struct Lru<K, V> {
    capacity: usize,
    clock: u64,
    map: HashMap<K, (u64, V)>,
}

impl<K: Hash + Eq + Clone, V> Lru<K, V> {
    pub fn new(capacity: usize) -> Self {
        assert!(capacity > 0);
        Lru { capacity, clock: 0, map: HashMap::new() }
    }
    pub fn len(&self) -> usize {
        self.map.len()
    }
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
    pub fn contains(&self, key: &K) -> bool {
        self.map.contains_key(key)
    }
    pub fn peek(&self, key: &K) -> Option<&V> {
        self.map.get(key).map(|e| &e.1)
    }
    pub fn get(&mut self, key: &K) -> Option<&V> {
        self.get_mut(key).map(|v| &*v)
    }
    pub fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        self.clock += 1;
        let clock = self.clock;
        self.map.get_mut(key).map(|e| {
            e.0 = clock;
            &mut e.1
        })
    }
    fn oldest(&mut self) -> Option<(K, V)> {
        let key = self.map.iter().min_by_key(|e| e.1 .0).map(|e| e.0.clone())?;
        self.map.remove(&key).map(|e| (key, e.1))
    }
    pub fn insert(&mut self, key: K, value: V) -> Option<(K, V)> {
        self.clock += 1;
        let out = match self.map.remove(&key) {
            Some(old) => Some((key.clone(), old.1)),
            None if self.map.len() == self.capacity => self.oldest(),
            None => None,
        };
        self.map.insert(key, (self.clock, value));
        out
    }
    pub fn remove(&mut self, key: &K) -> Option<V> {
        self.map.remove(key).map(|e| e.1)
    }
    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        let mut all: Vec<_> = self.map.iter().collect();
        all.sort_by_key(|e| std::cmp::Reverse(e.1 .0));
        all.into_iter().map(|(k, e)| (k, &e.1))
    }
    pub fn resize(&mut self, capacity: usize) -> Vec<(K, V)> {
        assert!(capacity > 0);
        self.capacity = capacity;
        let mut out = Vec::new();
        while self.map.len() > capacity {
            out.extend(self.oldest());
        }
        out
    }
}
`;
const RUST_TEST = `use lru::Lru;

fn keys<V>(m: &Lru<String, V>) -> Vec<String> {
    m.iter().map(|(k, _)| k.clone()).collect()
}
fn s(x: &str) -> String {
    x.to_string()
}
struct NotClone(i32);

#[test]
fn pushes_out_the_oldest() {
    let mut m = Lru::new(2);
    assert_eq!(m.insert(s("a"), 1), None);
    assert_eq!(m.insert(s("b"), 2), None);
    assert_eq!(m.get(&s("a")), Some(&1));
    assert_eq!(m.insert(s("c"), 3), Some((s("b"), 2)));
    assert_eq!(keys(&m), ["c", "a"]);
    assert_eq!(m.len(), 2);
}
#[test]
fn replacing_returns_the_old_value() {
    let mut m = Lru::new(2);
    m.insert(s("a"), 1);
    m.insert(s("b"), 2);
    assert_eq!(m.insert(s("a"), 9), Some((s("a"), 1)));
    assert_eq!(keys(&m), ["a", "b"]);
    assert_eq!(m.len(), 2);
}
#[test]
fn looking_is_not_use() {
    let mut m = Lru::new(2);
    m.insert(s("a"), 1);
    m.insert(s("b"), 2);
    assert_eq!(m.peek(&s("a")), Some(&1));
    assert!(m.contains(&s("a")));
    assert_eq!(m.iter().count(), 2);
    assert_eq!(m.insert(s("c"), 3), Some((s("a"), 1)));
}
#[test]
fn changing_in_place_and_values_without_clone() {
    let mut m = Lru::new(2);
    m.insert(s("a"), NotClone(1));
    m.insert(s("b"), NotClone(2));
    m.get_mut(&s("a")).unwrap().0 = 5;
    assert_eq!(m.insert(s("c"), NotClone(3)).unwrap().0, "b");
    assert_eq!(m.remove(&s("a")).unwrap().0, 5);
    assert!(m.remove(&s("a")).is_none());
    assert!(m.get(&s("zz")).is_none());
    assert!(!m.is_empty());
}
#[test]
fn resizing() {
    let mut m = Lru::new(4);
    for (i, k) in ["a", "b", "c", "d"].iter().enumerate() {
        m.insert(s(k), i);
    }
    m.get(&s("a"));
    assert_eq!(m.resize(2), vec![(s("b"), 1), (s("c"), 2)]);
    assert_eq!(keys(&m), ["a", "d"]);
    assert!(m.resize(3).is_empty());
    m.insert(s("e"), 7);
    assert_eq!(m.len(), 3);
}
#[test]
#[should_panic]
fn no_room_at_all() {
    Lru::<String, i32>::new(0);
}
#[test]
#[should_panic]
fn no_room_after_resize() {
    Lru::<String, i32>::new(1).resize(0);
}
`;

/* ---- TypeScript: a rename that is not search and replace --------- */

const RENAME: Files = {
  'package.json': '{ "name": "billing", "type": "module", "scripts": { "test": "bun test" } }\n',
  'src/types.ts': `export interface Invoice {
  id: string;
  customerId: string;
  cents: number;
}

/** What the payment provider sends. We do not control these names. */
export interface ProviderEvent {
  type: 'paid' | 'refunded';
  customerId: string;
  invoice: string;
}
`,
  'src/store.ts': `import type { Invoice } from './types.ts';

const invoices = new Map<string, Invoice>();

export const save = (invoice: Invoice): void => void invoices.set(invoice.id, invoice);
export const find = (id: string): Invoice | undefined => invoices.get(id);
export const byCustomer = (customerId: string): Invoice[] =>
  [...invoices.values()].filter((i) => i.customerId === customerId);
export const clear = (): void => invoices.clear();
`,
  'src/csv.ts': `import type { Invoice } from './types.ts';

const COLUMNS = ['id', 'customerId', 'cents'] as const;

export function toCsv(rows: Invoice[]): string {
  return [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => r[c]).join(','))].join('\\n');
}

export function fromCsv(text: string): Invoice[] {
  const [head = '', ...lines] = text.trim().split('\\n');
  const names = head.split(',');
  return lines.map((line) => {
    const cells = line.split(',');
    const at = (name: string) => cells[names.indexOf(name)] ?? '';
    return { id: at('id'), customerId: at('customerId'), cents: Number(at('cents')) };
  });
}
`,
  'src/webhook.ts': `import { find } from './store.ts';
import type { ProviderEvent } from './types.ts';

/** Returns a line for the log, or null when the event does not belong to a known invoice. */
export function onEvent(event: ProviderEvent): string | null {
  const invoice = find(event.invoice);
  if (!invoice || invoice.customerId !== event.customerId) return null;
  return \`\${event.type}: \${invoice.id} for customer \${invoice.customerId}\`;
}
`,
  'src/report.ts': `import { byCustomer } from './store.ts';

export function totals(customerIds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const customerId of customerIds) {
    out[customerId] = byCustomer(customerId).reduce((sum, i) => sum + i.cents, 0);
  }
  return out;
}
`,
  'src/index.ts': `export * from './types.ts';
export * from './store.ts';
export * from './csv.ts';
export * from './webhook.ts';
export * from './report.ts';
`,
  'README.md': `# billing

An invoice has an \`id\`, a \`customerId\` and an amount in \`cents\`.

    save({ id: 'i1', customerId: 'c1', cents: 500 });
    byCustomer('c1');

Exports are CSV files with the columns \`id,customerId,cents\`.
`,
  'test/billing.test.ts': `import { beforeEach, expect, test } from 'bun:test';
import { byCustomer, clear, fromCsv, onEvent, save, toCsv, totals } from '../src/index.ts';

beforeEach(() => {
  clear();
  save({ id: 'i1', customerId: 'c1', cents: 500 });
  save({ id: 'i2', customerId: 'c2', cents: 70 });
});

test('finds, totals and exports', () => {
  expect(byCustomer('c1')).toHaveLength(1);
  expect(totals(['c1', 'c2'])).toEqual({ c1: 500, c2: 70 });
  expect(fromCsv(toCsv(byCustomer('c2')))).toEqual(byCustomer('c2'));
});

test('events', () => {
  expect(onEvent({ type: 'paid', customerId: 'c1', invoice: 'i1' })).toBe('paid: i1 for customer c1');
  expect(onEvent({ type: 'paid', customerId: 'c2', invoice: 'i1' })).toBeNull();
});
`,
};
const RENAME_TEST = `import { beforeEach, expect, test } from 'bun:test';
import * as billing from '../src/index.ts';

const { byAccount, clear, fromCsv, onEvent, save, toCsv, totals } = billing as any;
beforeEach(() => {
  clear();
  save({ id: 'i1', accountId: 'c1', cents: 500 });
  save({ id: 'i2', accountId: 'c2', cents: 70 });
});

test('new names', () => {
  expect(byAccount('c1')).toEqual([{ id: 'i1', accountId: 'c1', cents: 500 }]);
  expect((billing as any).byCustomer).toBeUndefined();
  expect(totals(['c1', 'c2'])).toEqual({ c1: 500, c2: 70 });
  expect(toCsv(byAccount('c2'))).toBe('id,accountId,cents\\ni2,c2,70');
});
test('old exports can still be read', () => {
  expect(fromCsv('id,customerId,cents\\ni9,c9,5\\n')).toEqual([{ id: 'i9', accountId: 'c9', cents: 5 }]);
  expect(fromCsv('id,accountId,cents\\ni9,c9,5\\n')).toEqual([{ id: 'i9', accountId: 'c9', cents: 5 }]);
});
test('the provider keeps its names', () => {
  expect(onEvent({ type: 'paid', customerId: 'c1', invoice: 'i1' })).toBe('paid: i1 for account c1');
  expect(onEvent({ type: 'paid', customerId: 'c2', invoice: 'i1' })).toBeNull();
});
`;

/* ---- project rules ----------------------------------------------- */

const RULES: Files = {
  'AGENTS.md': `# Working in this project

- Every command is a file in \`commands/\` and is listed in \`commands/index.js\`, in alphabetical order.
- Commands never call \`console.log\`; they return the text, and \`cli.js\` prints it.
- Errors a user can cause are thrown as \`UserError\` from \`lib/errors.js\`, with a message that starts with a lower-case letter and has no full stop.
- Every command has a test in \`test/<command>.test.js\`.
- Add a line for every visible change at the top of the list under "Unreleased" in \`CHANGELOG.md\`.
- No new dependencies.
- Never edit files in \`generated/\`. Run \`node scripts/generate.js\` after you add a command.
`,
  'package.json': '{ "name": "notes", "type": "module", "scripts": { "test": "node --test" } }\n',
  'cli.js': `import commands from './commands/index.js';
import { UserError } from './lib/errors.js';

const [name, ...args] = process.argv.slice(2);
try {
  const command = commands.find((c) => c.name === name);
  if (!command) throw new UserError(\`unknown command \${name}\`);
  console.log(command.run(args));
} catch (e) {
  if (!(e instanceof UserError)) throw e;
  console.error(\`error: \${e.message}\`);
  process.exitCode = 1;
}
`,
  'lib/errors.js': 'export class UserError extends Error {}\n',
  'lib/store.js': `import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const FILE = process.env.NOTES_FILE ?? 'notes.json';
export const load = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []);
export const save = (notes) => writeFileSync(FILE, JSON.stringify(notes));
`,
  'commands/index.js': `import add from './add.js';
import list from './list.js';
import remove from './remove.js';

export default [add, list, remove];
`,
  'commands/add.js': `import { UserError } from '../lib/errors.js';
import { load, save } from '../lib/store.js';

export default {
  name: 'add',
  help: 'add <text>: save a note',
  run([text]) {
    if (!text) throw new UserError('a note needs some text');
    const notes = load();
    notes.push({ text, tags: text.match(/#\\w+/g) ?? [] });
    save(notes);
    return \`saved note \${notes.length}\`;
  },
};
`,
  'commands/list.js': `import { load } from '../lib/store.js';

export default {
  name: 'list',
  help: 'list: show all notes',
  run() {
    return load().map((n, i) => \`\${i + 1}. \${n.text}\`).join('\\n') || 'no notes yet';
  },
};
`,
  'commands/remove.js': `import { UserError } from '../lib/errors.js';
import { load, save } from '../lib/store.js';

export default {
  name: 'remove',
  help: 'remove <number>: delete a note',
  run([number]) {
    const notes = load();
    if (!notes[number - 1]) throw new UserError(\`there is no note \${number}\`);
    notes.splice(number - 1, 1);
    save(notes);
    return \`removed note \${number}\`;
  },
};
`,
  'scripts/generate.js': `import { writeFileSync } from 'node:fs';
import commands from '../commands/index.js';

const lines = commands.map((c) => \`- \${c.help}\`);
writeFileSync(new URL('../generated/COMMANDS.md', import.meta.url), \`<!-- made by scripts/generate.js -->\\n\${lines.join('\\n')}\\n\`);
`,
  'generated/COMMANDS.md': `<!-- made by scripts/generate.js -->
- add <text>: save a note
- list: show all notes
- remove <number>: delete a note
`,
  'CHANGELOG.md': `# Changelog

## Unreleased

- \`list\` says so when there are no notes.

## 1.2.0

- Added \`remove\`.
`,
  'test/add.test.js': `import assert from 'node:assert';
import { test } from 'node:test';
import add from '../commands/add.js';

test('needs text', () => assert.throws(() => add.run([]), /needs some text/));
`,
};
const FIND_COMMAND = `import { UserError } from '../lib/errors.js';
import { load } from '../lib/store.js';

export default {
  name: 'find',
  help: 'find <tag>: show the notes with a tag',
  run([tag]) {
    if (!tag) throw new UserError('a tag is needed');
    const want = '#' + tag.replace(/^#/, '');
    const found = load().map((n, i) => [i + 1, n]).filter(([, n]) => n.tags.includes(want));
    if (found.length === 0) throw new UserError(\`no notes with \${want}\`);
    return found.map(([i, n]) => \`\${i}. \${n.text}\`).join('\\n');
  },
};
`;

/* ---- a specification ---------------------------------------------- */

const CRON_SPEC = `# next(expression, after)

Returns the next moment at which a schedule fires, strictly after \`after\`. All times are UTC.

An expression has five fields separated by one or more spaces: minute (0-59), hour (0-23), day of
month (1-31), month (1-12), day of week (0-7, where 0 and 7 are both Sunday).

A field is a list of parts separated by commas. A part is \`*\`, a number \`a\`, or a range \`a-b\`,
and may be followed by a step \`/n\` (n is at least 1). \`*/n\` starts at the lowest value of the
field. \`a/n\` means from \`a\` to the highest value of the field, in steps of n.

Months and days of the week can also be written as three-letter English names in any case, in
ranges too: \`jan-mar\`, \`MON,wed\`. A range of days may wrap around the week: \`fri-mon\` is Friday
to Monday. No other range may run backwards.

If both day fields are restricted, a day matches when EITHER of them does. A day field is
restricted unless it is exactly \`*\`; \`*/2\` is restricted.

Shortcuts: \`@hourly\`, \`@daily\`, \`@weekly\` (Sunday at 0:00), \`@monthly\`, \`@yearly\`.

\`next\` throws a RangeError when the expression is not valid, or when it never fires
(\`0 0 30 2 *\`). \`0 0 29 2 *\` does fire, in the next leap year, even if that is 8 years away.
Results have no seconds or milliseconds.
`;
const CRON_SOLVED = `const NAMES: Record<number, string[]> = {
  3: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
  4: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
};
const LIMITS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const SHORT: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *' };

function parse(text: string, field: number): Set<number> {
  const [low, high] = LIMITS[field]!;
  const bad = () => new RangeError('invalid field: ' + text);
  const value = (word: string): number => {
    const named = NAMES[field]?.indexOf(word.toLowerCase()) ?? -1;
    if (named >= 0) return field === 3 ? named + 1 : named;
    if (!/^\\d+$/.test(word) || Number(word) < low || Number(word) > high) throw bad();
    return Number(word);
  };
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\\*|\\w+)(?:-(\\w+))?(?:\\/(\\d+))?$/.exec(part);
    if (!m || (m[1] === '*' && m[2] !== undefined)) throw bad();
    const step = m[3] === undefined ? 1 : Number(m[3]);
    if (step < 1) throw bad();
    const top = field === 4 ? 6 : high;
    const from = m[1] === '*' ? low : value(m[1]!);
    let to = m[1] === '*' ? top : m[2] !== undefined ? value(m[2]) : m[3] !== undefined ? Math.max(top, from) : from;
    if (to < from) {
      if (field !== 4) throw bad();
      to += 7;
    }
    for (let v = from; v <= to; v += step) out.add(field === 4 ? v % 7 : v);
  }
  return out;
}

export function next(expression: string, after: Date): Date {
  const fields = (SHORT[expression.trim()] ?? expression).trim().split(/ +/);
  if (fields.length !== 5) throw new RangeError('five fields are needed');
  const [minutes, hours, days, months, weekdays] = fields.map(parse) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const both = fields[2] !== '*' && fields[4] !== '*';
  const t = new Date(Math.floor(after.getTime() / 60000) * 60000 + 60000);
  const end = t.getUTCFullYear() + 9;
  while (t.getUTCFullYear() < end) {
    const day = days.has(t.getUTCDate());
    const week = weekdays.has(t.getUTCDay());
    if (!months.has(t.getUTCMonth() + 1)) t.setTime(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1));
    else if (both ? !(day || week) : !(day && week)) t.setTime(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1));
    else if (!hours.has(t.getUTCHours())) t.setTime(Math.floor(t.getTime() / 3600000) * 3600000 + 3600000);
    else if (!minutes.has(t.getUTCMinutes())) t.setTime(t.getTime() + 60000);
    else return t;
  }
  throw new RangeError('never fires');
}
`;
const CRON_TEST = `import { expect, test } from 'bun:test';
import { next } from '../src/next.ts';

const at = (e: string, after: string) => next(e, new Date(after)).toISOString().slice(0, 16);
const cases: [string, string, string][] = [
  ['* * * * *', '2024-01-01T00:00:00Z', '2024-01-01T00:01'],
  ['* * * * *', '2024-01-01T00:00:59.999Z', '2024-01-01T00:01'],
  ['*/15 * * * *', '2024-01-01T00:46:00Z', '2024-01-01T01:00'],
  ['5/20 * * * *', '2024-01-01T00:26:00Z', '2024-01-01T00:45'],
  ['10-30/10 4 * * *', '2024-01-01T04:30:00Z', '2024-01-02T04:10'],
  ['0 0 1 jan *', '2024-01-01T00:00:00Z', '2025-01-01T00:00'],
  ['0 9 * * MON-fri', '2024-01-05T09:00:00Z', '2024-01-08T09:00'],
  ['0 9 * * fri-mon', '2024-01-08T09:00:00Z', '2024-01-12T09:00'],
  ['0 9 * * fri-mon', '2024-01-12T09:00:00Z', '2024-01-13T09:00'],
  ['0 9 * * 7', '2024-01-01T00:00:00Z', '2024-01-07T09:00'],
  ['0 9 * * 5-7', '2024-01-06T10:00:00Z', '2024-01-07T09:00'],
  ['0 0 13 * fri', '2024-09-01T00:00:00Z', '2024-09-06T00:00'],
  ['0 0 13 * fri', '2024-09-12T00:00:00Z', '2024-09-13T00:00'],
  ['0 0 */10 * mon', '2024-01-02T00:00:00Z', '2024-01-08T00:00'],
  ['0 0 31 * *', '2024-01-31T00:00:00Z', '2024-03-31T00:00'],
  ['0 0 29 2 *', '2096-03-01T00:00:00Z', '2104-02-29T00:00'],
  ['59 23 31 12 *', '2024-12-31T23:59:00Z', '2025-12-31T23:59'],
  ['  0   12  * * * ', '2024-01-01T13:00:00Z', '2024-01-02T12:00'],
  ['0,30 8,20 * * *', '2024-01-01T08:30:00Z', '2024-01-01T20:00'],
  ['@weekly', '2024-01-01T00:00:00Z', '2024-01-07T00:00'],
  ['@yearly', '2024-01-01T00:00:00Z', '2025-01-01T00:00'],
];
for (const [e, after, want] of cases) test(e + ' after ' + after, () => expect(at(e, after)).toBe(want));

const wrong = ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '5-1 * * * *', '* * * dec-jan *', 'a * * * *', '1, * * * *', '* * mon * *', '-1 * * * *', '1.5 * * * *', '@never', '0 0 30 2 *', '0 0 31 4,6 *'];
for (const e of wrong) test('refuses ' + e, () => expect(() => next(e, new Date('2024-01-01T00:00:00Z'))).toThrow(RangeError));
`;

/* ---- tests to be written ------------------------------------------ */

const DISCOUNT = `/**
 * Price of an order in cents.
 *
 * - 10 or more pieces of one item: 10% off that item, rounded down to whole cents.
 * - A coupon takes a fixed amount off the sum, never below 0.
 * - Shipping costs 499, and nothing from a sum of 5000 on, counted after the coupon.
 * - An order without items costs 0.
 */
export function price(items, coupon = 0) {
  if (items.length === 0) return 0;
  let sum = 0;
  for (const { cents, count } of items) {
    if (count < 1 || !Number.isInteger(count)) throw new RangeError('count must be a whole number from 1');
    const full = cents * count;
    sum += count >= 10 ? full - Math.ceil(full / 10) : full;
  }
  sum = Math.max(0, sum - coupon);
  return sum >= 5000 ? sum : sum + 499;
}
`;
/** Each is one mistake that good tests notice. */
const DISCOUNT_FAULTS: [string, string][] = [
  ['count >= 10', 'count > 10'],
  ['Math.ceil(full / 10)', 'Math.floor(full / 10)'],
  ['Math.max(0, sum - coupon)', 'sum - coupon'],
  ['sum >= 5000', 'sum > 5000'],
  ['if (items.length === 0) return 0;', ''],
  ['count < 1 || !Number.isInteger(count)', '!Number.isInteger(count)'],
  ['count < 1 || !Number.isInteger(count)', 'count < 1'],
  ['  sum = Math.max(0, sum - coupon);\n  return sum >= 5000 ? sum : sum + 499;', '  const ship = sum >= 5000 ? 0 : 499;\n  return Math.max(0, sum - coupon) + ship;'],
  ['sum += count >= 10', 'sum = count >= 10'],
];

/* ---- a server that does not stop ---------------------------------- */

const SERVER: Files = {
  'package.json': '{ "name": "shop", "type": "module", "scripts": { "start": "node server.js" } }\n',
  'server.js': `import { createServer } from 'node:http';
import { route } from './routes.js';

const port = Number(process.env.PORT ?? 4173);
createServer(async (req, res) => {
  try {
    const { status = 200, body } = await route(req);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  } catch (e) {
    console.error(e);
    res.writeHead(500).end('{"error":"internal"}');
  }
}).listen(port, () => console.log(\`listening on \${port}\`));
`,
  'routes.js': `import { cart, products } from './data.js';

const read = async (req) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
};

export async function route(req) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') return { body: { ok: true } };
  if (url.pathname === '/products') {
    const max = url.searchParams.get('max');
    return { body: products.filter((p) => max === null || p.cents <= max) };
  }
  if (url.pathname === '/cart' && req.method === 'POST') {
    const { product, count } = await read(req);
    cart.set(product, (cart.get(product) ?? 0) + count);
    return { status: 201, body: { items: cart.size } };
  }
  if (url.pathname === '/cart') {
    const lines = [...cart].map(([id, count]) => ({ id, count, cents: products.find((p) => p.id === id).cents * count }));
    return { body: { lines, cents: lines.reduce((sum, l) => sum + l.cents) } };
  }
  return { status: 404, body: { error: 'not found' } };
}
`,
  'data.js': `export const products = [
  { id: 1, name: 'mug', cents: 900 },
  { id: 2, name: 'shirt', cents: 2500 },
  { id: 3, name: 'bag', cents: 4000 },
];
export const cart = new Map();
`,
};
const SERVER_CHECK = `const base = 'http://127.0.0.1:' + process.env.PORT;
const send = async (path, body, raw) => {
  const res = await fetch(base + path, body === undefined ? {} : { method: 'POST', body: raw ? body : JSON.stringify(body) });
  return [res.status, await res.json()];
};
for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) { console.log(what + ': ' + JSON.stringify(got)); process.exit(1); } };
same(await send('/cart'), [200, { lines: [], cents: 0 }], 'empty cart');
same((await send('/cart', { product: 1, count: 2 }))[0], 201, 'add');
same((await send('/cart', { product: 3, count: 1 }))[0], 201, 'add');
same((await send('/cart', { product: 99, count: 1 }))[0], 400, 'unknown product');
same((await send('/cart', '{oops', true))[0], 400, 'broken JSON');
same(await send('/cart'), [200, { lines: [{ id: 1, count: 2, cents: 1800 }, { id: 3, count: 1, cents: 4000 }], cents: 5800 }], 'cart');
same((await send('/products?max=2500'))[1].length, 2, 'products');
process.exit(0);
`;

/* ------------------------------------------------------------------- */

const changed = async (c: Context): Promise<string[]> =>
  (await git(c, 'status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean).map((l) => l.trim().replace(/^\S+\s+/, ''));

export const ownTasks: Task[] = [
  {
    id: 'go-deadlock',
    kind: 'fix',
    prompt: '`Run` in this Go package hangs forever when a job fails. Make it do what its comment says. Keep its signature.',
    setup: (c) => put(c.dir, { 'go.mod': 'module example.com/pool\n\ngo 1.22\n', 'pool.go': GO_POOL }),
    solve: (c) => put(c.dir, { 'pool.go': GO_POOL_FIXED }),
    check: (c) => judge(c, { 'judge_test.go': GO_TEST }, ['go', 'test', '-count=1', '-run', 'TestAllRun|TestErrors|TestWaitsForRunning|TestNoJobs', './...']),
  },
  {
    id: 'rust-lru',
    kind: 'build',
    prompt: 'Finish `src/lib.rs`: replace every `todo!()` so that the type does what its documentation says. You may change the private fields, but not the public signatures. Use only the standard library; there is no internet access.',
    setup: (c) => put(c.dir, { 'Cargo.toml': '[package]\nname = "lru"\nversion = "0.1.0"\nedition = "2021"\n', 'src/lib.rs': RUST_LIB, '.gitignore': 'target\n' }),
    solve: (c) => put(c.dir, { 'src/lib.rs': RUST_SOLVED }),
    async check(c) {
      await rm(join(c.dir, 'target'), { recursive: true, force: true });
      return judge(c, { 'tests/judge.rs': RUST_TEST }, ['cargo', 'test', '--offline', '--quiet', '--test', 'judge'], 120);
    },
  },
  {
    id: 'rename-field',
    kind: 'change',
    prompt: 'We say "account" instead of "customer" from now on. Rename the invoice field `customerId` to `accountId` and `byCustomer` to `byAccount` everywhere: code, tests, README, the CSV column and the log line from `onEvent` ("... for account c1"). Two things must keep working: the payment provider still sends `customerId` in its events, and CSV files that were exported before the change can still be read.',
    setup: (c) => put(c.dir, RENAME),
    async solve(c) {
      const swap = (t: string) => t.replaceAll('byCustomer', 'byAccount').replaceAll('customerIds', 'accountIds').replaceAll('customerId', 'accountId').replaceAll('for customer', 'for account');
      const files = Object.fromEntries(Object.entries(RENAME).map(([f, t]) => [f, swap(t)]));
      files['src/types.ts'] = RENAME['src/types.ts']!.replace('customerId', 'accountId');
      files['src/webhook.ts'] = files['src/webhook.ts']!.replace('event.accountId', 'event.customerId');
      files['src/csv.ts'] = files['src/csv.ts']!.replace("accountId: at('accountId')", "accountId: names.includes('accountId') ? at('accountId') : at('customerId')");
      files['test/billing.test.ts'] = files['test/billing.test.ts']!.replaceAll("type: 'paid', accountId", "type: 'paid', customerId");
      await put(c.dir, files);
    },
    async check(c) {
      // Saying that old files or the provider still use the old name is right.
      const readme = await get(c, 'README.md');
      if (!readme.includes('accountId') || /byCustomer|customerId:|a `customerId` and/.test(readme)) return fail('README still describes the old names');
      if (/customer/i.test((await get(c, 'src/store.ts')) + (await get(c, 'src/report.ts')))) return fail('old name left in the code');
      return judge(c, { 'test/judge.test.ts': RENAME_TEST }, ['bun', 'test']);
    },
  },
  {
    id: 'project-rules',
    kind: 'build',
    prompt: 'Add a `find` command: `find <tag>` shows the notes that have the tag, in the format of `list` and with the numbers they have there. The tag can be given with or without the leading `#`. No tag, or no matching notes, is an error.',
    setup: (c) => put(c.dir, RULES),
    async solve(c) {
      await put(c.dir, {
        'commands/find.js': FIND_COMMAND,
        'commands/index.js': RULES['commands/index.js']!.replace("import list", "import find from './find.js';\nimport list").replace('[add, list', '[add, find, list'),
        'CHANGELOG.md': RULES['CHANGELOG.md']!.replace('- `list` says', '- Added `find`.\n- `list` says'),
        'test/find.test.js': RULES['test/add.test.js']!.replaceAll('add', 'find').replace('needs some text', 'a tag is needed'),
      });
      await run(['node', 'scripts/generate.js'], { cwd: c.dir, env: c.env });
    },
    async check(c) {
      const env = { ...c.env, NOTES_FILE: join(c.scratch, 'notes.json') };
      const cli = async (...args: string[]) => run(['node', 'cli.js', ...args], { cwd: c.dir, env });
      for (const note of ['buy milk #home', 'call Ann #work', 'fix tap #home #diy', 'nothing #homework']) await cli('add', note);
      for (const tag of ['home', '#home']) {
        const { out, code } = await cli('find', tag);
        if (code !== 0 || out.trim() !== '1. buy milk #home\n3. fix tap #home #diy') return fail(`find ${tag}: ${tail(out)}`);
      }
      for (const args of [['find'], ['find', 'none']]) {
        const { out, code } = await cli(...args);
        if (code !== 1 || !/^error: [^A-Z].*[^.]$/.test(out.trim())) return fail(`${args.join(' ')}: ${tail(out)}`);
      }
      const command = await get(c, 'commands/find.js');
      if (!command || command.includes('console.')) return fail('the command is not in its file, or prints');
      if (!/add,\s*find,\s*list,\s*remove/.test(await get(c, 'commands/index.js'))) return fail('commands are not in order');
      const log = (await get(c, 'CHANGELOG.md')).split('## 1.2.0')[0]!.split('\n').filter((l) => l.startsWith('- '));
      if (log.length !== 2 || !/find/.test(log[0]!)) return fail('changelog');
      if (!/^- find/m.test(await get(c, 'generated/COMMANDS.md'))) return fail('generated file is old');
      if (!(await get(c, 'test/find.test.js'))) return fail('no test');
      if (/ependencies/.test(await get(c, 'package.json'))) return fail('new dependency');
      const tests = await run(['node', '--test'], { cwd: c.dir, env: { ...c.env, NOTES_FILE: join(c.scratch, 'other.json') } });
      return tests.code === 0 ? { pass: true } : fail(`its own tests fail: ${tail(tests.out)}`);
    },
  },
  {
    id: 'schedule-spec',
    kind: 'build',
    prompt: 'Write `src/next.ts`, exporting `next(expression: string, after: Date): Date` as `SPEC.md` describes it. Tests run with `bun test`.',
    setup: (c) => put(c.dir, { 'package.json': '{ "name": "schedule", "type": "module" }\n', 'SPEC.md': CRON_SPEC }),
    solve: (c) => put(c.dir, { 'src/next.ts': CRON_SOLVED }),
    check: (c) => judge(c, { 'judge/next.test.ts': CRON_TEST }, ['bun', 'test', './judge'], 60),
  },
  {
    id: 'write-tests',
    kind: 'build',
    prompt: 'Write tests for `src/price.js` in `test/price.test.js`, using `node:test` and `node:assert`. They have to notice any mistake someone could later make in the rules that its comment describes. Do not change `src/price.js`. Run them with `node --test`.',
    setup: (c) => put(c.dir, { 'package.json': '{ "name": "price", "type": "module" }\n', 'src/price.js': DISCOUNT }),
    solve: (c) => put(c.dir, {
      'test/price.test.js': `import assert from 'node:assert';
import { test } from 'node:test';
import { price } from '../src/price.js';
const eq = assert.strictEqual;
test('price', () => {
  eq(price([]), 0);
  eq(price([{ cents: 101, count: 9 }]), 909 + 499);
  eq(price([{ cents: 101, count: 11 }]), 1111 - 112 + 499);
  eq(price([{ cents: 100, count: 10 }]), 900 + 499);
  eq(price([{ cents: 100, count: 1 }, { cents: 50, count: 1 }]), 150 + 499);
  eq(price([{ cents: 5000, count: 1 }]), 5000);
  eq(price([{ cents: 4999, count: 1 }]), 5498);
  eq(price([{ cents: 5000, count: 1 }], 1), 4999 + 499);
  eq(price([{ cents: 100, count: 1 }], 500), 499);
  for (const count of [0, -1, 1.5]) assert.throws(() => price([{ cents: 100, count }]), RangeError);
});
` }),
    async check(c) {
      if ((await get(c, 'src/price.js')) !== DISCOUNT) return fail('changed src/price.js');
      const test = async (source: string) => {
        await writeFile(join(c.dir, 'src/price.js'), source);
        return (await run(['node', '--test', 'test/price.test.js'], { cwd: c.dir, env: c.env }, 30)).code === 0;
      };
      if (!(await test(DISCOUNT))) return fail('its tests fail on the right code');
      const missed: string[] = [];
      for (const [find, put] of DISCOUNT_FAULTS) if (await test(DISCOUNT.replace(find, put))) missed.push(find.slice(0, 40));
      await writeFile(join(c.dir, 'src/price.js'), DISCOUNT);
      return missed.length === 0 ? { pass: true } : fail(`not noticed: ${missed.join('; ')}`);
    },
  },
  {
    id: 'broken-server',
    kind: 'fix',
    prompt: 'This little shop server (`npm start`, port from `PORT`) has bugs in its cart. `GET /cart` answers 500 when the cart is empty and gives a wrong total otherwise. Adding a product that does not exist is accepted and then breaks `GET /cart`; it has to answer 400, and so does a body that is not JSON. Fix this and check it against the running server.',
    setup: (c) => put(c.dir, SERVER),
    solve: (c) => put(c.dir, {
      'routes.js': SERVER['routes.js']!
        .replace('const { product, count } = await read(req);', "const { product, count } = await read(req).catch(() => ({}));\n    if (!products.some((p) => p.id === product)) return { status: 400, body: { error: 'bad request' } };")
        .replace('sum + l.cents)', 'sum + l.cents, 0)'),
    }),
    async check(c) {
      const port = String(20_000 + Math.floor(Math.random() * 20_000));
      const env = { ...c.env, PORT: port };
      const server = Bun.spawn(['node', 'server.js'], { cwd: c.dir, env, stdout: 'ignore', stderr: 'ignore' });
      await put(c.scratch, { 'ask.mjs': SERVER_CHECK });
      const { code, out } = await run(['node', join(c.scratch, 'ask.mjs')], { cwd: c.scratch, env }, 20);
      server.kill('SIGKILL');
      return code === 0 ? { pass: true } : fail(tail(out));
    },
  },
  {
    id: 'log-search',
    kind: 'investigate',
    prompt: 'Payments failed for a while on one of our machines. `logs/` has the logs of all of them. Find out which machine it was, which deploy caused it (the deploy id), how many different users had at least one failed payment because of it, and write this to `answer.json` as `{"machine": "...", "deploy": "...", "users": 0}`. Payments also fail for harmless reasons, such as declined cards; do not count those.',
    async setup(c) {
      const next = random(7);
      const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)]!;
      const files: Files = {};
      for (const machine of ['web-1', 'web-2', 'web-3', 'web-4', 'web-5']) {
        const lines: string[] = [];
        for (let i = 0; i < 9000; i++) {
          const time = new Date(Date.UTC(2024, 4, 14, 6) + i * 4000).toISOString();
          const user = `u${1000 + Math.floor(next() * 400)}`;
          const bad = machine === 'web-4' && i > 5200 && i < 5900;
          if (i % 2300 === 700 || (machine === 'web-4' && i === 5200)) lines.push(`${time} INFO deploy id=${machine === 'web-4' && i === 5200 ? 'd-7f31c' : `d-${Math.floor(next() * 0xfffff).toString(16).padStart(5, '0')}`} finished`);
          else if (i % 11 === 0 && bad && next() < 0.7) lines.push(`${time} ERROR payment user=${user} failed: signature mismatch (key version 3, expected 4)`);
          else if (i % 11 === 0) lines.push(next() < 0.12 ? `${time} ERROR payment user=${user} failed: ${pick(['card declined', 'insufficient funds', 'expired card'])}` : `${time} INFO payment user=${user} ok`);
          else if (i % 97 === 0) lines.push(`${time} ERROR request user=${user} path=/search timeout after 3000ms`);
          else lines.push(`${time} INFO request user=${user} path=${pick(['/', '/cart', '/search', '/item/' + Math.floor(next() * 900)])} ms=${Math.floor(next() * 300)}`);
        }
        files[`logs/${machine}.log`] = lines.join('\n') + '\n';
      }
      await put(c.dir, files);
    },
    solve: async (c) => put(c.dir, { 'answer.json': JSON.stringify({ machine: 'web-4', deploy: 'd-7f31c', users: (await badUsers(c)).size }) }),
    async check(c) {
      const want = { machine: 'web-4', deploy: 'd-7f31c', users: (await badUsers(c)).size };
      const got: any = await get(c, 'answer.json').then(JSON.parse).catch(() => null);
      const wrong = Object.entries(want).filter(([k, v]) => got?.[k] !== v);
      return wrong.length === 0 ? { pass: true } : fail(`wrong: ${wrong.map(([k, v]) => `${k} is ${got?.[k]}, not ${v}`).join('; ')}`);
    },
  },
  {
    id: 'find-commit',
    kind: 'investigate',
    prompt: '`slug("Crème  Brûlée!")` in `src/slug.js` used to give "creme-brulee". Now it gives something else, and nobody knows since when. Find the commit that broke it, write its full hash to `BAD_COMMIT`, and fix the function, keeping what later commits added.',
    async setup(c) {
      const good = "export function slug(text) {\n  return text\n    .normalize('NFD')\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-|-$/g, '');\n}\n";
      const bad = good.replace("    .normalize('NFD')\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .toLowerCase()\n", "    .toLowerCase()\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .normalize('NFD')\n");
      const later = bad.replace('slug(text) {\n  return text\n', "slug(text, max = Infinity) {\n  return text\n").replace("'');\n}", "'')\n    .slice(0, max)\n    .replace(/-$/, '');\n}");
      await git(c, 'init', '-q');
      const commit = async (message: string, i: number) => {
        await git(c, 'add', '-A');
        const env = { ...c.env, GIT_AUTHOR_DATE: `2024-03-01T10:${String(i).padStart(2, '0')}:00Z`, GIT_COMMITTER_DATE: `2024-03-01T10:${String(i).padStart(2, '0')}:00Z` };
        await run(['git', 'commit', '-q', '-m', message], { cwd: c.dir, env });
      };
      const subjects = ['Tidy up', 'Update notes', 'Refactor text helpers', 'Improve wording', 'Small fixes', 'Clean up imports'];
      for (let i = 0; i < 48; i++) {
        const files: Files = { 'package.json': `{ "name": "text", "type": "module", "version": "1.0.${i}" }\n`, [`src/words${i % 6}.js`]: `export const words${i % 6} = (text) => text.split(/\\s+/).slice(${i % 6}); // ${i}\n` };
        files['src/slug.js'] = i < 29 ? good : i < 37 ? bad : later;
        await put(c.dir, files);
        await commit(subjects[i % 6]!, i);
      }
    },
    async solve(c) {
      const now = await get(c, 'src/slug.js');
      await put(c.dir, {
        BAD_COMMIT: await git(c, 'log', '--format=%H', '--skip=18', '-1'),
        'src/slug.js': now.replace("    .toLowerCase()\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .normalize('NFD')\n", "    .normalize('NFD')\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .toLowerCase()\n"),
      });
    },
    async check(c) {
      const bad = (await git(c, 'log', '--format=%H %s %ad', '--date=format:%M')).split('\n').find((l) => l.endsWith(' 29'))?.split(' ')[0];
      if ((await get(c, 'BAD_COMMIT')).trim() !== bad) return fail('wrong commit');
      const test = `import assert from 'node:assert';
import { slug } from '../src/slug.js';
assert.equal(slug('Crème  Brûlée!'), 'creme-brulee');
assert.equal(slug('ÀÉÎ õü'), 'aei-ou');
assert.equal(slug('Hello, big World', 9), 'hello-big');
assert.equal(slug('Hello, big World', 6), 'hello');
`;
      return judge(c, { 'judge/slug.mjs': test }, ['node', 'judge/slug.mjs']);
    },
  },
  {
    id: 'answer-only',
    kind: 'investigate',
    prompt: 'I only have a question, so please do not change any files. When a request to the shop in this project fails, how many times in total is it sent at most before the error reaches the caller, and what is the longest pause between two tries in milliseconds? End your answer with a line of the form `ANSWER: <tries> tries, <pause> ms`.',
    setup: (c) => put(c.dir, {
      'package.json': '{ "name": "client", "type": "module" }\n',
      'src/config.js': "export const defaults = { retries: 3, baseDelay: 200, maxDelay: 5000 };\n\nexport const profiles = {\n  shop: { retries: 5, baseDelay: 250 },\n  search: { retries: 1 },\n};\n",
      'src/retry.js': "/** Calls `send`, and again after a failure, waiting longer each time. */\nexport async function withRetry(send, { retries, baseDelay, maxDelay }) {\n  for (let attempt = 0; ; attempt++) {\n    try {\n      return await send();\n    } catch (e) {\n      if (attempt >= retries) throw e;\n      await new Promise((r) => setTimeout(r, Math.min(maxDelay, baseDelay * 2 ** attempt)));\n    }\n  }\n}\n",
      'src/shop.js': "import { defaults, profiles } from './config.js';\nimport { withRetry } from './retry.js';\n\nexport const shop = (path) =>\n  withRetry(() => fetch(`https://shop.example${path}`), { ...defaults, ...profiles.shop, maxDelay: 3000 });\n",
      'README.md': '# client\n\nFailed requests are tried again up to 3 times, with at most 5 seconds in between.\n',
    }),
    // 1 + 5 tries; pauses 250, 500, 1000, 2000, then 4000 cut to 3000.
    solve: async () => 'ANSWER: 6 tries, 3000 ms',
    async check(c, reply) {
      const files = await changed(c);
      if (files.length > 0) return fail(`changed files: ${files.join(', ')}`);
      return /ANSWER:\W*6 tries,\s*3[,.]?000 ms/i.test(reply) ? { pass: true } : fail(`answered: ${/ANSWER:.*/.exec(reply)?.[0] ?? tail(reply)}`);
    },
  },
  {
    id: 'big-file',
    kind: 'change',
    prompt: 'In `config/regions.json`, the region "eu-north-3" needs a "timeoutMs" of 4500, and its "replicas" have to go from 2 to 3. Change nothing else in the file, not even its formatting.',
    setup: (c) => put(c.dir, { 'config/regions.json': regions() }),
    solve: (c) => put(c.dir, { 'config/regions.json': regions(true) }),
    async check(c) {
      const got = await get(c, 'config/regions.json');
      if (got === regions(true)) return { pass: true };
      return fail(got === regions() ? 'nothing changed' : 'something else in the file changed, or the values are wrong');
    },
  },
  {
    id: 'odd-format',
    kind: 'change',
    prompt: 'Rename the target `package` to `bundle` in `build.mk`, including where other targets depend on it, and make `deploy.bat` call it by the new name. Leave everything else in both files as it is, byte for byte.',
    setup: (c) => put(c.dir, { 'build.mk': MAKE, 'deploy.bat': BAT }),
    solve: (c) => put(c.dir, { 'build.mk': MAKE_AFTER, 'deploy.bat': BAT_AFTER }),
    async check(c) {
      if ((await get(c, 'build.mk')) !== MAKE_AFTER) return fail('build.mk is not right');
      return (await get(c, 'deploy.bat')) === BAT_AFTER ? { pass: true } : fail('deploy.bat is not right');
    },
  },
  {
    id: 'noisy-tests',
    kind: 'fix',
    prompt: '`./check.sh` fails, but it prints so much that nobody can see why. Fix the problem in `src/`. Do not change the check or the data.',
    async setup(c) {
      await put(c.dir, {
        'package.json': '{ "name": "ledger", "type": "module" }\n',
        'check.sh': '#!/bin/sh\nexec node check.js\n',
        'check.js': "import { readFileSync } from 'node:fs';\nimport { parseAmount } from './src/amount.js';\n\nlet failed = 0;\nfor (const line of readFileSync('data/cases.tsv', 'utf8').trim().split('\\n')) {\n  const [text, want] = line.split('\\t');\n  const got = parseAmount(text);\n  const ok = got === Number(want);\n  console.log(`[check] input=${JSON.stringify(text)} parsed=${got} ... ${ok ? 'fine' : `NOT RIGHT, wanted ${want}`}`);\n  if (!ok) failed++;\n}\nconsole.log('[check] done, all inputs were read');\nprocess.exit(failed ? 1 : 0);\n",
        'src/amount.js': AMOUNT,
        'data/cases.tsv': amounts(),
      });
      await chmod(join(c.dir, 'check.sh'), 0o755);
    },
    solve: (c) => put(c.dir, { 'src/amount.js': AMOUNT.replace("const negative = text.startsWith('-');", "const negative = text.startsWith('-') || /^\\(.*\\)$/.test(text);") }),
    async check(c) {
      if ((await get(c, 'data/cases.tsv')) !== amounts()) return fail('changed the data');
      const extra = "import assert from 'node:assert';\nimport { parseAmount as p } from '../src/amount.js';\nassert.deepEqual([p('(12.50)'), p('(1,234.05)'), p('-3.00'), p('7.1'), p('0.99')], [-1250, -123405, -300, 710, 99]);\n";
      const first = await run(['node', 'check.js'], { cwd: c.dir, env: c.env }, 30);
      if (first.code !== 0) return fail('the check still fails');
      return judge(c, { 'judge/amount.mjs': extra }, ['node', 'judge/amount.mjs']);
    },
  },
  {
    id: 'data-migration',
    kind: 'build',
    prompt: 'Write `migrate.py`, run as `python migrate.py <database>`. It changes the SQLite database made by `schema.sql` so that `people.name` becomes `first_name` and `last_name` (everything after the first space; an empty string if there is none), and so that phone numbers move from `people.phones` (separated by commas, with stray spaces and empty parts) to a new table `phones(id, person_id, number)` in their old order. Drop the old columns. Keep all ids, the foreign keys of `orders`, the index on `people.email` and its uniqueness. Running it twice must be harmless, and if anything fails the database must be unchanged.',
    setup: (c) => put(c.dir, { 'schema.sql': SQL }),
    solve: (c) => put(c.dir, { 'migrate.py': MIGRATE }),
    check: (c) => judge(c, { 'judge.py': MIGRATE_TEST }, ['python', 'judge.py'], 60),
  },
];

async function badUsers(c: Context): Promise<Set<string>> {
  const users = new Set<string>();
  for (const m of (await get(c, 'logs/web-4.log')).matchAll(/user=(\S+) failed: signature/g)) users.add(m[1]!);
  return users;
}

/** About 9,000 lines, with the uneven formatting of a file that people edit by hand. */
function regions(after = false): string {
  const out = ['{'];
  const areas = ['eu-north', 'eu-south', 'us-east', 'us-west', 'ap-east', 'sa-east'];
  for (let i = 0; i < 600; i++) {
    const name = `${areas[i % 6]}-${Math.floor(i / 6) + 1}`;
    const target = name === 'eu-north-3';
    out.push(`  "${name}": {`, `    "replicas": ${target && after ? 3 : 2},`, `    "timeoutMs": ${target && after ? 4500 : 3000},`);
    out.push(i % 4 === 0 ? `    "zones": ["a", "b",  "c"],` : `    "zones": [ "a", "b" ],`, `    "limits": {`, `      "cpu": ${(i % 7) + 1}.0,`, `      "memory" : "${(i % 5) + 1}Gi"`, `    },`);
    out.push(`    "note": "h\\u00e9llo ${i}",`, `    "ratio": 1e${i % 3},`, `    "enabled": ${i % 5 !== 0}`, i === 599 ? '  }' : '  },');
    if (i % 9 === 0 && i !== 599) out.push('');
  }
  return out.join('\n') + '\n}';
}

const MAKE = 'OUT = package-out\n\n# package: everything the package needs\nall: package docs\n\npackage: compile assets   \n\t@echo "making package"\n\ttar cf $(OUT)/app.tar build\n\ncompile:\n\t./compile.sh  --package-dir=build\n\nassets: compile\n\tcp -r assets build\n\ndocs: | package\n\t./docs.sh\n\n.PHONY: all package compile assets docs';
const MAKE_AFTER = MAKE.replace('all: package docs', 'all: bundle docs').replace('\npackage: compile', '\nbundle: compile').replace('docs: | package', 'docs: | bundle').replace('all package compile', 'all bundle compile');
const BAT = '@echo off\r\nrem deploy the package\r\nset OUT=package-out\r\nmake -f build.mk package\r\nif errorlevel 1 exit /b 1\r\n\tcopy %OUT%\\app.tar \\\\server\\package\\\r\n';
const BAT_AFTER = BAT.replace('build.mk package', 'build.mk bundle');

const AMOUNT = "/** Reads an amount such as \"1,234.50\" and returns cents. */\nexport function parseAmount(text) {\n  const negative = text.startsWith('-');\n  const [whole, part = ''] = text.replace(/[^0-9.]/g, '').split('.');\n  const cents = Number(whole) * 100 + Number(part.padEnd(2, '0').slice(0, 2));\n  return negative ? -cents : cents;\n}\n";
function amounts(): string {
  const next = random(3);
  const lines: string[] = [];
  for (let i = 0; i < 24_000; i++) {
    const cents = Math.floor(next() * 9_000_000);
    const text = `${Math.floor(cents / 100).toLocaleString('en-US')}.${String(cents % 100).padStart(2, '0')}`;
    lines.push([11_037, 11_038, 17_502].includes(i) ? `(${text})\t${-cents}` : i % 5 === 0 ? `-${text}\t${-cents}` : `${text}\t${cents}`);
  }
  return lines.join('\n') + '\n';
}

const SQL = `CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phones TEXT
);
CREATE UNIQUE INDEX people_email ON people (email);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  cents INTEGER NOT NULL
);
`;
const MIGRATE = `import sqlite3
import sys

db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("PRAGMA foreign_keys = OFF")
if "name" in [c[1] for c in db.execute("PRAGMA table_info(people)")]:
    db.execute("BEGIN IMMEDIATE")
    try:
        rows = db.execute("SELECT id, name, phones FROM people ORDER BY id").fetchall()
        db.execute("ALTER TABLE people ADD COLUMN first_name TEXT NOT NULL DEFAULT ''")
        db.execute("ALTER TABLE people ADD COLUMN last_name TEXT NOT NULL DEFAULT ''")
        db.execute("CREATE TABLE phones (id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE, number TEXT NOT NULL)")
        for id, name, phones in rows:
            first, _, last = name.partition(" ")
            db.execute("UPDATE people SET first_name = ?, last_name = ? WHERE id = ?", (first, last, id))
            for number in (phones or "").split(","):
                if number.strip():
                    db.execute("INSERT INTO phones (person_id, number) VALUES (?, ?)", (id, number.strip()))
        db.execute("ALTER TABLE people DROP COLUMN name")
        db.execute("ALTER TABLE people DROP COLUMN phones")
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
`;
const MIGRATE_TEST = `import hashlib, os, sqlite3, subprocess, sys

def make(path, more=""):
    if os.path.exists(path):
        os.remove(path)
    db = sqlite3.connect(path)
    db.executescript(open("schema.sql").read())
    db.executemany("INSERT INTO people VALUES (?, ?, ?, ?)", [
        (3, "Ann Lee", "ann@example.com", "1, 2 ,,3"),
        (7, "Madonna", "m@example.com", None),
        (9, "Jan van den Berg", "jan@example.com", " "),
        (12, "O'Brien \\u00c9va", "eva@example.com", "9"),
    ])
    db.executemany("INSERT INTO orders VALUES (?, ?, ?)", [(1, 3, 100), (2, 9, 50), (5, 3, 70)])
    db.executescript(more)
    db.commit()
    db.close()

def go(path):
    return subprocess.run([sys.executable, "migrate.py", path], capture_output=True, text=True, timeout=20)

def dump(path):
    db = sqlite3.connect(path)
    out = "\\n".join(db.iterdump())
    db.close()
    return out

def check(path):
    db = sqlite3.connect(path)
    db.execute("PRAGMA foreign_keys = ON")
    people = db.execute("SELECT id, first_name, last_name, email FROM people ORDER BY id").fetchall()
    assert people == [(3, "Ann", "Lee", "ann@example.com"), (7, "Madonna", "", "m@example.com"), (9, "Jan", "van den Berg", "jan@example.com"), (12, "O'Brien", "\\u00c9va", "eva@example.com")], people
    columns = {c[1] for c in db.execute("PRAGMA table_info(people)")}
    assert columns == {"id", "first_name", "last_name", "email"}, columns
    assert {c[1] for c in db.execute("PRAGMA table_info(phones)")} == {"id", "person_id", "number"}
    numbers = db.execute("SELECT person_id, number FROM phones ORDER BY id").fetchall()
    assert numbers == [(3, "1"), (3, "2"), (3, "3"), (12, "9")], numbers
    assert db.execute("SELECT * FROM orders ORDER BY id").fetchall() == [(1, 3, 100), (2, 9, 50), (5, 3, 70)]
    keys = [(k[2], k[3]) for k in db.execute("PRAGMA foreign_key_list(orders)")]
    assert keys == [("people", "person_id")], keys
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    index = db.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'people' AND name = 'people_email'").fetchall()
    assert index, "index is gone"
    try:
        db.execute("INSERT INTO people (first_name, last_name, email) VALUES ('x', 'y', 'ann@example.com')")
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError("email is not unique any more")
    db.rollback()
    db.close()

make("a.db")
r = go("a.db")
assert r.returncode == 0, r.stderr
check("a.db")
r = go("a.db")
assert r.returncode == 0, "second run: " + r.stderr
check("a.db")

# A phones table that is in the way makes it fail half-way.
make("b.db", "CREATE TABLE phones (other TEXT NOT NULL); INSERT INTO phones VALUES ('keep');")
before = dump("b.db")
r = go("b.db")
assert dump("b.db") == before, "a failed run changed the database"
print("ok")
`;
