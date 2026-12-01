/**
 * diff.ts — unified/split inline diff computation with word-level highlighting.
 *
 * Pure, offline, dependency-free. Implements an LCS-based line diff, then
 * refines each changed line pair with a word-level diff for inline highlighting.
 */

export interface DiffWord {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
  oldNo?: number;
  newNo?: number;
  /** For 'add'/'del' lines produced from a paired change: word-level segments. */
  words?: DiffWord[];
}

export interface DiffOptions {
  split: boolean;
  width: number;
}

// ---------------------------------------------------------------------------
// LCS line diff
// ---------------------------------------------------------------------------

interface LineOp {
  type: 'equal' | 'delete' | 'insert';
  oldIdx?: number;
  newIdx?: number;
}

function lcsDiff(a: string[], b: string[]): LineOp[] {
  const n = a.length;
  const m = b.length;
  // LCS table (n+1)x(m+1). Guard against pathological sizes with a simple
  // fallback (all delete + all insert) if too large.
  const MAX = 20000;
  if (n * m > MAX * MAX) {
    const ops: LineOp[] = [];
    for (const l of a) ops.push({ type: 'delete', oldIdx: 0 });
    for (const l of b) ops.push({ type: 'insert', newIdx: 0 });
    return ops;
  }
  const table: Uint32Array[] = [];
  for (let i = 0; i <= n; i++) table.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', oldIdx: i, newIdx: j });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: 'delete', oldIdx: i });
      i++;
    } else {
      ops.push({ type: 'insert', newIdx: j });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'delete', oldIdx: i++ });
  while (j < m) ops.push({ type: 'insert', newIdx: j++ });
  return ops;
}

// ---------------------------------------------------------------------------
// Word-level diff for inline highlighting
// ---------------------------------------------------------------------------

const WORD_RE = /\s+|[A-Za-z0-9_]+|./g;

function tokenizeWords(s: string): string[] {
  if (s === '') return [];
  return s.match(WORD_RE) ?? [s];
}

function wordDiff(a: string, b: string): { oldWords: DiffWord[]; newWords: DiffWord[] } {
  const at = tokenizeWords(a);
  const bt = tokenizeWords(b);
  const ops = lcsDiff(at, bt);
  const oldWords: DiffWord[] = [];
  const newWords: DiffWord[] = [];
  // Group consecutive non-equal ops so adjacent changes merge into one segment.
  let pendingOld: DiffWord[] = [];
  let pendingNew: DiffWord[] = [];
  const flush = () => {
    if (pendingOld.length) {
      oldWords.push({ text: pendingOld.map((w) => w.text).join(''), changed: true });
      pendingOld = [];
    }
    if (pendingNew.length) {
      newWords.push({ text: pendingNew.map((w) => w.text).join(''), changed: true });
      pendingNew = [];
    }
  };
  for (const op of ops) {
    if (op.type === 'equal') {
      flush();
      const t = at[op.oldIdx!];
      oldWords.push({ text: t, changed: false });
      newWords.push({ text: t, changed: false });
    } else if (op.type === 'delete') {
      pendingOld.push({ text: at[op.oldIdx!], changed: true });
    } else {
      pendingNew.push({ text: bt[op.newIdx!], changed: true });
    }
  }
  flush();
  return { oldWords, newWords };
}

// ---------------------------------------------------------------------------
// Hunk header formatting
// ---------------------------------------------------------------------------

