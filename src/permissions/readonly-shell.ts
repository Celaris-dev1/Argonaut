/**
 * readonly-shell — commands that only look at the project, which need no question.
 *
 * Deliberately short and strict. Anything with an expansion, a redirection, an unknown
 * program or an option that can write or run something is left to the usual rules.
 */
import { parseShell } from './shell-parser.ts';

/** Expansions, redirections, subshells, background jobs, globs, assignments. */
const UNPLAIN = /[<>$`(){}*?[\]!#\\\n\r]|(^|[^&])&([^&]|$)|(^|[\s;|&])(~|\w+=|nohup\b)/;

const NO_FILES = new Set(['pwd', 'true', 'whoami', 'uname']);
/** Programs whose arguments are options or files. */
const ON_FILES = new Set(['ls', 'cat', 'head', 'tail', 'wc']);

const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'shortlog', 'describe']);
/** Git options that write a file, run a program or read outside the repository. */
const GIT_UNSAFE = ['--output', '--ext-diff', '--textconv', '--no-index', '--contents', '--open-files-in-pager'];
const GIT_BRANCH_READS = new Set(['-a', '-r', '-v', '-vv', '--list', '--show-current', '--all', '--remotes']);

/** Git accepts any unambiguous prefix of a long option, so compare both ways. */
function isUnsafeGitOption(arg: string): boolean {
  const name = arg.split('=')[0]!;
  return name.startsWith('--') && name.length > 2 && GIT_UNSAFE.some((o) => o.startsWith(name) || name.startsWith(o));
}

function readsOnly(argv: string[], readable: (path: string) => boolean): boolean {
  const [program, ...args] = argv;
  if (NO_FILES.has(program!)) return args.every((a) => /^-[a-zA-Z]+$/.test(a));
  if (ON_FILES.has(program!)) {
    return args.every((a) => (a.startsWith('-') ? !a.startsWith('--') || !a.includes('=') : readable(a)));
  }
  if (program !== 'git') return false;
  const [sub, ...rest] = args;
  if (sub === 'branch') return rest.every((a) => GIT_BRANCH_READS.has(a));
  if (!GIT_READS.has(sub ?? '')) return false;
  // `rev:path` names a file too.
  return rest.every((a) => (a.startsWith('-') ? !isUnsafeGitOption(a) : readable(a.slice(a.indexOf(':') + 1) || '.')));
}

/** Whether every part of a command line only reads files that `readable` accepts. */
export function isReadOnlyShell(command: string, readable: (path: string) => boolean): boolean {
  if (UNPLAIN.test(command)) return false;
  const parts = parseShell(command);
  return parts.length > 0 && parts.every((p) => p.env === undefined && readsOnly(p.argv, readable));
}
