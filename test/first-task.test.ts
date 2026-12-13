import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  firstTaskMenu,
  firstTaskPrompt,
  isProjectDir,
  maybeFirstTask,
} from '../src/cli/first-task.ts';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'argonaut-ft-'));
}

function envFor(home: string): NodeJS.ProcessEnv {
  return { HOME: home, ARGO_HOME: join(home, 'argo') };
}

describe('first-task menu', () => {
  test('project menu offers explain / bug / build', () => {
    const menu = firstTaskMenu(true);
    expect(menu).toContain('Explain this codebase');
    expect(menu).toContain('Find a bug');
    expect(menu).toContain('Build something small');
  });

  test('empty-dir menu is never a dead end', () => {
    const menu = firstTaskMenu(false);
    expect(menu).toContain('Build a small web app');
    expect(menu).not.toContain('Explain this codebase');
  });

  test('isProjectDir detects markers and real files', () => {
    const proj = tmp();
    writeFileSync(join(proj, 'package.json'), '{}');
    expect(isProjectDir(proj)).toBe(true);
    expect(isProjectDir(tmp())).toBe(false);
  });

  test('prompts are read-only for explain/bug and end with next actions', () => {
    expect(firstTaskPrompt('1', true)).toContain('Read-only');
    expect(firstTaskPrompt('2', true)).toContain('file and line');
    expect(firstTaskPrompt('1', true)).toContain('numbered next actions');
    expect(firstTaskPrompt('3', true, '', 'a pomodoro timer')).toContain('pomodoro');
    expect(firstTaskPrompt('3', true)).toBeUndefined();
    expect(firstTaskPrompt('skip', true)).toBeUndefined();
    expect(firstTaskPrompt('own', true, '  fix my tests ')).toBe('fix my tests');
  });

  test('shows once, returns pick prompt, writes marker', async () => {
    const home = tmp();
    const proj = tmp();
    writeFileSync(join(proj, 'package.json'), '{}');
    let shown = '';
    const prompt = await maybeFirstTask({
      cwd: proj,
      env: envFor(home),
      out: (s) => (shown += s),
      readLine: async () => '2',
    });
    expect(shown).toContain('Find a bug');
    expect(prompt).toContain('real bug');
    const marker = join(home, 'argo', 'data', 'first-task.json');
    expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(readFileSync(marker, 'utf8')).pick).toBe('2');

    // Second run: silent, no prompt.
    let shown2 = '';
    const again = await maybeFirstTask({
      cwd: proj,
      env: envFor(home),
      out: (s) => (shown2 += s),
      readLine: async () => '1',
    });
    expect(again).toBeUndefined();
    expect(shown2).toBe('');
  });

  test('build pick asks what, own text passes through, enter skips', async () => {
    const proj = tmp();
    writeFileSync(join(proj, 'package.json'), '{}');

    const answers = ['3', 'a snake game'];
    const built = await maybeFirstTask({
      cwd: proj,
      env: envFor(tmp()),
      out: () => {},
      readLine: async () => answers.shift() ?? '',
    });
    expect(built).toContain('snake game');

    const own = await maybeFirstTask({
      cwd: proj,
      env: envFor(tmp()),
      out: () => {},
      readLine: async () => 'refactor the parser',
    });
    expect(own).toBe('refactor the parser');

    const skipped = await maybeFirstTask({
      cwd: proj,
      env: envFor(tmp()),
      out: () => {},
      readLine: async () => '',
    });
    expect(skipped).toBeUndefined();
  });

  test('existing install (db present) never sees the menu', async () => {
    const home = tmp();
    mkdirSync(join(home, 'argo', 'data'), { recursive: true });
    writeFileSync(join(home, 'argo', 'data', 'argonaut.db'), 'x');
    let shown = '';
    const prompt = await maybeFirstTask({
      cwd: tmp(),
      env: envFor(home),
      out: (s) => (shown += s),
      readLine: async () => '1',
    });
    expect(prompt).toBeUndefined();
    expect(shown).toBe('');
  });
});
