import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ExternalEditor,
  ExternalEditorKey,
  EXTERNAL_EDITOR_KEYBINDS,
  editEditorBuffer,
  normalizeTrailingNewline,
  parseEditorCommand,
  resolveEditor,
  withFileArg,
  type SpawnFn,
  type SpawnOptions,
  type SuspendableTerm,
} from '../src/tui/extedit';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** A spawn fake that rewrites the temp file with `replacement`. */
function fakeSpawn(
  replacement: string | null,
  opts: { exitCode?: number; throw?: string; record?: Array<{ cmd: string[]; opts: SpawnOptions }> } = {},
): SpawnFn {
  return async (cmd, spawnOpts) => {
    opts.record?.push({ cmd, opts: spawnOpts });
    if (opts.throw !== undefined) throw new Error(opts.throw);
    const file = cmd[cmd.length - 1]!;
    if (replacement !== null) writeFileSync(file, replacement, 'utf8');
    return { exitCode: opts.exitCode ?? 0 };
  };
}

/** Records suspend/resume calls in order. */
function fakeTerm(log: string[]): SuspendableTerm & { entered: number; exited: number } {
  const term = {
    entered: 0,
    exited: 0,
    async enter() {
      term.entered++;
      log.push('enter');
    },
    async exit() {
      term.exited++;
      log.push('exit');
    },
  };
  return term;
}

/* ------------------------------------------------------------------ */
/* parseEditorCommand                                                  */
/* ------------------------------------------------------------------ */

describe('parseEditorCommand', () => {
  test('splits a simple command', () => {
    expect(parseEditorCommand('vim')).toEqual(['vim']);
    expect(parseEditorCommand('code --wait')).toEqual(['code', '--wait']);
  });

  test('collapses repeated whitespace', () => {
    expect(parseEditorCommand('  nano   -w  ')).toEqual(['nano', '-w']);
  });

  test('honours double quotes', () => {
    expect(parseEditorCommand('"/Applications/My Editor/bin/ed" -n')).toEqual([
      '/Applications/My Editor/bin/ed',
      '-n',
    ]);
  });

  test('honours single quotes', () => {
    expect(parseEditorCommand("'my editor' --flag")).toEqual(['my editor', '--flag']);
  });

  test('backslash escapes outside quotes', () => {
    expect(parseEditorCommand('my\\ editor -x')).toEqual(['my editor', '-x']);
  });

  test('backslash is literal inside single quotes', () => {
    expect(parseEditorCommand("'a\\b'")).toEqual(['a\\b']);
  });

  test('empty string yields no argv', () => {
    expect(parseEditorCommand('')).toEqual([]);
    expect(parseEditorCommand('   ')).toEqual([]);
  });

  test('quoted empty argument is preserved', () => {
    expect(parseEditorCommand('ed ""')).toEqual(['ed', '']);
  });

  test('trailing backslash is kept', () => {
    expect(parseEditorCommand('ed \\')).toEqual(['ed', '\\']);
  });
});

/* ------------------------------------------------------------------ */
/* resolveEditor                                                       */
/* ------------------------------------------------------------------ */

describe('resolveEditor', () => {
  test('prefers ARGONAUT_EDITOR', () => {
    expect(
      resolveEditor({ ARGONAUT_EDITOR: 'hx', VISUAL: 'nano', EDITOR: 'vi' }),
    ).toEqual(['hx']);
  });

  test('falls back to VISUAL then EDITOR', () => {
    expect(resolveEditor({ VISUAL: 'nano', EDITOR: 'vi' })).toEqual(['nano']);
    expect(resolveEditor({ EDITOR: 'vi' })).toEqual(['vi']);
  });

  test('skips blank values', () => {
    expect(resolveEditor({ ARGONAUT_EDITOR: '   ', EDITOR: 'emacs' })).toEqual(['emacs']);
  });

  test('defaults to vi when nothing is set', () => {
    expect(resolveEditor({})).toEqual(['vi']);
  });

  test('parses multi-word specs', () => {
    expect(resolveEditor({ EDITOR: 'code --wait' })).toEqual(['code', '--wait']);
  });
});

/* ------------------------------------------------------------------ */
/* withFileArg                                                         */
/* ------------------------------------------------------------------ */

describe('withFileArg', () => {
  test('appends the path by default', () => {
    expect(withFileArg(['vim'], '/tmp/x.md')).toEqual(['vim', '/tmp/x.md']);
  });

  test('substitutes {} in place', () => {
    expect(withFileArg(['ed', '{}', '-n'], '/tmp/x.md')).toEqual(['ed', '/tmp/x.md', '-n']);
  });

  test('substitutes %s in place', () => {
    expect(withFileArg(['ed', '%s'], '/tmp/x.md')).toEqual(['ed', '/tmp/x.md']);
  });

  test('does not mutate the input array', () => {
    const argv = ['vim'];
    withFileArg(argv, '/tmp/x.md');
    expect(argv).toEqual(['vim']);
  });
});

