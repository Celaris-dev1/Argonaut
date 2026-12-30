/** `argonaut trust` — review and approve the powerful parts of a project's settings. */
import { createInterface } from 'node:readline/promises';
import { configHome, loadConfig } from '../config/loader.ts';
import { DECLINED, saveTrust } from '../config/trust.ts';
import type { Untrusted } from '../config/trust.ts';
import type { CliIO } from './mcp.ts';

export type Ask = (question: string) => Promise<string>;

async function askTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function show(io: CliIO, pending: Untrusted[]): void {
  io.out('Settings that come with this project want to:\n');
  for (const u of pending) io.out(`\n${u.path}\n${u.items.map((i) => `  ${i}\n`).join('')}`);
  io.out('\n');
}

async function review(io: CliIO, pending: Untrusted[], ask: Ask): Promise<boolean> {
  show(io, pending);
  const yes = /^y(es)?$/i.test((await ask('Allow this? [y/N] ')).trim());
  await saveTrust(
    configHome(io.env),
    pending.map((u) => ({ path: u.path, hash: yes ? u.hash : DECLINED + u.hash })),
  );
  return yes;
}

export async function trustMain(argv: string[], io: CliIO, ask: Ask = askTerminal): Promise<number> {
  const { untrusted = [] } = await loadConfig({ cwd: io.cwd, env: io.env, enforceTrust: true });
  if (untrusted.length === 0) {
    io.out('Nothing to approve here.\n');
    return 0;
  }
  if (argv.includes('--yes')) {
    show(io, untrusted);
    await saveTrust(configHome(io.env), untrusted);
    io.out('Approved.\n');
    return 0;
  }
  const yes = await review(io, untrusted, ask);
  io.out(yes ? 'Approved.\n' : 'Not approved. These settings stay ignored.\n');
  return yes ? 0 : 1;
}

/** Before an interactive session: ask once about settings that have not been decided on. */
export async function askBeforeSession(io: CliIO, ask: Ask = askTerminal): Promise<void> {
  const { untrusted = [] } = await loadConfig({ cwd: io.cwd, env: io.env, enforceTrust: true });
  const undecided = untrusted.filter((u) => !u.declined);
  if (undecided.length > 0) await review(io, undecided, ask);
}
