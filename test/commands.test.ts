import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expandCommand, loadCommands, type CustomCommand } from '../src/core/commands';

let root: string;
let home: string;
let savedEnv: NodeJS.ProcessEnv;

async function put(rel: string, content: string): Promise<void> {
  const full = join(root, rel);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content, 'utf8');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-cmd-'));
  home = await mkdtemp(join(tmpdir(), 'argo-home-'));
  savedEnv = { ...process.env };
  process.env.ARGONAUT_CONFIG_DIR = join(home, 'argonaut');
  process.env.HOME = home;
});

afterEach(async () => {
  process.env = savedEnv;
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('loadCommands', () => {
  test('returns empty list when no command dirs exist', async () => {
    expect(await loadCommands(root)).toEqual([]);
  });

  test('parses frontmatter and body', async () => {
    await put(
      '.argonaut/commands/review.md',
      [
        '---',
        'description: Review a diff',
        'agent: reviewer',
        'model: anthropic/claude-sonnet-4',
        'subagent: true',
        'argument-hint: <path>',
        'allowed-tools:',
        '  - read',
        '  - grep',
        '---',
        'Review $ARGUMENTS carefully.',
      ].join('\n'),
    );

    const cmds = await loadCommands(root);
    expect(cmds).toHaveLength(1);
    const cmd = cmds[0]!;
    expect(cmd.name).toBe('review');
    expect(cmd.description).toBe('Review a diff');
    expect(cmd.agent).toBe('reviewer');
    expect(cmd.model).toBe('anthropic/claude-sonnet-4');
    expect(cmd.subagent).toBe(true);
    expect(cmd.argumentHint).toBe('<path>');
    expect(cmd.allowedTools).toEqual(['read', 'grep']);
    expect(cmd.body).toBe('Review $ARGUMENTS carefully.');
  });

  test('nests directories into namespaced names', async () => {
    await put('.argonaut/commands/team/review.md', 'body');
    await put('.argonaut/commands/team/deep/audit.md', 'body');
    await put('.argonaut/commands/top.md', 'body');

    const names = (await loadCommands(root)).map((c) => c.name);
    expect(names).toEqual(['team/deep/audit', 'team/review', 'top']);
  });

  test('project commands shadow user commands with the same name', async () => {
    await put('.argonaut/commands/deploy.md', 'project version');
    const userDir = join(home, 'argonaut', 'commands');
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, 'deploy.md'), 'user version', 'utf8');
    await writeFile(join(userDir, 'global.md'), 'user only', 'utf8');

    const cmds = await loadCommands(root);
    expect(cmds.map((c) => c.name)).toEqual(['deploy', 'global']);
    expect(cmds.find((c) => c.name === 'deploy')!.body).toBe('project version');
  });

  test('ignores non-markdown files and dot directories', async () => {
    await put('.argonaut/commands/keep.md', 'x');
    await put('.argonaut/commands/notes.txt', 'x');
    await put('.argonaut/commands/.hidden/skip.md', 'x');

    expect((await loadCommands(root)).map((c) => c.name)).toEqual(['keep']);
  });

  test('file without frontmatter uses filename and full body', async () => {
    await put('.argonaut/commands/plain.md', 'just text\n');
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.name).toBe('plain');
    expect(cmd.body).toBe('just text');
    expect(cmd.description).toBeUndefined();
  });

  test('frontmatter name overrides the filename', async () => {
    await put('.argonaut/commands/file-name.md', '---\nname: real-name\n---\nbody');
    expect((await loadCommands(root))[0]!.name).toBe('real-name');
  });

  test('tolerates a UTF-8 BOM before the frontmatter fence', async () => {
    await put('.argonaut/commands/bom.md', '\uFEFF---\ndescription: has bom\n---\nbody');
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.description).toBe('has bom');
    expect(cmd.body).toBe('body');
  });

  test('accepts camelCase and spaced frontmatter keys', async () => {
    await put(
      '.argonaut/commands/keys.md',
      ['---', 'argumentHint: <x>', 'allowedTools: read grep', '---', 'body'].join('\n'),
    );
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.argumentHint).toBe('<x>');
    expect(cmd.allowedTools).toEqual(['read', 'grep']);
  });

  test('parses space-separated allowed-tools and on/off booleans', async () => {
    await put(
      '.argonaut/commands/tools.md',
      ['---', 'allowed-tools: read grep bash', 'subagent: on', '---', 'body'].join('\n'),
    );
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.allowedTools).toEqual(['read', 'grep', 'bash']);
    expect(cmd.subagent).toBe(true);
  });

  test('parses inline array allowed-tools', async () => {
    await put('.argonaut/commands/arr.md', '---\nallowed-tools: [read, "grep"]\n---\nbody');
    expect((await loadCommands(root))[0]!.allowedTools).toEqual(['read', 'grep']);
  });

  test('handles CRLF line endings in frontmatter', async () => {
    await put('.argonaut/commands/crlf.md', '---\r\ndescription: win\r\n---\r\nbody line');
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.description).toBe('win');
    expect(cmd.body).toBe('body line');
  });

  test('reads commands from the ~/.claude compat directory', async () => {
    delete process.env.ARGONAUT_CONFIG_DIR;
    const claudeDir = join(home, '.claude', 'commands');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, 'compat.md'), 'compat body', 'utf8');
    const names = (await loadCommands(root)).map((c) => c.name);
    expect(names).toContain('compat');
  });

  test('explicit ARGONAUT_CONFIG_DIR suppresses ~/.claude compat', async () => {
    const claudeDir = join(home, '.claude', 'commands');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, 'compat.md'), 'compat body', 'utf8');
    expect((await loadCommands(root)).map((c) => c.name)).not.toContain('compat');
  });

  test('sanitizes whitespace in directory and file names', async () => {
    await put('.argonaut/commands/my team/code review.md', 'body');
    expect((await loadCommands(root))[0]!.name).toBe('my-team/code-review');
  });

  test('project .claude commands are discovered too', async () => {
    await put('.claude/commands/legacy.md', 'legacy body');
    const [cmd] = (await loadCommands(root)) as [CustomCommand];
    expect(cmd.name).toBe('legacy');
    expect(cmd.body).toBe('legacy body');
  });
});

