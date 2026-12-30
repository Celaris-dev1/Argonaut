export interface Verdict {
  pass: boolean;
  /** Why not, in a few words. */
  note?: string;
}

export interface Context {
  /** The project the agent works in. */
  dir: string;
  /** Empty folder for the task's own files, out of the agent's sight. */
  scratch: string;
  /** The task's library as it was published, by folder name. */
  sources: string;
  env: Record<string, string>;
}

export interface Task {
  id: string;
  kind: 'fix' | 'build' | 'change' | 'investigate';
  prompt: string;
  /** Library to download first. */
  source?: string;
  /** Put the project in place, as the agent will find it. */
  setup(c: Context): Promise<void>;
  /** A correct solution, which proves that the task can be solved and that the check accepts it. */
  solve(c: Context): Promise<string | void>;
  /** Judge the result: by running the project, not by comparing it with the solution. */
  check(c: Context, reply: string): Promise<Verdict>;
}

export async function run(command: string[], c: Pick<Context, 'env'> & { cwd: string }, seconds = 90): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(command, { cwd: c.cwd, env: c.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }, seconds * 1000);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  return { code: late ? -1 : code, out: out + err + (late ? '\n(timed out)' : '') };
}

/** The last lines that say something, for a verdict's note. */
export const tail = (text: string, lines = 3): string => text.trim().split('\n').slice(-lines).join(' | ').slice(-300);
