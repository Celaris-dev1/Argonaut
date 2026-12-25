import type { Result } from './run.ts';

/** The range in which the true pass rate lies with 95% certainty (Wilson). */
export function range(passed: number, of: number): [number, number] {
  if (of === 0) return [0, 1];
  const z = 1.96;
  const p = passed / of;
  const mid = p + (z * z) / (2 * of);
  const side = z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of));
  return [(mid - side) / (1 + (z * z) / of), (mid + side) / (1 + (z * z) / of)];
}

/** How likely a difference at least this large is by luck alone, from the runs where only one of two passed. */
export function luck(onlyA: number, onlyB: number): number {
  const n = onlyA + onlyB;
  let sum = 0;
  let c = 1;
  for (let k = 0; k <= Math.min(onlyA, onlyB); k++) {
    sum += c;
    c = (c * (n - k)) / (k + 1);
  }
  return Math.min(1, (2 * sum) / 2 ** n);
}

const median = (list: number[]): number => {
  const s = [...list].sort((a, b) => a - b);
  return s.length === 0 ? 0 : (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2;
};
const percent = (x: number): string => `${Math.round(x * 100)}%`;

export function report(results: Result[]): void {
  for (const model of new Set(results.map((r) => r.model))) {
    const rows = results.filter((r) => r.model === model);
    const agents = [...new Set(rows.map((r) => r.agent))].sort();
    console.log(`\n## ${model}\n`);
    console.log('| Agent | Solved | 95% range | Median time | Median requests | Median tokens in | Median tokens out | Out of time | Looked outside |');
    console.log('|---|---|---|---|---|---|---|---|---|');
    for (const agent of agents) {
      const own = rows.filter((r) => r.agent === agent);
      const passed = own.filter((r) => r.pass).length;
      const [low, high] = range(passed, own.length);
      console.log(`| ${agent} ${own[0]!.version} | ${passed}/${own.length} (${percent(passed / own.length)}) | ${percent(low)}–${percent(high)} | ${Math.round(median(own.map((r) => r.seconds)))}s | ${median(own.map((r) => r.requests))} | ${Math.round(median(own.map((r) => r.inputTokens)) / 1000)}k | ${(median(own.map((r) => r.outputTokens)) / 1000).toFixed(1)}k | ${own.filter((r) => r.timedOut).length} | ${own.filter((r) => r.outside.length > 0).length} |`);
    }

    const of = (agent: string, task: string) => rows.filter((r) => r.agent === agent && r.task === task);
    const [us, ...others] = [...agents].sort((a, b) => Number(b === 'argonaut') - Number(a === 'argonaut'));
    if (us === 'argonaut') {
      console.log('');
      for (const other of others) {
        let onlyUs = 0;
        let onlyThem = 0;
        for (const r of rows.filter((x) => x.agent === us)) {
          const theirs = rows.find((x) => x.agent === other && x.task === r.task && x.round === r.round);
          if (theirs && r.pass !== theirs.pass) r.pass ? onlyUs++ : onlyThem++;
        }
        console.log(`- against ${other}: only argonaut solved ${onlyUs}, only ${other} solved ${onlyThem}; a gap like this comes up by luck ${percent(luck(onlyUs, onlyThem))} of the time`);
      }
    }
    console.log(`\n| Task | ${agents.join(' | ')} |\n|---|${agents.map(() => '---').join('|')}|`);
    for (const task of new Set(rows.map((r) => r.task))) {
      console.log(`| ${task} | ${agents.map((a) => `${of(a, task).filter((r) => r.pass).length}/${of(a, task).length}`).join(' | ')} |`);
    }
  }
}