/* ------------------------------------------------------------------ */
/* normalizeTrailingNewline                                            */
/* ------------------------------------------------------------------ */

describe('normalizeTrailingNewline', () => {
  test('drops a single editor-added newline', () => {
    expect(normalizeTrailingNewline('hello', 'hello\n')).toBe('hello');
  });

  test('keeps an intentional blank line', () => {
    expect(normalizeTrailingNewline('hello', 'hello\n\n')).toBe('hello\n\n');
  });

  test('leaves text alone when the original ended with a newline', () => {
    expect(normalizeTrailingNewline('hello\n', 'hello\n')).toBe('hello\n');
  });

  test('passes through unrelated edits', () => {
    expect(normalizeTrailingNewline('hello', 'goodbye')).toBe('goodbye');
  });
});

/* ------------------------------------------------------------------ */
/* ExternalEditorKey                                                   */
/* ------------------------------------------------------------------ */

describe('ExternalEditorKey', () => {
  test('ctrl+g fires immediately', () => {
    const k = new ExternalEditorKey();
    expect(k.feed('ctrl+g')).toBe(true);
    expect(k.pending).toBe(false);
  });

  test('ctrl+x then e fires', () => {
    const k = new ExternalEditorKey();
    expect(k.feed('ctrl+x')).toBe(false);
    expect(k.pending).toBe(true);
    expect(k.feed('e')).toBe(true);
    expect(k.pending).toBe(false);
  });

  test('ctrl+x then shift+e fires', () => {
    const k = new ExternalEditorKey();
    k.feed('ctrl+x');
    expect(k.feed('shift+e')).toBe(true);
  });

  test('a different key after the leader disarms it', () => {
    const k = new ExternalEditorKey();
    k.feed('ctrl+x');
    expect(k.feed('u')).toBe(false);
    expect(k.pending).toBe(false);
    // the leader must not fire twice
    expect(k.feed('e')).toBe(false);
  });

  test('is case-insensitive', () => {
    const k = new ExternalEditorKey();
    k.feed('CTRL+X');
    expect(k.feed('E')).toBe(true);
  });

  test('reset clears the leader', () => {
    const k = new ExternalEditorKey();
    k.feed('ctrl+x');
    k.reset();
    expect(k.pending).toBe(false);
    expect(k.feed('e')).toBe(false);
  });

  test('exposes the documented key ids', () => {
    expect(EXTERNAL_EDITOR_KEYBINDS).toContain('ctrl+g');
    expect(EXTERNAL_EDITOR_KEYBINDS).toContain('ctrl+x e');
  });
});

/* ------------------------------------------------------------------ */
/* ExternalEditor.edit                                                 */
/* ------------------------------------------------------------------ */

