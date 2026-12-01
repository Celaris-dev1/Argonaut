import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolvePaths } from '../../lib/paths';

/**
 * Input history for the TUI editor.
 *
 * Responsibilities (see §6 of the contract):
 *  - Up-arrow recall of previously submitted prompts (`prev` / `next`).
 *  - Incremental reverse search (`search`, driven by Ctrl+R).
 *  - A stash stack for parking the current draft (`stash` / `popStash`, Ctrl+S).
 *  - Persistence per project under the Argonaut data directory.
 *
 * The class is deliberately synchronous and I/O-light: history files are a few
 * kilobytes, and mutations happen once per submit rather than per keystroke, so
 * writing on mutation keeps behaviour deterministic and trivially testable.
 */

/** Maximum number of remembered entries per project. */
export const DEFAULT_HISTORY_LIMIT = 500;

/** On-disk shape. `version` lets future waves migrate without guessing. */
interface HistoryFile {
  version: 1;
  entries: string[];
  stash: string[];
}

export interface InputHistoryOptions {
  /** Project directory used to derive the persistence file. Defaults to cwd. */
  cwd?: string;
  /** Explicit persistence file; overrides the derived per-project path. */
  file?: string;
  /** Maximum retained entries. Defaults to {@link DEFAULT_HISTORY_LIMIT}. */
  limit?: number;
  /** Disable disk persistence entirely (useful for ephemeral sessions). */
  persist?: boolean;
  /** Environment used to resolve the data directory. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/** Sanitise a directory name into a filesystem-safe project key. */
function projectKey(cwd: string): string {
  const absolute = resolve(cwd);
  const raw = basename(absolute);
  const slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  const hash = createHash('sha256').update(absolute).digest('hex').slice(0, 8);
  return `${slug.length > 0 ? slug : 'project'}-${hash}`;
}

/**
 * Derive the per-project history file path:
 * `<data>/history/<project>-<hash>.json`.
 */
export function historyFilePath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const paths = resolvePaths(env);
  return join(paths.data, 'history', `${projectKey(cwd)}.json`);
}

/** Trim trailing whitespace but preserve meaningful leading indentation. */
function normalizeEntry(s: string): string {
  return s.replace(/[ \t\r\n]+$/, '');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

export class InputHistory {
  private entries: string[] = [];
  private stashStack: string[] = [];
  private readonly limit: number;
  private readonly file: string | null;

  /** Index into `entries` while navigating, or null when not navigating. */
  private navIndex: number | null = null;
  /** Buffer captured on the first `prev` so `next` can restore it. */
  private draft: string | null = null;

  constructor(opts: InputHistoryOptions = {}) {
    this.limit = Math.max(1, Math.floor(opts.limit ?? DEFAULT_HISTORY_LIMIT));
    const persist = opts.persist ?? true;
    this.file = persist
      ? (opts.file ?? historyFilePath(opts.cwd ?? process.cwd(), opts.env ?? process.env))
      : null;
    if (this.file) this.load();
  }

  /** Number of remembered entries. */
  size(): number {
    return this.entries.length;
  }

  /** Snapshot of remembered entries, oldest first. */
  all(): string[] {
    return [...this.entries];
  }

  /** Snapshot of the stash stack, oldest first. */
  stashes(): string[] {
    return [...this.stashStack];
  }

  /** Path backing this history, or null when persistence is disabled. */
  path(): string | null {
    return this.file;
  }

  /**
   * Record a submitted prompt. Empty input and immediate repeats are ignored.
   * Resets any in-progress recall navigation.
   */
  add(s: string): void {
    if (typeof s !== 'string') return;
    const entry = normalizeEntry(s);
    if (entry.length === 0) return;

    const last = this.entries[this.entries.length - 1];
    if (last === entry) {
      this.reset();
      return;
    }

    this.entries.push(entry);
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }
    this.reset();
    this.save();
  }

  /**
   * Recall the previous entry (Up arrow).
   *
   * The first call captures `cur` as the draft so {@link next} can restore it.
   * Returns null when there is nothing older to show.
   */
  prev(cur: string): string | null {
    if (this.entries.length === 0) return null;

    if (this.navIndex === null) {
      this.draft = cur;
      this.navIndex = this.entries.length - 1;
    } else if (this.navIndex > 0) {
      this.navIndex -= 1;
    } else {
      return null;
    }

    return this.entries[this.navIndex] ?? null;
  }

  /**
   * Move forward through history (Down arrow). Past the newest entry the
   * captured draft is restored. Returns null when not navigating.
   */
  next(_cur: string): string | null {
    if (this.navIndex === null) return null;

    if (this.navIndex < this.entries.length - 1) {
      this.navIndex += 1;
      return this.entries[this.navIndex] ?? null;
    }

    const draft = this.draft ?? '';
    this.reset();
    return draft;
  }

  /** Abandon any in-progress recall navigation. */
  reset(): void {
    this.navIndex = null;
    this.draft = null;
  }

  /** True while the user is walking history with Up/Down. */
  navigating(): boolean {
    return this.navIndex !== null;
  }

  /**
   * Incremental reverse search (Ctrl+R). Matches case-insensitively against
   * entries, newest first, with duplicates collapsed. An empty query returns
   * the full history in reverse order.
   */
  search(q: string): string[] {
    const needle = (q ?? '').toLowerCase();
    const out: string[] = [];
    const seen = new Set<string>();

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry === undefined) continue;
      if (seen.has(entry)) continue;
      if (needle.length > 0 && !entry.toLowerCase().includes(needle)) continue;
      seen.add(entry);
      out.push(entry);
    }

    return out;
  }

  /** Park the current draft on the stash stack (Ctrl+S). */
  stash(s: string): void {
    if (typeof s !== 'string' || s.length === 0) return;
    this.stashStack.push(s);
    this.save();
  }

  /** Pop the most recently stashed draft, or null when the stack is empty. */
  popStash(): string | null {
    const value = this.stashStack.pop();
    if (value === undefined) return null;
    this.save();
    return value;
  }

  /** Forget all entries and stashes, persisting the empty state. */
  clear(): void {
    this.entries = [];
    this.stashStack = [];
    this.reset();
    this.save();
  }

  /** Force a synchronous write. No-op when persistence is disabled. */
  flush(): void {
    this.save();
  }

  private load(): void {
    if (!this.file) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return; // missing file is the normal first-run case
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // corrupt file: start fresh rather than crash the TUI
    }

    if (typeof parsed !== 'object' || parsed === null) return;
    const data = parsed as Partial<HistoryFile>;

    if (isStringArray(data.entries)) {
      this.entries = data.entries
        .map(normalizeEntry)
        .filter((e) => e.length > 0)
        .slice(-this.limit);
    }
    if (isStringArray(data.stash)) {
      this.stashStack = data.stash.filter((e) => e.length > 0);
    }
  }

  private save(): void {
    if (!this.file) return;
    const payload: HistoryFile = {
      version: 1,
      entries: this.entries,
      stash: this.stashStack,
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(this.file, JSON.stringify(payload, null, 2), { mode: 0o600 });
    } catch {
      // History is a convenience; a read-only home must not break the editor.
    }
  }
}