describe('expandCommand', () => {
  const base = (body: string, extra: Partial<CustomCommand> = {}): CustomCommand => ({
    name: 'x',
    body,
    ...extra,
  });

  test('substitutes $ARGUMENTS with joined args', async () => {
    const out = await expandCommand(base('run $ARGUMENTS now'), ['a', 'b'], root);
    expect(out).toBe('run a b now');
  });

  test('substitutes positional $1 and $2', async () => {
    const out = await expandCommand(base('$1 -> $2'), ['one', 'two'], root);
    expect(out).toBe('one -> two');
  });

  test('missing positional args become empty strings', async () => {
    expect(await expandCommand(base('[$1][$3]'), ['only'], root)).toBe('[only][]');
  });

  test('named placeholders resolve from key=value args', async () => {
    const out = await expandCommand(base('file=$file line=$line'), ['file=a.ts', 'line=9'], root);
    expect(out).toBe('file=a.ts line=9');
  });

  test('named placeholders resolve positionally via argument-hint', async () => {
    const cmd = base('file=$file', { argumentHint: '<file>' });
    expect(await expandCommand(cmd, ['src/a.ts'], root)).toBe('file=src/a.ts');
  });

  test('unknown $name tokens are preserved', async () => {
    expect(await expandCommand(base('echo $HOME $nope'), [], root)).toBe('echo $HOME $nope');
  });

  test('inlines @file contents', async () => {
    await put('docs/note.md', 'INCLUDED');
    const out = await expandCommand(base('see @docs/note.md please'), [], root);
    expect(out).toBe('see INCLUDED please');
  });

  test('leaves missing @file references untouched', async () => {
    expect(await expandCommand(base('see @nope.md'), [], root)).toBe('see @nope.md');
  });

  test('runs inline shell commands in cwd', async () => {
    await put('marker.txt', 'shell-output');
    const out = await expandCommand(base('got !`cat marker.txt`'), [], root);
    expect(out).toBe('got shell-output');
  });

  test('shell failure yields captured output rather than throwing', async () => {
    const out = await expandCommand(base('x !`exit 3` y'), [], root);
    expect(out).toBe('x  y');
  });

  test('placeholders expand before shell execution', async () => {
    await put('a.txt', 'AAA');
    const out = await expandCommand(base('!`cat $1`'), ['a.txt'], root);
    expect(out).toBe('AAA');
  });

  test('multiple shell commands all expand', async () => {
    await put('a.txt', 'one');
    await put('b.txt', 'two');
    const out = await expandCommand(base('!`cat a.txt`/!`cat b.txt`'), [], root);
    expect(out).toBe('one/two');
  });

  test('$ARGUMENTS does not swallow a following word', async () => {
    const out = await expandCommand(base('$ARGUMENTSsuffix'), ['x'], root);
    expect(out).toBe('$ARGUMENTSsuffix');
  });

  test('@file reference tolerates trailing punctuation', async () => {
    await put('note.txt', 'BODY');
    expect(await expandCommand(base('see @note.txt.'), [], root)).toBe('see BODY.');
    expect(await expandCommand(base('(@note.txt)'), [], root)).toBe('(BODY)');
  });

  test('does not treat email addresses as file includes', async () => {
    expect(await expandCommand(base('mail user@example.com now'), [], root)).toBe('mail user@example.com now');
  });

  test('includes resolve before shell expansion (documented order)', async () => {
    await put('cmd.txt', 'echo hi');
    const out = await expandCommand(base('!`@cmd.txt`'), [], root);
    expect(out).toBe('hi');
  });

  test('named args from argument-hint with bracket syntax', async () => {
    const cmd = base('$target', { argumentHint: '[target]' });
    expect(await expandCommand(cmd, ['dist'], root)).toBe('dist');
  });

  test('explicit key=value overrides positional hint binding', async () => {
    const cmd = base('$file', { argumentHint: '<file>' });
    expect(await expandCommand(cmd, ['file=explicit.ts', 'positional.ts'], root)).toBe('explicit.ts');
  });

  test('shell output trailing newline is trimmed', async () => {
    await put('nl.txt', 'line\n');
    const out = await expandCommand(base('!`cat nl.txt`'), [], root);
    expect(out).toBe('line');
  });

  test('empty body expands to empty string', async () => {
    expect(await expandCommand(base(''), [], root)).toBe('');
  });
});
