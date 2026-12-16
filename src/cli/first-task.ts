/**
 * First-task menu: shown once, on the first interactive run (no login needed),
 * before the TUI opens. One keystroke picks a real first task instead of
 * landing on an empty prompt. Typing anything else is their first prompt;
 * Enter skips. Never shown again (marker file), never for existing installs
 * (a sessions db means they have already run something), never headless.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolvePaths } from '../lib/paths.ts';

export type FirstTaskPick = '1' | '2' | '3' | 'own' | 'skip';

const PROJECT_MARKERS = [
  '.git', 'package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml',
  'requirements.txt', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json',
  'deno.json', 'bun.lockb', 'Makefile', 'CMakeLists.txt',
];

/** A directory worth explaining/debugging: project markers or real files. */
export function isProjectDir(cwd: string): boolean {
  try {
    const entries = readdirSync(cwd);
    if (entries.some((e) => PROJECT_MARKERS.includes(e))) return true;
    return entries.filter((e) => !e.startsWith('.')).length >= 3;
  } catch {
    return false;
  }
}

export function firstTaskMenu(project: boolean): string {
  const items = project
    ? ['  1  Explain this codebase', '  2  Find a bug in this project', '  3  Build something small for me']
    : ['  1  Build a small web app', '  2  Write a script that automates something', '  3  Explain what you can do'];
  return [
    "You're in. Free no login: Qwen 10M/day, Astra 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day — /login = Scout 20M/10M/20M.",
    '',
    'Pick a first task — or just type your own:',
    ...items,
    '',
    '1/2/3, Enter to skip: ',
  ].join('\n');
}

const NEXT_ACTIONS =
  'End with 2-3 numbered next actions I can reply to with just the number (e.g. "1 fix it, 2 add tests, 3 keep going").';

/** The prompt a menu pick sends. `buildWhat` answers "What should I build?". */
export function firstTaskPrompt(
  pick: FirstTaskPick,
  project: boolean,
  ownText = '',
  buildWhat = '',
): string | undefined {
  if (pick === 'skip') return undefined;
  if (pick === 'own') return ownText.trim() || undefined;
  if (project) {
    if (pick === '1')
      return `Explain this codebase: what it does, its structure, entry points, and how the main pieces fit together. Read-only — do not edit any files. Be concrete with file names. ${NEXT_ACTIONS}`;
    if (pick === '2')
      return `Find one real bug or likely failure in this project. Read-only — do not edit any files. Show the file and line, why it breaks, and the smallest fix. If you find nothing real, say so and name the riskiest area instead. ${NEXT_ACTIONS}`;
    const what = buildWhat.trim();
    return what
      ? `Build this for me in the current directory, small and working: ${what}. Run it or test it to prove it works. ${NEXT_ACTIONS}`
      : undefined;
  }
  if (pick === '1')
    return `Build a small, polished web app in the current directory — pick something fun and useful, single folder, no build step unless needed. Run it to prove it works and tell me how to open it. ${NEXT_ACTIONS}`;
  if (pick === '2')
    return `Write a small script in the current directory that automates something genuinely useful for a developer, and run it once to prove it works. ${NEXT_ACTIONS}`;
  return `Explain what you can do as a coding agent in this terminal: concrete examples, not marketing. ${NEXT_ACTIONS}`;
}

export interface FirstTaskIO {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  /** Read one line of input. Injectable for tests. */
  readLine?: () => Promise<string>;
}

function defaultReadLine(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: string) => {
      if (done) return;
      done = true;
      rl.close();
      resolve(v);
    };
    rl.once('line', finish);
    rl.once('close', () => finish(''));
  });
}

/**
 * Show the menu if this install has never run Argonaut, and return the
 * initial prompt to submit in the TUI (undefined = open normally).
 * Any failure opens the TUI normally — onboarding must never block the app.
 */
export async function maybeFirstTask(io: FirstTaskIO): Promise<string | undefined> {
  try {
    const env = io.env ?? process.env;
    if (env.ARGONAUT_NO_FIRST_TASK === '1') return undefined;
    const paths = resolvePaths(env);
    const marker = join(paths.data, 'first-task.json');
    if (existsSync(marker)) return undefined;
    // Existing install (sessions db already there): they have run before.
    if (existsSync(paths.db)) {
      mkdirSync(paths.data, { recursive: true });
      writeFileSync(marker, JSON.stringify({ pick: 'existing-install', at: Date.now() }));
      return undefined;
    }

    const out = io.out ?? ((s: string) => process.stdout.write(s));
    const readLine = io.readLine ?? defaultReadLine;
    const project = isProjectDir(io.cwd);

    out(firstTaskMenu(project));
    const answer = (await readLine()).trim();

    let pick: FirstTaskPick;
    let prompt: string | undefined;
    if (answer === '' || answer === '\x1b') {
      pick = 'skip';
    } else if (answer === '1' || answer === '2' || answer === '3') {
      pick = answer;
      let buildWhat = '';
      if (project && pick === '3') {
        out('What should I build? ');
        buildWhat = await readLine();
        if (!buildWhat.trim()) pick = 'skip';
      }
      prompt = firstTaskPrompt(pick, project, '', buildWhat);
    } else {
      pick = 'own';
      prompt = firstTaskPrompt('own', project, answer);
    }

    mkdirSync(paths.data, { recursive: true });
    writeFileSync(marker, JSON.stringify({ pick, project, at: Date.now() }));
    return prompt;
  } catch {
    return undefined;
  }
}
