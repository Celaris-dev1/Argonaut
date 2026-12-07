/**
 * diff.ts — unified/split inline diff computation with word-level highlighting.
 *
 * Pure, offline, dependency-free. Implements an LCS-based line diff, groups
 * changes into hunks with context, then refines each changed line pair with a
 * word-level diff for inline highlighting.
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
  /** Word-level segments for changed lines (del/add). */
  words?: DiffWord[];
}

export interface DiffOptions {
  split: boolean;
  width: number;
}

// ---------------------------------------------------------------------------
// LCS diff over generic token arrays
// ---------------------------------------------------------------------------

interface Op {
  type: 'equal' | 'delete' | 'insert';
  aIdx?: number;
  bIdx?: number;
}

/** The line at `idx`, or '' when the index is absent. */
function lineAt(lines: readonly string[], idx: number | undefined): string {
  return idx === undefined ? '' : (lines[idx] ?? '');
}

function lcsDiff(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const ops: Op[] = [];
  // Guard against pathological sizes.
  if (n * m > 4_000_000) {
    for (let i = 0; i < n; i++) ops.push({ type: 'delete', aIdx: i });
    for (let j = 0; j < m; j++) ops.push({ type: 'insert', bIdx: j });
    return ops;
  }
  // Suffix LCS lengths, flattened: cell(i, j) is the LCS of a[i..] and b[j..].
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  const cell = (i: number, j: number): number => table[i * width + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? cell(i + 1, j + 1) + 1 : Math.max(cell(i + 1, j), cell(i, j + 1));
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', aIdx: i, bIdx: j });
      i++;
      j++;
    } else if (cell(i + 1, j) >= cell(i, j + 1)) {
      ops.push({ type: 'delete', aIdx: i++ });
    } else {
      ops.push({ type: 'insert', bIdx: j++ });
    }
  }
  while (i < n) ops.push({ type: 'delete', aIdx: i++ });
  while (j < m) ops.push({ type: 'insert', bIdx: j++ });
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
  let pendingOld: string[] = [];
  let pendingNew: string[] = [];
  const flush = () => {
    if (pendingOld.length) {
      oldWords.push({ text: pendingOld.join(''), changed: true });
      pendingOld = [];
    }
    if (pendingNew.length) {
      newWords.push({ text: pendingNew.join(''), changed: true });
      pendingNew = [];
    }
  };
  for (const op of ops) {
    if (op.type === 'equal') {
      flush();
      const t = lineAt(at, op.aIdx);
      oldWords.push({ text: t, changed: false });
      newWords.push({ text: t, changed: false });
    } else if (op.type === 'delete') {
      pendingOld.push(lineAt(at, op.aIdx));
    } else {
      pendingNew.push(lineAt(bt, op.bIdx));
    }
  }
  flush();
  return { oldWords, newWords };
}

// ---------------------------------------------------------------------------
// Hunk header formatting
// ---------------------------------------------------------------------------

