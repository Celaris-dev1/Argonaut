import { expect, test } from 'bun:test';
import { gitBash, shellSpec } from '../src/lib/shell.ts';

const only = (...files: string[]) => (path: string) => files.includes(path);

test("Windows uses Git's bash, wherever Git is, and never the one of WSL", () => {
  const usual = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const env = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  expect(gitBash('C:\\Program Files\\Git\\cmd\\git.exe', {}, only(usual))).toBe(usual);
  expect(gitBash('D:\\Tools\\Git\\mingw64\\bin\\git.exe', env, only('D:\\Tools\\Git\\bin\\bash.exe'))).toBe('D:\\Tools\\Git\\bin\\bash.exe');
  expect(gitBash(null, env, only(usual))).toBe(usual);
  expect(gitBash(null, env, only('C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'))).toContain('Programs');
  expect(gitBash('C:\\Windows\\System32\\git.exe', env, only('C:\\Windows\\System32\\bash.exe'))).toBeUndefined();
});

test('commands run in bash on every system that has it', () => {
  expect(Bun.spawnSync([shellSpec().file, ...shellSpec().args, 'x=a,b; echo "${x/,/-}"']).stdout.toString().trim()).toBe('a-b');
});
