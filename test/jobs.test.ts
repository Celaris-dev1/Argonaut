import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import type { ToolCtx } from '../src/tools/interface';
import {
  JobRegistry,
  HEADLESS_MAX_MS,
  DEFAULT_TAIL_BYTES,
  MAX_TAIL_BYTES,
  defaultJobRegistry,
  formatJobList,
  jobTools,
  readJobOutputFile,
  taskOutputTool,
  taskStopTool,
} from '../src/tools/jobs';
import type { JobInfo } from '../src/tools/jobs';
import { removeDir } from './remove-dir.ts';

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

let dir: string;
let registry: JobRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'argo-jobs-'));
  registry = new JobRegistry({ outputDir: join(dir, 'out') });
});

afterEach(async () => {
  await registry.cleanup();
  await removeDir(dir);
});

function makeCtx(overrides: Partial<ToolCtx> = {}): ToolCtx {
  return {
    sessionId: 'ses_test',
    cwd: dir,
    signal: new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] } as unknown as ToolCtx['config'],
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: {} as ToolCtx['sessions'],
    ...overrides,
    // registry override understood by the tools
    ...({ jobs: registry } as object),
  } as ToolCtx;
}

/** Poll until `predicate` holds or the timeout elapses. */
async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('condition not met within timeout');
}

/* ------------------------------------------------------------------ */
/* JobRegistry                                                         */
/* ------------------------------------------------------------------ */

