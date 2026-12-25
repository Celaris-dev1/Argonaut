/** Which commands may run without asking. */
import { expect, test } from 'bun:test';
import { isReadOnlyShell } from '../src/permissions/readonly-shell.ts';

const ok = (command: string): boolean => isReadOnlyShell(command, (p) => !p.startsWith('/') && !p.includes('..') && !p.includes('.env'));

test('plain looks', () => {
  for (const c of ['ls -la', 'pwd', 'cat a.txt', 'git status', 'git diff --stat', 'git log --oneline -5', 'git show HEAD:src/a.ts', 'ls && git status', 'cat a | head -5']) {
    expect([c, ok(c)]).toEqual([c, true]);
  }
});

test('anything that could write, run something else or read elsewhere asks', () => {
  for (const c of [
    'rm a', 'ls > out', 'cat $(evil)', 'cat `evil`', 'cat /etc/passwd', 'cat ../x', 'cat .env', 'ls & rm a', 'ls; rm a', 'ls\nrm a',
    'git diff --output=x', 'git diff --outp=x', 'git log --ext-diff', 'git branch -D main', 'git branch new', 'git push', 'git -c core.pager=evil log',
    'git show HEAD:.env', 'FOO=1 ls', 'find . -delete', 'cat $HOME/x', 'cat ~/x', 'sort -o x y', 'env', '',
  ]) {
    expect([c, ok(c)]).toEqual([c, false]);
  }
});
