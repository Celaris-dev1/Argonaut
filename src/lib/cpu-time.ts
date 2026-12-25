/** cpu-time — how much processor time a process and everything it started have used. */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

interface Entry {
  pid: number;
  parent: number;
  group: number;
  ms: number;
}

/** Linux counts processor time in ticks, 100 of them a second on every platform Bun runs on. */
const TICK_MS = 10;

function fromProc(): Entry[] {
  const out: Entry[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'utf8');
    } catch {
      continue; // Ended meanwhile.
    }
    // The command name stands in parentheses and may hold anything, so count from its end:
    // state, parent, group, ... and from the 12th field on own and children's time.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]);
    out.push({ pid: Number(name), parent: Number(f[1]), group: Number(f[2]), ms: ticks * TICK_MS });
  }
  return out;
}

/** `[[days-]hours:]minutes:seconds[.fraction]`, as `ps` prints it. */
export function parsePsTime(text: string): number {
  const [clock, days] = text.split('-').reverse() as [string, string?];
  const seconds = clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  return (Number(days ?? 0) * 86_400 + seconds) * 1000;
}

function fromPs(): Promise<Entry[] | undefined> {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid=,time='], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(undefined);
      resolve(
        stdout.split('\n').filter((l) => l.trim() !== '').map((line) => {
          const [pid, parent, group, time] = line.trim().split(/\s+/) as [string, string, string, string];
          return { pid: Number(pid), parent: Number(parent), group: Number(group), ms: parsePsTime(time) };
        }),
      );
    });
  });
}

/**
 * Processor time of the group `pid` leads and of all its descendants, in milliseconds.
 * Undefined where it cannot be told, as on Windows.
 */
export async function cpuTime(pid: number): Promise<number | undefined> {
  let all: Entry[] | undefined;
  try {
    all = process.platform === 'linux' ? fromProc() : process.platform === 'darwin' ? await fromPs() : undefined;
  } catch {
    return undefined;
  }
  if (all === undefined) return undefined;
  const tree = new Set(all.filter((e) => e.pid === pid || e.group === pid).map((e) => e.pid));
  if (tree.size === 0) return undefined;
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of all) {
      if (tree.has(e.pid) || !tree.has(e.parent)) continue;
      tree.add(e.pid);
      grew = true;
    }
  }
  return all.reduce((sum, e) => (tree.has(e.pid) ? sum + e.ms : sum), 0);
}