describe('JobRegistry', () => {
  test('start returns a job_ id and records the job', () => {
    const id = registry.start('echo hello', { cwd: dir });
    expect(id.startsWith('job_')).toBe(true);
    const info = registry.info(id);
    expect(info.command).toBe('echo hello');
    expect(info.cwd).toBe(dir);
    expect(info.outputFile.startsWith(join(dir, 'out'))).toBe(true);
    expect(registry.list().some((j) => j.id === id)).toBe(true);
  });

  test('captures stdout and stderr into the output file', async () => {
    const id = registry.start('echo out-line; echo err-line 1>&2', { cwd: dir });
    const info = await registry.wait(id);
    expect(info.done).toBe(true);
    expect(info.status).toBe('exited');
    expect(info.exitCode).toBe(0);

    const { text } = await registry.output(id);
    expect(text).toContain('out-line');
    expect(text).toContain('err-line');
  });

  test('marks non-zero exits as failed', async () => {
    const id = registry.start('exit 3', { cwd: dir });
    const info = await registry.wait(id);
    expect(info.status).toBe('failed');
    expect(info.exitCode).toBe(3);
  });

  test('output returns only the tail when asked', async () => {
    const id = registry.start('printf "aaaaaaaaaa\\nbbbbbbbbbb\\ncccccccccc\\n"', { cwd: dir });
    await registry.wait(id);
    const { text, truncated } = await registry.output(id, { tailBytes: 12 });
    expect(text.length).toBeLessThanOrEqual(12);
    expect(text).toContain('cccccccccc');
    expect(truncated).toBe(true);
  });

  test('output of a job with no output yet is empty', async () => {
    const id = registry.start('sleep 5', { cwd: dir });
    const { text } = await registry.output(id);
    expect(text).toBe('');
    await registry.stop(id);
  });

  test('stop terminates a long-running job', async () => {
    const id = registry.start('sleep 30', { cwd: dir });
    expect(registry.info(id).done).toBe(false);
    const info = await registry.stop(id);
    expect(info.done).toBe(true);
    expect(info.status).toBe('stopped');
    expect(registry.runningCount).toBe(0);
  });

  test('stop on an already-finished job is a no-op', async () => {
    const id = registry.start('echo done', { cwd: dir });
    await registry.wait(id);
    const info = await registry.stop(id);
    expect(info.status).toBe('exited');
    expect(info.exitCode).toBe(0);
  });

  test('list is newest-first and includes finished jobs', async () => {
    const a = registry.start('echo a', { cwd: dir });
    await registry.wait(a);
    await Bun.sleep(5);
    const b = registry.start('echo b', { cwd: dir });
    await registry.wait(b);

    const list = registry.list();
    expect(list.length).toBe(2);
    expect(list[0]!.id).toBe(b);
    expect(list[1]!.id).toBe(a);
  });

  test('unknown ids throw tool.failed', async () => {
    expect(() => registry.info('job_nope')).toThrow(ArgoError);
    try {
      registry.info('job_nope');
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.ToolFailed);
    }
    await expect(registry.output('job_nope')).rejects.toThrow(ArgoError);
    await expect(registry.stop('job_nope')).rejects.toThrow(ArgoError);
  });

  test('empty command is rejected', () => {
    expect(() => registry.start('   ')).toThrow(ArgoError);
  });

  test('enforces the per-job duration cap', async () => {
    const short = new JobRegistry({ outputDir: join(dir, 'cap'), maxDurationMs: 150 });
    try {
      const id = short.start('sleep 30', { cwd: dir });
      const info = await short.wait(id);
      expect(info.status).toBe('timeout');
      expect(info.done).toBe(true);
      expect(info.durationMs).toBeGreaterThanOrEqual(100);
    } finally {
      await short.cleanup();
    }
  });

  test('headless cap constant is 30 minutes', () => {
    expect(HEADLESS_MAX_MS).toBe(30 * 60 * 1000);
  });

  test('cleanup kills running jobs and removes output files', async () => {
    const id = registry.start('sleep 30', { cwd: dir });
    const file = registry.info(id).outputFile;
    expect(existsSync(file)).toBe(true);
    await registry.cleanup();
    expect(existsSync(file)).toBe(false);
    expect(registry.list()).toHaveLength(0);
  });

  test('onExit fires once per job', async () => {
    const seen: JobInfo[] = [];
    const r = new JobRegistry({ outputDir: join(dir, 'cb'), onExit: (i) => seen.push(i) });
    try {
      const id = r.start('echo hi', { cwd: dir });
      await r.wait(id);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.id).toBe(id);
    } finally {
      await r.cleanup();
    }
  });

  test('runs in the requested cwd', async () => {
    const id = registry.start('pwd', { cwd: dir });
    await registry.wait(id);
    const { text } = await registry.output(id);
    // macOS may report /private/var for /var; compare the basename instead.
    expect(text.trim().endsWith(basename(dir))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* task_output                                                         */
/* ------------------------------------------------------------------ */

describe('task_output', () => {
  test('returns status header and output', async () => {
    const id = registry.start('echo hello-jobs', { cwd: dir });
    await registry.wait(id);
    const out = await taskOutputTool.execute({ id }, makeCtx());
    expect(out.text).toContain(`job ${id}`);
    expect(out.text).toContain('exited');
    expect(out.text).toContain('hello-jobs');
    expect(out.spilledToFile).toBeUndefined();
  });

  test('reports running jobs', async () => {
    const id = registry.start('sleep 30', { cwd: dir });
    const out = await taskOutputTool.execute({ id }, makeCtx());
    expect(out.text).toContain('running');
    expect(out.text).toContain('(no output yet)');
    await registry.stop(id);
  });

  test('wait blocks until the job finishes', async () => {
    const id = registry.start('sleep 0.15; echo finished', { cwd: dir });
    const out = await taskOutputTool.execute({ id, wait: true }, makeCtx());
    expect(out.text).toContain('exited');
    expect(out.text).toContain('finished');
  });

  test('wait is bounded by the abort signal', async () => {
    const id = registry.start('sleep 30', { cwd: dir });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    const out = await taskOutputTool.execute({ id, wait: true }, makeCtx({ signal: ac.signal }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.text).toContain('running');
    await registry.stop(id);
  });

  test('tail limits the returned bytes and flags truncation', async () => {
    const id = registry.start('printf "1111111111\\n2222222222\\n3333333333\\n"', { cwd: dir });
    await registry.wait(id);
    const out = await taskOutputTool.execute({ id, tail: 12 }, makeCtx());
    expect(out.truncated).toBe(true);
    expect(out.spilledToFile).toBe(registry.info(id).outputFile);
    expect(out.text).toContain('3333333333');
    expect(out.text).not.toContain('1111111111');
  });

  test('tail is clamped to the maximum', async () => {
    const id = registry.start('echo x', { cwd: dir });
    await registry.wait(id);
    // A huge tail must not blow up; it simply reads the whole file.
    const out = await taskOutputTool.execute({ id, tail: MAX_TAIL_BYTES * 10 }, makeCtx());
    expect(out.text).toContain('x');
    expect(MAX_TAIL_BYTES).toBe(1024 * 1024);
    expect(DEFAULT_TAIL_BYTES).toBe(32 * 1024);
  });

  test('unknown job throws tool.failed', async () => {
    await expect(taskOutputTool.execute({ id: 'job_missing' }, makeCtx())).rejects.toThrow(ArgoError);
  });

  test('missing id throws tool.failed', async () => {
    await expect(taskOutputTool.execute({} as never, makeCtx())).rejects.toThrow(ArgoError);
  });

  test('is read-only and concurrency-safe', () => {
    expect(taskOutputTool.isReadOnly).toBe(true);
    expect(taskOutputTool.concurrencySafe).toBe(true);
    expect(taskOutputTool.name).toBe('task_output');
    expect(taskOutputTool.schema.required).toEqual(['id']);
  });
});

/* ------------------------------------------------------------------ */
/* task_stop                                                           */
/* ------------------------------------------------------------------ */

describe('task_stop', () => {
  test('stops a running job and reports the final status', async () => {
    const id = registry.start('sleep 30', { cwd: dir });
    const out = await taskStopTool.execute({ id }, makeCtx());
    expect(out.text).toContain(`job ${id}`);
    expect(out.text).toContain('stopped');
    expect(registry.info(id).done).toBe(true);
  });

  test('stopping a finished job reports its exit code', async () => {
    const id = registry.start('echo bye', { cwd: dir });
    await registry.wait(id);
    const out = await taskStopTool.execute({ id }, makeCtx());
    expect(out.text).toContain('exited');
    expect(out.text).toContain('exit 0');
  });

  test('unknown job throws tool.failed', async () => {
    await expect(taskStopTool.execute({ id: 'job_missing' }, makeCtx())).rejects.toThrow(ArgoError);
  });

  test('missing id throws tool.failed', async () => {
    await expect(taskStopTool.execute({} as never, makeCtx())).rejects.toThrow(ArgoError);
  });

  test('is not read-only', () => {
    expect(taskStopTool.isReadOnly).toBe(false);
    expect(taskStopTool.name).toBe('task_stop');
  });
});

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

describe('module surface', () => {
  test('jobTools exposes both tools', () => {
    expect(jobTools.map((t) => t.name).sort()).toEqual(['task_output', 'task_stop']);
  });

  test('formatJobList renders jobs and the empty case', () => {
    expect(formatJobList([])).toBe('no background jobs');
    const line = formatJobList([
      {
        id: 'job_1',
        command: 'echo hi',
        cwd: '/tmp',
        status: 'exited',
        exitCode: 0,
        signal: null,
        startedAt: 0,
        endedAt: 1000,
        durationMs: 1000,
        outputFile: '/tmp/x.log',
        done: true,
      },
    ]);
    expect(line).toContain('job_1');
    expect(line).toContain('exited (exit 0)');
    expect(line).toContain('echo hi');
  });

  test('defaultJobRegistry is a JobRegistry', () => {
    expect(defaultJobRegistry).toBeInstanceOf(JobRegistry);
  });

  test('tools fall back to the default registry when ctx has none', async () => {
    const id = defaultJobRegistry.start('echo default-registry', { cwd: dir });
    try {
      const ctx = makeCtx();
      delete (ctx as { jobs?: JobRegistry }).jobs;
      const out = await taskOutputTool.execute({ id, wait: true }, ctx);
      expect(out.text).toContain('default-registry');
    } finally {
      await defaultJobRegistry.cleanup();
    }
  });

  test('readJobOutputFile returns the full log', async () => {
    const id = registry.start('echo full-log', { cwd: dir });
    await registry.wait(id);
    const text = await readJobOutputFile(registry.info(id).outputFile);
    expect(text).toContain('full-log');
  });

  test('concurrent jobs are tracked independently', async () => {
    const a = registry.start('sleep 0.1; echo a-done', { cwd: dir });
    const b = registry.start('sleep 0.1; echo b-done', { cwd: dir });
    await until(() => registry.info(a).done && registry.info(b).done);
    const outA = await registry.output(a);
    const outB = await registry.output(b);
    expect(outA.text).toContain('a-done');
    expect(outB.text).toContain('b-done');
    expect(outA.text).not.toContain('b-done');
  });
});