describe('ExternalEditor.edit', () => {
  test('returns edited text and reports the change', async () => {
    const ed = new ExternalEditor({ editor: 'fake', spawn: fakeSpawn('new text') });
    const result = await ed.edit('old text');
    expect(result.text).toBe('new text');
    expect(result.changed).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  test('unchanged buffer reports changed:false', async () => {
    const ed = new ExternalEditor({ editor: 'fake', spawn: fakeSpawn('same') });
    const result = await ed.edit('same');
    expect(result.text).toBe('same');
    expect(result.changed).toBe(false);
    expect(result.cancelled).toBe(false);
  });

  test('editor-added trailing newline does not count as a change', async () => {
    const ed = new ExternalEditor({ editor: 'fake', spawn: fakeSpawn('same\n') });
    const result = await ed.edit('same');
    expect(result.text).toBe('same');
    expect(result.changed).toBe(false);
  });

  test('writes the current buffer to the temp file before spawning', async () => {
    let seen = '';
    const spawn: SpawnFn = async (cmd) => {
      seen = readFileSync(cmd[cmd.length - 1]!, 'utf8');
      return { exitCode: 0 };
    };
    const ed = new ExternalEditor({ editor: 'fake', spawn });
    await ed.edit('line one\nline two');
    expect(seen).toBe('line one\nline two');
  });

  test('passes the resolved editor argv plus the file path', async () => {
    const record: Array<{ cmd: string[]; opts: SpawnOptions }> = [];
    const ed = new ExternalEditor({
      editor: 'code --wait',
      spawn: fakeSpawn('x', { record }),
    });
    await ed.edit('x');
    expect(record).toHaveLength(1);
    expect(record[0]!.cmd[0]).toBe('code');
    expect(record[0]!.cmd[1]).toBe('--wait');
    expect(record[0]!.cmd[2]!.endsWith('input.md')).toBe(true);
    expect(record[0]!.opts.stdin).toBe('inherit');
    expect(record[0]!.opts.stdout).toBe('inherit');
  });

  test('uses the environment when no editor is given', async () => {
    const record: Array<{ cmd: string[]; opts: SpawnOptions }> = [];
    const ed = new ExternalEditor({
      env: { EDITOR: 'nano -w' },
      spawn: fakeSpawn('x', { record }),
    });
    await ed.edit('x');
    expect(record[0]!.cmd.slice(0, 2)).toEqual(['nano', '-w']);
  });

  test('non-zero exit is treated as a cancel and keeps the original text', async () => {
    const ed = new ExternalEditor({
      editor: 'fake',
      spawn: fakeSpawn('discard me', { exitCode: 1 }),
    });
    const result = await ed.edit('original');
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.text).toBe('original');
    expect(result.changed).toBe(false);
  });

  test('a spawn failure is reported, not thrown', async () => {
    const ed = new ExternalEditor({
      editor: 'nope',
      spawn: fakeSpawn(null, { throw: 'ENOENT: no such file' }),
    });
    const result = await ed.edit('original');
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(result.error).toContain('ENOENT');
    expect(result.text).toBe('original');
  });

  test('suspends the terminal before spawning and resumes after', async () => {
    const log: string[] = [];
    const term = fakeTerm(log);
    const spawn: SpawnFn = async () => {
      log.push('spawn');
      return { exitCode: 0 };
    };
    const ed = new ExternalEditor({ editor: 'fake', spawn, term });
    await ed.edit('x');
    expect(log).toEqual(['exit', 'spawn', 'enter']);
    expect(term.exited).toBe(1);
    expect(term.entered).toBe(1);
  });

  test('resumes the terminal even when the editor fails', async () => {
    const log: string[] = [];
    const term = fakeTerm(log);
    const ed = new ExternalEditor({
      editor: 'fake',
      spawn: fakeSpawn(null, { throw: 'boom' }),
      term,
    });
    await ed.edit('x');
    expect(log).toEqual(['exit', 'enter']);
    expect(term.entered).toBe(1);
  });

  test('works headless when no terminal is supplied', async () => {
    const ed = new ExternalEditor({ editor: 'fake', spawn: fakeSpawn('y') });
    const result = await ed.edit('x');
    expect(result.text).toBe('y');
  });

  test('cleans up the temp directory by default', async () => {
    let dir = '';
    const spawn: SpawnFn = async (cmd) => {
      dir = dirname(cmd[cmd.length - 1]!);
      return { exitCode: 0 };
    };
    const ed = new ExternalEditor({ editor: 'fake', spawn });
    await ed.edit('x');
    expect(dir).not.toBe('');
    expect(existsSync(dir)).toBe(false);
  });

  test('keepTemp leaves the directory in place', async () => {
    let dir = '';
    const spawn: SpawnFn = async (cmd) => {
      dir = dirname(cmd[cmd.length - 1]!);
      return { exitCode: 0 };
    };
    const ed = new ExternalEditor({ editor: 'fake', spawn, keepTemp: true });
    await ed.edit('x');
    expect(existsSync(dir)).toBe(true);
    // manual cleanup
    const { rmSync } = await import('node:fs');
    rmSync(dir, { recursive: true, force: true });
  });

  test('command() reflects the resolved editor', () => {
    expect(new ExternalEditor({ editor: 'hx -n' }).command()).toEqual(['hx', '-n']);
    expect(new ExternalEditor({ env: { EDITOR: 'ed' } }).command()).toEqual(['ed']);
    expect(new ExternalEditor({ env: {} }).command()).toEqual(['vi']);
  });

  test('an empty editor array falls back to the environment', () => {
    expect(new ExternalEditor({ editor: [], env: { EDITOR: 'ed' } }).command()).toEqual(['ed']);
  });
});

/* ------------------------------------------------------------------ */
/* editEditorBuffer                                                    */
/* ------------------------------------------------------------------ */

describe('editEditorBuffer', () => {
  function buffer(initial: string) {
    let value = initial;
    return {
      value: () => value,
      setValue: (s: string) => {
        value = s;
      },
      get: () => value,
    };
  }

  test('writes the edited text back into the buffer', async () => {
    const buf = buffer('draft');
    const result = await editEditorBuffer(buf, {
      editor: 'fake',
      spawn: fakeSpawn('final'),
    });
    expect(result.changed).toBe(true);
    expect(buf.get()).toBe('final');
  });

  test('leaves the buffer untouched on cancel', async () => {
    const buf = buffer('draft');
    const result = await editEditorBuffer(buf, {
      editor: 'fake',
      spawn: fakeSpawn('ignored', { exitCode: 2 }),
    });
    expect(result.cancelled).toBe(true);
    expect(buf.get()).toBe('draft');
  });

  test('leaves the buffer untouched when nothing changed', async () => {
    const buf = buffer('draft');
    const result = await editEditorBuffer(buf, {
      editor: 'fake',
      spawn: fakeSpawn('draft'),
    });
    expect(result.changed).toBe(false);
    expect(buf.get()).toBe('draft');
  });
});
