/**
 * snapshot-store — file-level checkpoints for undo and rewind.
 *
 * Each session gets a shadow git repository at `<dataDir>/snapshots/<sessionId>/.git`
 * that uses the project as its work tree:
 *
 *   git --git-dir=<shadow> --work-tree=<workdir> ...
 *
 * The user's own `.git` (and index) is never read or written. A snapshot is a
 * commit whose tree captures the whole work tree (respecting the project's
 * `.gitignore`), kept alive by a ref under `refs/snapshots/`. Metadata lives in the
 * commit message, so there is no separate index to keep in sync.
 *
 * Restoring replaces tracked files with the snapshot's content and removes files
 * that did not exist at snapshot time. Ignored files are never touched.
 */
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ArgoError } from './errors.ts';
import type { EventBus } from './event-bus.ts';
import { newId } from '../lib/id.ts';

export interface SnapshotMeta {
  id: string;
  sessionId: string;
  createdAt: number;
  messageId: string;
}

/** Module-local error codes (the shared Codes table has no snapshot entry). */
const SNAPSHOT_ERROR = 'snapshot.error';
const SNAPSHOT_NOT_FOUND = 'snapshot.not_found';
const SNAPSHOT_BAD_SESSION = 'snapshot.bad_session';

const REF_PREFIX = 'refs/snapshots/';
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SNAPSHOT_ID_RE = /^snap_[a-z0-9]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'argonaut',
  GIT_AUTHOR_EMAIL: 'snapshots@argonaut.invalid',
  GIT_COMMITTER_NAME: 'argonaut',
  GIT_COMMITTER_EMAIL: 'snapshots@argonaut.invalid',
  GIT_TERMINAL_PROMPT: '0',
};

interface SnapshotRecord {
  id: string;
  messageId: string;
  createdAt: number;
}

export class SnapshotStore {
  constructor(
    private readonly dataDir: string,
    private readonly workdir: string,
    private readonly bus?: EventBus,
  ) {}

  /** Capture the current work tree as a snapshot tied to `messageId`. */
  async create(sessionId: string, messageId: string): Promise<SnapshotMeta> {
    const gitDir = await this.ensureRepo(sessionId);
    await this.git(gitDir, ['add', '-A', '--', '.']);
    const tree = await this.git(gitDir, ['write-tree']);

    const id = newId('snap_');
    const createdAt = Date.now();
    const record: SnapshotRecord = { id, messageId, createdAt };
    const commit = await this.git(gitDir, ['commit-tree', tree, '-m', JSON.stringify(record)]);
    await this.git(gitDir, ['update-ref', REF_PREFIX + id, commit]);

    this.bus?.emit('snapshot.created', { sessionId, snapshotId: id });
    return { id, sessionId, createdAt, messageId };
  }

  /**
   * Restore a snapshot's content. With `code: false` nothing on disk changes.
   * Returns absolute paths of files whose content or existence changed.
   */
  async restore(snapshotId: string, opts: { code: boolean }): Promise<string[]> {
    const gitDir = await this.locate(snapshotId);
    if (!opts.code) return [];

    const target = await this.git(gitDir, ['rev-parse', '--verify', `${REF_PREFIX}${snapshotId}^{tree}`]);

    // Capture the current state first so files created since the snapshot are in
    // the index, where the reset below can remove them.
    await this.git(gitDir, ['add', '-A', '--', '.']);
    const current = await this.git(gitDir, ['write-tree']);

    const changed = await this.git(gitDir, ['diff-tree', '-r', '--name-only', '--no-renames', current, target]);
    await this.git(gitDir, ['read-tree', '-u', '--reset', target]);

    return changed
      .split('\n')
      .filter((line) => line.length > 0)
      .map((rel) => resolve(this.workdir, rel));
  }