function hunkHeader(aStart: number, aLen: number, bStart: number, bLen: number): string {
  const a = aLen === 1 ? `${aStart}` : `${aStart},${aLen}`;
  const b = bLen === 1 ? `${bStart}` : `${bStart},${bLen}`;
  return `@@ -${a} +${b} @@`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compute a render-ready diff between two texts.
 *
 * Unified mode (split=false): one DiffLine per output row — hunk headers,
 * context lines, '-' deletions and '+' additions, each carrying oldNo/newNo
 * where applicable and word-level `words` on changed lines.
 *
 * Split mode (split=true): paired del/add rows share the same hunk grouping;
 * context rows appear once with both numbers. Rows are ordered so a renderer
 * can place old on the left and new on the right for paired changes.
 */
export function computeDiff(oldText: string, newText: string, opts: DiffOptions): DiffLine[] {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  // Trailing empty element from trailing newline is not a real line.
  if (oldLines.length > 1 && oldLines[oldLines.length - 1] === '') oldLines.pop();
  if (newLines.length > 1 && newLines[newLines.length - 1] === '') newLines.pop();

  const ops = lcsDiff(oldLines, newLines);

  // Group ops into hunks separated by runs of equal lines (context of 3 kept,
  // longer equal runs split hunks and trim interior context).
  const CONTEXT = 3;
  type Hunk = { ops: LineOp[] };
  const hunks: Hunk[] = [];
  let current: LineOp[] = [];
  let equalRun = 0;
  const pushHunk = () => {
    if (current.length) hunks.push({ ops: current });
    current = [];
    equalRun = 0;
  };
  for (const op of ops) {
    if (op.type === 'equal') {
      equalRun++;
      if (equalRun > CONTEXT * 2) {
        // keep last CONTEXT as trailing context of this hunk, start new hunk
        const keep = current.splice(current.length - CONTEXT);
        pushHunk();
        current = keep;
        equalRun = CONTEXT;
      } else {
        current.push(op);
      }
    } else {
      equalRun = 0;
      current.push(op);
    }
  }
  pushHunk();

  // Trim leading/trailing context beyond CONTEXT (already capped) — nothing to do.

  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;

  // We need line numbers; recompute by walking ops with counters.
  const lineNoOf = (() => {
    let o = 0;
    let nn = 0;
    const map = new Map<LineOp, { old?: number; new?: number }>();
    for (const op of ops) {
      if (op.type === 'equal') {
        o++;
        nn++;
        map.set(op, { old: o, new: nn });
      } else if (op.type === 'delete') {
        o++;
        map.set(op, { old: o });
      } else {
        nn++;
        map.set(op, { new: nn });
      }
    }
    return map;
  })();

  for (const hunk of hunks) {
    // compute hunk header ranges
    let aStart = Infinity;
    let aLen = 0;
    let bStart = Infinity;
    let bLen = 0;
    for (const op of hunk.ops) {
      const nos = lineNoOf.get(op)!;
      if (nos.old !== undefined) {
        aStart = Math.min(aStart, nos.old);
        aLen++;
      }
      if (nos.new !== undefined) {
        bStart = Math.min(bStart, nos.new);
        bLen++;
      }
    }
    if (aStart === Infinity) aStart = Math.max(1, (lineNoOf.get(hunk.ops[0])!.new ?? 1));
    if (bStart === Infinity) bStart = Math.max(1, (lineNoOf.get(hunk.ops[0])!.old ?? 1));
    if (aLen === 0) aStart -= 1;
    if (bLen === 0) bStart -= 1;
    out.push({ kind: 'hunk', text: hunkHeader(aStart, aLen, bStart, bLen) });

    if (opts.split) {
      // Pair consecutive delete+insert runs for side-by-side rendering.
      let k = 0;
      while (k < hunk.ops.length) {
        const op = hunk.ops[k];
        if (op.type === 'equal') {
          const nos = lineNoOf.get(op)!;
          out.push({ kind: 'ctx', text: oldLines[op.oldIdx!], oldNo: nos.old, newNo: nos.new });
          k++;
        } else {
          // collect run of deletes then inserts
          const dels: LineOp[] = [];
          const ins: LineOp[] = [];
          while (k < hunk.ops.length && hunk.ops[k].type === 'delete') dels.push(hunk.ops[k++]);
          while (k < hunk.ops.length && hunk.ops[k].type === 'insert') ins.push(hunk.ops[k++]);
          const pairs = Math.max(dels.length, ins.length);
          for (let p = 0; p < pairs; p++) {
            const d = dels[p];
            const insOp = ins[p];
            if (d && insOp) {
              const wd = wordDiff(oldLines[d.oldIdx!], newLines[insOp.newIdx!]);
              out.push({ kind: 'del', text: oldLines[d.oldIdx!], oldNo: lineNoOf.get(d)!.old, words: wd.oldWords });
              out.push({ kind: 'add', text: newLines[insOp.newIdx!], newNo: lineNoOf.get(insOp)!.new, words: wd.newWords });
            } else if (d) {
              out.push({ kind: 'del', text: oldLines[d.oldIdx!], oldNo: lineNoOf.get(d)!.old });
            } else if (insOp) {
              out.push({ kind: 'add', text: newLines[insOp.newIdx!], newNo: lineNoOf.get(insOp)!.new });
            }
          }
        }
      }
    } else {
      for (const op of hunk.ops) {
        const nos = lineNoOf.get(op)!;
        if (op.type === 'equal') {
          out.push({ kind: 'ctx', text: oldLines[op.oldIdx!], oldNo: nos.old, newNo: nos.new });
        } else if (op.type === 'delete') {
          out.push({ kind: 'del', text: oldLines[op.oldIdx!], oldNo: nos.old });
        } else {
          out.push({ kind: 'add', text: newLines[op.newIdx!], newNo: nos.new });
        }
      }
    }
  }

  return out;
}
