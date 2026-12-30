import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { cpuTime, parsePsTime } from '../src/lib/cpu-time.ts';
import { killTree } from '../src/lib/process.ts';

describe('parsePsTime', () => {
  test('reads every form ps prints', () => {
    expect(parsePsTime('0:00.12')).toBeCloseTo(120);
    expect(parsePsTime('12:34.50')).toBeCloseTo(754_500);
    expect(parsePsTime('01:02:03')).toBe(3_723_000);
    expect(parsePsTime('2-01:00:00')).toBe(176_400_000);
  });
});

describe.skipIf(process.platform === 'win32')('cpuTime', () => {
  test('counts what a command started, and stands still while it waits', async () => {
    const busy = spawn('sh', ['-c', '(while :; do :; done) & wait'], { detached: true, stdio: 'ignore' });
    const waiting = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    try {
      const before = (await cpuTime(waiting.pid!))!;
      const deadline = Date.now() + 20_000;
      while (((await cpuTime(busy.pid!)) ?? 0) < 300 && Date.now() < deadline) await Bun.sleep(50);
      expect(await cpuTime(busy.pid!)).toBeGreaterThanOrEqual(300);
      expect((await cpuTime(waiting.pid!))! - before).toBeLessThan(100);
    } finally {
      killTree(busy, 'SIGKILL');
      killTree(waiting, 'SIGKILL');
    }
  }, 30_000);

  test('does not know a process that is gone', async () => {
    const child = spawn('true', { stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    expect(await cpuTime(child.pid!)).toBeUndefined();
  });
});
