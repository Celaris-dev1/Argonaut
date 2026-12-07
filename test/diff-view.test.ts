import { describe, expect, test } from 'bun:test';
import { computeDiff, type DiffLine } from '../src/tui/diff';

function kinds(lines: DiffLine[]): string {
  return lines.map((l) => l.kind[0]).join('');
}

function textOf(lines: DiffLine[], kind: DiffLine['kind']): string[] {
  return lines.filter((l) => l.kind === kind).map((l) => l.text);
}

describe('computeDiff — unified', () => {
  test('identical texts produce only context lines', () => {
    const d = computeDiff('a\nb\nc', 'a\nb\nc', { split: false, width: 80 });
    expect(d.every((l) => l.kind === 'ctx')).toBe(true);
    expect(textOf(d, 'ctx')).toEqual(['a', 'b', 'c']);
  });

  test('simple addition', () => {
    const d = computeDiff('a\nb', 'a\nb\nc', { split: false, width: 80 });
    expect(kinds(d)).toBe('hcc a'.replace(/ /g, ''));
    expect(textOf(d, 'add')).toEqual(['c']);
    const add = d.find((l) => l.kind === 'add')!;
    expect(add.newNo).toBe(3);
    expect(add.oldNo).toBeUndefined();
  });

  test('simple deletion', () => {
    const d = computeDiff('a\nb\nc', 'a\nc', { split: false, width: 80 });
    expect(textOf(d, 'del')).toEqual(['b']);
    const del = d.find((l) => l.kind === 'del')!;
    expect(del.oldNo).toBe(2);
    expect(del.newNo).toBeUndefined();
  });

  test('modification produces paired del+add with word-level highlighting', () => {
    const d = computeDiff('const x = 1;', 'const x = 2;', { split: false, width: 80 });
    const del = d.find((l) => l.kind === 'del')!;
    const add = d.find((l) => l.kind === 'add')!;
    expect(del.words).toBeDefined();
    expect(add.words).toBeDefined();
    // unchanged prefix 'const x = ' must be marked unchanged
    const unchangedDel = del.words!.filter((w) => !w.changed).map((w) => w.text).join('');
    const unchangedAdd = add.words!.filter((w) => !w.changed).map((w) => w.text).join('');
    expect(unchangedDel).toBe('const x = ;');
    expect(unchangedAdd).toBe('const x = ;');
    const changedAdd = add.words!.filter((w) => w.changed).map((w) => w.text).join('');
    expect(changedAdd).toBe('2');
    const changedDel = del.words!.filter((w) => w.changed).map((w) => w.text).join('');
    expect(changedDel).toBe('1');
  });

  test('hunk headers carry correct ranges', () => {
    const old = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].join('\n');
    const neu = ['1', '2', '3', '4', 'X', '6', '7', '8', '9', '10'].join('\n');
    const d = computeDiff(old, neu, { split: false, width: 80 });
    const hunks = d.filter((l) => l.kind === 'hunk');
    expect(hunks.length).toBe(1);
    // 3 lines of context on each side of the change at line 5 of 10.
    expect(hunks[0]!.text).toBe('@@ -2,7 +2,7 @@');
  });

  test('separated changes produce multiple hunks', () => {
    const old = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'].join('\n');
    const neu = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l'].join('\n');
    const d = computeDiff(old, neu, { split: false, width: 80 });
    const hunks = d.filter((l) => l.kind === 'hunk');
    expect(hunks.length).toBe(2);
  });

  test('empty old text means all additions', () => {
    const d = computeDiff('', 'one\ntwo', { split: false, width: 80 });
    expect(textOf(d, 'add')).toEqual(['one', 'two']);
    expect(d.filter((l) => l.kind === 'del').length).toBe(0);
  });

  test('empty new text means all deletions', () => {
    const d = computeDiff('one\ntwo', '', { split: false, width: 80 });
    expect(textOf(d, 'del')).toEqual(['one', 'two']);
    expect(d.filter((l) => l.kind === 'add').length).toBe(0);
  });
});

describe('computeDiff — split', () => {
  test('paired modification emits del immediately followed by add', () => {
    const d = computeDiff('old line', 'new line', { split: true, width: 80 });
    const delIdx = d.findIndex((l) => l.kind === 'del');
    const addIdx = d.findIndex((l) => l.kind === 'add');
    expect(delIdx).toBeGreaterThanOrEqual(0);
    expect(addIdx).toBe(delIdx + 1);
    expect(d[delIdx]!.text).toBe('old line');
    expect(d[addIdx]!.text).toBe('new line');
  });

  test('split keeps word-level highlighting on paired rows', () => {
    const d = computeDiff('foo bar', 'foo baz', { split: true, width: 80 });
    const del = d.find((l) => l.kind === 'del')!;
    const add = d.find((l) => l.kind === 'add')!;
    expect(del.words!.some((w) => w.changed && w.text === 'bar')).toBe(true);
    expect(add.words!.some((w) => w.changed && w.text === 'baz')).toBe(true);
    expect(del.words!.some((w) => !w.changed && w.text === 'foo')).toBe(true);
  });

  test('split context rows carry both numbers', () => {
    const d = computeDiff('a\nb\nc', 'a\nB\nc', { split: true, width: 80 });
    const ctx = d.filter((l) => l.kind === 'ctx');
    expect(ctx.length).toBe(2);
    expect(ctx[0]!.oldNo).toBe(1);
    expect(ctx[0]!.newNo).toBe(1);
    expect(ctx[1]!.oldNo).toBe(3);
    expect(ctx[1]!.newNo).toBe(3);
  });

  test('split pure insertion has add without preceding del', () => {
    const d = computeDiff('a', 'a\nb', { split: true, width: 80 });
    expect(textOf(d, 'add')).toEqual(['b']);
    expect(d.filter((l) => l.kind === 'del').length).toBe(0);
  });
});