function hunkHeader(aStart: number, aLen: number, bStart: number, bLen: number): string {
  return `@@ -${aStart},${aLen} +${bStart},${bLen} @@`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compute a render-ready diff between two texts.
 *
 * Unified mode (split=false): hunk headers, context lines, '-' deletions and
 * '+' additions, each carrying oldNo/newNo where applicable. Paired
 * delete+insert lines get word-level `words` for inline highlighting.
 *
 * Split mode (split=true): paired del/add rows are emitted adjacently so a
 * renderer can place old on the left and new on the right; context rows carry
 * both line numbers.
 *
 * Identical inputs yield only context rows (no hunk headers).
 */
export function computeDiff(oldText: string, newText: string, opts: DiffOptions): DiffLine[] {
  const splitLines = (t: string): string[] => {
    if (t === '') return [];
    const lines = t.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  };
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const ops = lcsDiff(oldLines, newLines);
  const hasChange = ops.some((o) => o.type !== 'equal');
  if (!hasChange) {
    return ops.map((op) => ({
      kind: 'ctx' as const,
      text: lineAt(oldLines, op.aIdx),
      oldNo: op.aIdx! + 1,
      newNo: op.bIdx! + 1,
    }));
  }

  // Group ops into hunks; keep up to CONTEXT equal lines between changes.
  const CONTEXT = 3;
  const hunks: Op[][] = [];
  let current: Op[] = [];
  let equalRun = 0;
  for (const op of ops) {
    if (op.type === 'equal') {
      equalRun++;
      if (equalRun > CONTEXT * 2) {
        const keep = current.splice(current.length - CONTEXT);
        if (current.length) hunks.push(current);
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
  if (current.length) hunks.push(current);

  // Trim leading/trailing context runs to CONTEXT lines (standard unified diff).
  for (const hunk of hunks) {
    let lead = 0;
    while (lead < hunk.length && hunk[lead]?.type === 'equal') lead++;
    if (lead > CONTEXT) hunk.splice(0, lead - CONTEXT);
    let trail = 0;
    while (trail < hunk.length && hunk[hunk.length - 1 - trail]?.type === 'equal') trail++;
    if (trail > CONTEXT) hunk.splice(hunk.length - (trail - CONTEXT), trail - CONTEXT);
  }

  // Line numbers per op.
  const lineNoOf = (() => {
    let o = 0;
    let nn = 0;
    const map = new Map<Op, { old?: number; new?: number }>();
    for (const op of ops) {
      if (op.type === 'equal') {
        map.set(op, { old: ++o, new: ++nn });
      } else if (op.type === 'delete') {
        map.set(op, { old: ++o });
      } else {
        map.set(op, { new: ++nn });
      }
    }
    return map;
  })();

  const out: DiffLine[] = [];

  for (const hunk of hunks) {
    let aStart = Infinity;
    let aLen = 0;
    let bStart = Infinity;
    let bLen = 0;
    for (const op of hunk) {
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
    out.push({ kind: 'hunk', text: hunkHeader(aStart, aLen, bStart, bLen) });

    // Emit rows; pair consecutive delete/insert runs for word highlighting.
    let k = 0;
    while (k < hunk.length) {
      const op = hunk[k];
      if (!op) break;
      if (op.type === 'equal') {
        const nos = lineNoOf.get(op)!;
        out.push({ kind: 'ctx', text: lineAt(oldLines, op.aIdx), oldNo: nos.old, newNo: nos.new });
        k++;
        continue;
      }
      const dels: Op[] = [];
      const ins: Op[] = [];
      while (k < hunk.length && hunk[k]?.type === 'delete') dels.push(hunk[k++]!);
      while (k < hunk.length && hunk[k]?.type === 'insert') ins.push(hunk[k++]!);
      const pairs = Math.max(dels.length, ins.length);
      if (opts.split) {
        // Side-by-side: interleave each delete with its paired insert so a
        // renderer can place them on the same visual row.
        for (let p = 0; p < pairs; p++) {
          const d = dels[p];
          const insOp = ins[p];
          if (d && insOp) {
            const wd = wordDiff(lineAt(oldLines, d.aIdx), lineAt(newLines, insOp.bIdx));
            out.push({ kind: 'del', text: lineAt(oldLines, d.aIdx), oldNo: lineNoOf.get(d)!.old, words: wd.oldWords });
            out.push({ kind: 'add', text: lineAt(newLines, insOp.bIdx), newNo: lineNoOf.get(insOp)!.new, words: wd.newWords });
          } else if (d) {
            out.push({ kind: 'del', text: lineAt(oldLines, d.aIdx), oldNo: lineNoOf.get(d)!.old });
          } else if (insOp) {
            out.push({ kind: 'add', text: lineAt(newLines, insOp.bIdx), newNo: lineNoOf.get(insOp)!.new });
          }
        }
      } else {
        // Unified: all deletions first, then all additions (standard format).
        for (let p = 0; p < pairs; p++) {
          const d = dels[p];
          const insOp = ins[p];
          if (d && insOp) {
            const wd = wordDiff(lineAt(oldLines, d.aIdx), lineAt(newLines, insOp.bIdx));
            out.push({ kind: 'del', text: lineAt(oldLines, d.aIdx), oldNo: lineNoOf.get(d)!.old, words: wd.oldWords });
          } else if (d) {
            out.push({ kind: 'del', text: lineAt(oldLines, d.aIdx), oldNo: lineNoOf.get(d)!.old });
          }
        }
        for (let p = 0; p < pairs; p++) {
          const d = dels[p];
          const insOp = ins[p];
          if (d && insOp) {
            const wd = wordDiff(lineAt(oldLines, d.aIdx), lineAt(newLines, insOp.bIdx));
            out.push({ kind: 'add', text: lineAt(newLines, insOp.bIdx), newNo: lineNoOf.get(insOp)!.new, words: wd.newWords });
          } else if (insOp) {
            out.push({ kind: 'add', text: lineAt(newLines, insOp.bIdx), newNo: lineNoOf.get(insOp)!.new });
          }
        }
      }
    }
  }

  return out;
}