  /** Snapshots for a session, oldest first. */
  async list(sessionId: string): Promise<SnapshotMeta[]> {
    const gitDir = this.gitDirFor(sessionId);
    if (!(await exists(gitDir))) return [];
    return (await this.records(gitDir))
      .map((r) => ({ id: r.id, sessionId, createdAt: r.createdAt, messageId: r.messageId }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Drop snapshots that are outside the newest `keepPerSession` AND older than
   * `retentionDays`, then garbage-collect their objects. Applies to every session.
   */
  async prune(keepPerSession: number, retentionDays: number): Promise<void> {
    const root = join(this.dataDir, 'snapshots');
    if (!(await exists(root))) return;
    const cutoff = Date.now() - retentionDays * DAY_MS;

    for (const entry of await readdir(root)) {
      if (!SESSION_ID_RE.test(entry)) continue;
      const gitDir = join(root, entry, '.git');
      if (!(await exists(gitDir))) continue;

      const newestFirst = (await this.records(gitDir)).sort((a, b) => b.createdAt - a.createdAt);
      const doomed = newestFirst.filter((r, index) => index >= keepPerSession && r.createdAt <= cutoff);
      if (doomed.length === 0) continue;

      for (const r of doomed) {
        await this.git(gitDir, ['update-ref', '-d', REF_PREFIX + r.id]);
      }
      await this.git(gitDir, ['gc', '--prune=now', '--quiet']);
    }
  }

  /* ------------------------------------------------------------------ */

  private gitDirFor(sessionId: string): string {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new ArgoError(SNAPSHOT_BAD_SESSION, `invalid session id for snapshots: ${sessionId}`);
    }
    return join(this.dataDir, 'snapshots', sessionId, '.git');
  }

  /** Create the shadow repository for a session if it does not exist yet. */
  private async ensureRepo(sessionId: string): Promise<string> {
    const gitDir = this.gitDirFor(sessionId);
    if (await exists(join(gitDir, 'HEAD'))) return gitDir;

    const workStat = await stat(this.workdir).catch(() => undefined);
    if (!workStat?.isDirectory()) {
      throw new ArgoError(SNAPSHOT_ERROR, `snapshot work tree is not a directory: ${this.workdir}`);
    }
    await mkdir(join(this.dataDir, 'snapshots', sessionId), { recursive: true });
    await runGit(['init', '--quiet', '--bare', gitDir], this.workdir);
    await runGit(['--git-dir', gitDir, 'config', 'core.logAllRefUpdates', 'false'], this.workdir);
    return gitDir;
  }

  /** Find the session's shadow repo that holds `snapshotId`. */
  private async locate(snapshotId: string): Promise<string> {
    if (!SNAPSHOT_ID_RE.test(snapshotId)) {
      throw new ArgoError(SNAPSHOT_NOT_FOUND, `invalid snapshot id: ${snapshotId}`);
    }
    const root = join(this.dataDir, 'snapshots');
    if (await exists(root)) {
      for (const entry of await readdir(root)) {
        if (!SESSION_ID_RE.test(entry)) continue;
        const gitDir = join(root, entry, '.git');
        if (!(await exists(gitDir))) continue;
        const refs = await this.git(gitDir, ['for-each-ref', '--format=%(refname)', REF_PREFIX + snapshotId]);
        if (refs.trim() !== '') return gitDir;
      }
    }
    throw new ArgoError(SNAPSHOT_NOT_FOUND, `snapshot not found: ${snapshotId}`);
  }

  private async records(gitDir: string): Promise<SnapshotRecord[]> {
    // One line per ref: the commit subject, which is the one-line JSON record.
    const out = await this.git(gitDir, ['for-each-ref', '--format=%(contents:subject)', REF_PREFIX]);
    const records: SnapshotRecord[] = [];
    for (const line of out.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line) as Partial<SnapshotRecord>;
        if (
          typeof parsed.id === 'string' &&
          typeof parsed.messageId === 'string' &&
          typeof parsed.createdAt === 'number'
        ) {
          records.push({ id: parsed.id, messageId: parsed.messageId, createdAt: parsed.createdAt });
        }
      } catch {
        // Not a snapshot record; ignore.
      }
    }
    return records;
  }

  /** Run git against a shadow repo with the project as work tree. */
  private git(gitDir: string, args: string[]): Promise<string> {
    return runGit(['--git-dir', gitDir, '--work-tree', this.workdir, ...args], this.workdir);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Run `git <args>` in `cwd` and return trimmed stdout. Throws ArgoError on failure. */
async function runGit(args: string[], cwd: string): Promise<string> {
  if (!Bun.which('git')) {
    throw new ArgoError(SNAPSHOT_ERROR, 'git is required for file snapshots but was not found on PATH');
  }
  const proc = Bun.spawn(['git', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...GIT_ENV },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new ArgoError(SNAPSHOT_ERROR, `snapshot git command failed: ${stderr.trim()}`);
  }
  return stdout.trim();
}