describe('computeDiff — edge cases', () => {
  test('insertion at start keeps correct line numbers', () => {
    const d = computeDiff('a\nb', 'x\na\nb', { split: false, width: 80 });
    const add = d.find((l) => l.kind === 'add')!;
    expect(add.text).toBe('x');
    expect(add.newNo).toBe(1);
    const ctx = d.filter((l) => l.kind === 'ctx');
    expect(ctx[0]!.oldNo).toBe(1);
    expect(ctx[0]!.newNo).toBe(2);
  });

  test('unequal delete/insert runs pair as many as possible', () => {
    const d = computeDiff('a\nb\nc\nd', 'a\nX\nY\nZ\nd', { split: true, width: 80 });
    const dels = d.filter((l) => l.kind === 'del');
    const adds = d.filter((l) => l.kind === 'add');
    expect(dels.map((l) => l.text)).toEqual(['b', 'c']);
    expect(adds.map((l) => l.text)).toEqual(['X', 'Y', 'Z']);
    // first two pairs carry word-level info, the extra add does not
    expect(dels[0]!.words).toBeDefined();
    expect(adds[0]!.words).toBeDefined();
    expect(adds[2]!.words).toBeUndefined();
  });

  test('identical inputs return only context rows with both numbers', () => {
    const d = computeDiff('x\ny', 'x\ny', { split: false, width: 80 });
    expect(d.every((l) => l.kind === 'ctx')).toBe(true);
    expect(d.map((l) => [l.oldNo, l.newNo])).toEqual([[1, 1], [2, 2]]);
  });

  test('both empty yields empty diff', () => {
    expect(computeDiff('', '', { split: false, width: 80 })).toEqual([]);
  });

  test('trailing newline is not treated as an extra line', () => {
    const d = computeDiff('a\nb\n', 'a\nb\n', { split: false, width: 80 });
    expect(d.map((l) => l.text)).toEqual(['a', 'b']);
  });
});

describe('computeDiff — unified vs split ordering', () => {
  test('unified groups all deletions before additions', () => {
    const d = computeDiff('a\nb\nc', 'a\nX\nY', { split: false, width: 80 });
    const seq = d.filter((l) => l.kind !== 'hunk').map((l) => l.kind[0]).join('');
    expect(seq).toBe('cdd aa'.replace(/ /g, ''));
  });

  test('split interleaves paired deletions and additions', () => {
    const d = computeDiff('a\nb\nc', 'a\nX\nY', { split: true, width: 80 });
    const seq = d.filter((l) => l.kind !== 'hunk').map((l) => l.kind[0]).join('');
    expect(seq).toBe('cdad a'.replace(/ /g, ''));
  });
});

describe('golden snapshots', () => {
  test('unified golden', () => {
    const old = 'function greet(name) {\n  return "Hello, " + name;\n}\n';
    const neu = 'function greet(name) {\n  return `Hello, ${name}!`;\n}\n';
    const d = computeDiff(old, neu, { split: false, width: 80 });
    const rendered = d
      .map((l) => {
        const prefix = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'hunk' ? '@' : ' ';
        return `${prefix} ${l.text}`;
      })
      .join('\n');
    expect(rendered).toBe(
      [
        '@ @@ -1,3 +1,3 @@',
        '  function greet(name) {',
        '-   return "Hello, " + name;',
        '+   return `Hello, ${name}!`;',
        '  }',
      ].join('\n'),
    );
  });

  test('split golden', () => {
    const d = computeDiff('alpha\nbeta', 'alpha\ndelta', { split: true, width: 80 });
    const rendered = d
      .map((l) => {
        if (l.kind === 'hunk') return `@ ${l.text}`;
        const left = l.kind === 'del' || l.kind === 'ctx' ? l.text : '';
        const right = l.kind === 'add' ? l.text : '';
        const num = l.oldNo ?? l.newNo ?? '';
        return `${num}|${left}|${right}`;
      })
      .join('\n');
    expect(rendered).toBe(
      ['@ @@ -1,2 +1,2 @@', '1|alpha|', '2|beta|', '2||delta'].join('\n'),
    );
  });

  test('word-level segments reconstruct the original line exactly', () => {
    const old = 'the quick brown fox jumps over the lazy dog';
    const neu = 'the quick red fox leaps over the sleepy dog';
    const d = computeDiff(old, neu, { split: false, width: 80 });
    for (const l of d) {
      if (l.kind === 'del' || l.kind === 'add') {
        expect(l.words!.map((w) => w.text).join('')).toBe(l.text);
      }
    }
    expect(textOf(d, 'del')[0]).toBe(old);
    expect(textOf(d, 'add')[0]).toBe(neu);
  });
});
