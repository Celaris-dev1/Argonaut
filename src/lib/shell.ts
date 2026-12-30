/**
 * The one shell that runs commands: for the shell tool, background jobs, hooks and goal checks.
 *
 * Models write bash, hooks are written for it, and the permission rules read commands as bash. So
 * Windows uses the bash that comes with Git, and PowerShell only where there is none.
 */
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export interface Shell {
  file: string;
  /** Arguments that go before the command. */
  args: string[];
  /** What to call it when talking to the model. */
  name: 'bash' | 'sh' | 'PowerShell';
}

let found: Shell | undefined;

export function shellSpec(): Shell {
  return (found ??= process.platform === 'win32' ? windowsShell() : unixShell());
}

function unixShell(): Shell {
  // Not the login shell, which may not be POSIX (fish).
  const bash = Bun.which('bash');
  return bash ? { file: bash, args: ['-c'], name: 'bash' } : { file: 'sh', args: ['-c'], name: 'sh' };
}

function windowsShell(): Shell {
  const bash = gitBash(Bun.which('git'), process.env, existsSync);
  if (bash) return { file: bash, args: ['-c'], name: 'bash' };
  return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'], name: 'PowerShell' };
}

/**
 * Git for Windows' bash. Not simply the `bash` on the PATH: that is often the one in System32,
 * which runs commands inside WSL, where paths and programs are different.
 */
export function gitBash(git: string | null, env: NodeJS.ProcessEnv, exists: (path: string) => boolean): string | undefined {
  const roots: string[] = [];
  // `<root>\cmd\git.exe`, `<root>\bin\git.exe` or `<root>\mingw64\bin\git.exe`.
  if (git) for (let dir = win32.dirname(git), i = 0; i < 3; i++) roots.push((dir = win32.dirname(dir)));
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs')]) {
    if (base) roots.push(win32.join(base, 'Git'));
  }
  return roots.map((root) => win32.join(root, 'bin', 'bash.exe')).find(exists);
}
