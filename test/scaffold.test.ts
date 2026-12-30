import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  EXIT,
  VERSION,
  fallbackParseArgs,
  formatPaths,
  main,
  debugPaths,
} from '../src/cli';
import type { ArgoPaths } from '../src/lib/paths';

const ROOT = resolve(import.meta.dir, '..');

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

interface Captured {
  out: string;
  err: string;
  code: number;
}

async function runMain(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  io: Partial<Parameters<typeof main>[1]> = {},
): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    out: (s) => (out += s),
    err: (s) => (err += s),
    env,
    cwd: ROOT,
    ...io,
  });
  return { out, err, code };
}

const SAMPLE_PATHS: ArgoPaths = {
  data: '/x/data',
  config: '/x/config',
  cache: '/x/cache',
  log: '/x/log',
  db: '/x/data/argonaut.db',
};

/* ------------------------------------------------------------------ */
/* project skeleton                                                    */
/* ------------------------------------------------------------------ */

describe('project skeleton', () => {
  test('package.json is ESM, bun-targeted and dependency-free at runtime', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.type).toBe('module');
    expect(pkg.dependencies).toEqual({});
    expect(pkg.bin.argonaut).toBe('./src/cli.ts');
    expect(pkg.scripts.test).toBe('bun test --parallel');
  });

  test('tsconfig is strict and includes src + test', () => {
    const raw = readFileSync(join(ROOT, 'tsconfig.json'), 'utf8');
    // strip // comments so JSON.parse succeeds
    const json = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    expect(json.compilerOptions.strict).toBe(true);
    expect(json.compilerOptions.noEmit).toBe(true);
    expect(json.include).toContain('src');
    expect(json.include).toContain('test');
  });

  test('ripgrep vendor directory exists', () => {
    expect(existsSync(join(ROOT, 'vendor/ripgrep'))).toBe(true);
  });

  test('fixtures README documents the fixture layout', () => {
    const readme = readFileSync(join(ROOT, 'fixtures/README.md'), 'utf8');
    expect(readme).toContain('Fixtures');
    expect(readme).toContain('makeFixtureRepo');
  });
});

/* ------------------------------------------------------------------ */
/* wave-2 fixtures                                                     */
/* ------------------------------------------------------------------ */

describe('wave-2 fixtures', () => {
  test('math-bug fixture has a deterministic one-line bug', () => {
    const src = readFileSync(
      join(ROOT, 'fixtures/wave2/math-bug/src/math.ts'),
      'utf8',
    );
    expect(src).toContain('return a * b;');
    expect(src).not.toContain('return a + b;');
  });

  test('math-bug fixture has a failing test that pins the correct behaviour', () => {
    const t = readFileSync(
      join(ROOT, 'fixtures/wave2/math-bug/test/math.test.ts'),
      'utf8',
    );
    expect(t).toContain('add(2, 3)).toBe(5)');
  });

  test('notes fixture ships a .gitignore that excludes ignored/ and *.log', () => {
    // The fixture's own .gitignore would make git ignore any ignored/ or *.log
    // files placed in the tree, so walker tests create those paths in a copy.
    const root = join(ROOT, 'fixtures/wave2/notes');
    expect(existsSync(join(root, '.gitignore'))).toBe(true);
    expect(existsSync(join(root, 'docs/guide.md'))).toBe(true);
    const gi = readFileSync(join(root, '.gitignore'), 'utf8');
    expect(gi).toContain('ignored/');
    expect(gi).toContain('*.log');
  });
});

/* ------------------------------------------------------------------ */
/* formatPaths                                                         */
/* ------------------------------------------------------------------ */

describe('formatPaths', () => {
  test('prints every field when no field is requested', () => {
    const text = formatPaths(SAMPLE_PATHS);
    expect(text).toContain('data:   /x/data');
    expect(text).toContain('config: /x/config');
    expect(text).toContain('cache:  /x/cache');
    expect(text).toContain('log:    /x/log');
    expect(text).toContain('db:     /x/data/argonaut.db');
  });

  test('prints a single bare value when a field is requested', () => {
    expect(formatPaths(SAMPLE_PATHS, 'db')).toBe('/x/data/argonaut.db');
    expect(formatPaths(SAMPLE_PATHS, 'config')).toBe('/x/config');
  });

  test('throws on an unknown field', () => {
    expect(() => formatPaths(SAMPLE_PATHS, 'nope')).toThrow(/unknown path key/);
  });
});

/* ------------------------------------------------------------------ */
/* debug paths                                                         */
/* ------------------------------------------------------------------ */

describe('debug paths', () => {
  test('prints all paths and exits 0', async () => {
    let out = '';
    const code = await debugPaths([], { HOME: '/home/t' } as NodeJS.ProcessEnv, (s) => (out += s));
    expect(code).toBe(EXIT.ok);
    expect(out).toContain('data:');
    expect(out).toContain('db:');
  });

  test('prints a single field bare', async () => {
    let out = '';
    const code = await debugPaths(['db'], { HOME: '/home/t' } as NodeJS.ProcessEnv, (s) => (out += s));
    expect(code).toBe(EXIT.ok);
    expect(out.trim().endsWith('argonaut.db')).toBe(true);
    expect(out.trim().split('\n')).toHaveLength(1);
  });

  test('reports an unknown field with usage exit code', async () => {
    let err = '';
    const code = await debugPaths(['bogus'], { HOME: '/home/t' } as NodeJS.ProcessEnv, () => {}, (s) => (err += s));
    expect(code).toBe(EXIT.usage);
    expect(err).toContain('unknown path key');
  });
});

/* ------------------------------------------------------------------ */
/* dispatch table                                                      */
/* ------------------------------------------------------------------ */

describe('main dispatch', () => {
  test('debug paths routes to the path printer', async () => {
    const r = await runMain(['debug', 'paths'], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('data:');
  });

  test('debug paths <field> prints only that field', async () => {
    const r = await runMain(['debug', 'paths', 'cache'], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out.trim().split('\n')).toHaveLength(1);
    expect(r.out).toContain('cache');
  });

  test('unknown debug target exits with usage code', async () => {
    const r = await runMain(['debug', 'wat'], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain('unknown debug target');
  });

  test('wave-1 stubs exit 1 with a "not implemented" message', async () => {
    for (const cmd of ['update', 'uninstall']) {
      const r = await runMain([cmd], { HOME: '/home/t' });
      expect(r.code).toBe(EXIT.error);
      expect(r.err).toContain('not implemented');
    }
  });

  test('an unrecognised command exits 1', async () => {
    const r = await runMain(['frobnicate'], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('not implemented');
  });
});

/* ------------------------------------------------------------------ */
/* help / version routing (wave-2 fix)                                 */
/* ------------------------------------------------------------------ */

describe('help and version', () => {
  test('--help prints usage and exits 0', async () => {
    const r = await runMain(['--help']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('Usage:');
    expect(r.out).toContain('argonaut');
    expect(r.out).toContain('--version');
  });

  test('-h behaves like --help', async () => {
    const r = await runMain(['-h']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('Usage:');
  });

  test('--version prints the version and exits 0', async () => {
    const r = await runMain(['--version']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out.trim()).toBe(VERSION);
  });

  test('-V behaves like --version', async () => {
    const r = await runMain(['-V']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out.trim()).toBe(VERSION);
  });

  test('help/version work even when combined with other flags', async () => {
    const r = await runMain(['--model', 'x', '--help']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('Usage:');
  });

  test('VERSION matches package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});

/* ------------------------------------------------------------------ */
/* TUI routing (wave 2)                                                */
/* ------------------------------------------------------------------ */

describe('tui routing', () => {
  test('bare `argonaut` routes to openTui', async () => {
    let called: { cwd: string; argv: string[] } | undefined;
    const r = await runMain([], { HOME: '/home/t' }, {
      tui: async (opts) => {
        called = opts;
        return 7;
      },
    });
    expect(r.code).toBe(7);
    expect(called?.cwd).toBe(ROOT);
    expect(called?.argv).toEqual([]);
  });

  test('`argonaut tui` routes to openTui', async () => {
    let called = false;
    const r = await runMain(['tui'], { HOME: '/home/t' }, {
      tui: async () => {
        called = true;
        return 0;
      },
    });
    expect(r.code).toBe(EXIT.ok);
    expect(called).toBe(true);
  });

  test('bare invocation without a TTY fails gracefully', () => {
    // Run the real entry in a subprocess: other suites mock the TUI modules
    // process-wide, and this must see the genuine no-TTY behaviour.
    const p = Bun.spawnSync([process.execPath, 'run', join(ROOT, 'src/cli.ts')], {
      cwd: ROOT,
      env: { ...process.env, HOME: '/nonexistent-home-for-test' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(EXIT.error);
    expect(p.stderr.toString()).toContain('tui');
  });

  test('`-p` still routes to headless run, not the TUI', async () => {
    const r = await runMain(['-p', 'hi'], { HOME: '/home/t', ARGONAUT_BASE_URL: 'http://127.0.0.1:9' }); // anon lane: dead endpoint fails fast, no live network in tests
    // headless-run module exists in wave 1; it may fail on missing provider
    // auth in the test env, but it must not be reported as "tui".
    expect(r.err).not.toContain('tui:');
    expect([EXIT.ok, EXIT.error, EXIT.usage, EXIT.denied]).toContain(r.code as 0 | 1 | 2 | 3);
  }, 20000); // anon retries against the dead endpoint take ~7s
});

/* ------------------------------------------------------------------ */
/* fallback argv parser                                                */
/* ------------------------------------------------------------------ */

describe('fallbackParseArgs', () => {
  test('parses -p prompt', () => {
    const a = fallbackParseArgs(['-p', 'hello world']);
    expect(a.flags.print).toBe(true);
    expect(a.prompt).toBe('hello world');
  });

  test('parses run subcommand with prompt', () => {
    const a = fallbackParseArgs(['run', 'do the thing']);
    expect(a.command).toBe('run');
    expect(a.prompt).toBe('do the thing');
  });

  test('parses value flags', () => {
    const a = fallbackParseArgs(['--model', 'anthropic/x', '--agent', 'build', '--mode', 'plan']);
    expect(a.flags.model).toBe('anthropic/x');
    expect(a.flags.agent).toBe('build');
    expect(a.flags.mode).toBe('plan');
  });

  test('parses output-format and validates it', () => {
    expect(fallbackParseArgs(['--output-format', 'json']).flags.outputFormat).toBe('json');
    expect(fallbackParseArgs(['--output-format', 'bogus']).flags.outputFormat).toBeUndefined();
  });

  test('parses boolean flags', () => {
    const a = fallbackParseArgs(['--bare', '--verbose', '-c']);
    expect(a.flags.bare).toBe(true);
    expect(a.flags.verbose).toBe(true);
    expect(a.flags.continueSession).toBe(true);
  });

  test('parses help and version flags', () => {
    expect(fallbackParseArgs(['--help']).flags.help).toBe(true);
    expect(fallbackParseArgs(['-h']).flags.help).toBe(true);
    expect(fallbackParseArgs(['--version']).flags.version).toBe(true);
    expect(fallbackParseArgs(['-V']).flags.version).toBe(true);
  });

  test('does not consume a following flag as a value', () => {
    const a = fallbackParseArgs(['--model', '--bare']);
    expect(a.flags.model).toBeUndefined();
    expect(a.flags.bare).toBe(true);
  });

  test('resume takes a value', () => {
    const a = fallbackParseArgs(['-r', 'ses_123']);
    expect(a.flags.resume).toBe('ses_123');
  });
});

/* ------------------------------------------------------------------ */
/* exit codes                                                          */
/* ------------------------------------------------------------------ */

describe('exit codes', () => {
  test('match contract §8', () => {
    expect(EXIT.ok).toBe(0);
    expect(EXIT.error).toBe(1);
    expect(EXIT.usage).toBe(2);
    expect(EXIT.denied).toBe(3);
    expect(EXIT.interrupted).toBe(143);
  });
});

describe('no first-run login gate (free without login)', () => {
  const argo = async () => 'argo/qwen4-35b-a3b-abliterated';

  test('interactive first run opens the TUI signed out, no login first', async () => {
    const order: string[] = [];
    const r = await runMain([], {}, {
      interactive: true,
      effectiveModel: argo,
      signedIn: async () => false,
      login: async () => { order.push('login'); return 0; },
      tui: async () => { order.push('tui'); return 0; },
    });
    expect(r.code).toBe(EXIT.ok);
    expect(order).toEqual(['tui']);
    expect(r.out).not.toContain('free Argo account');
  });

  test('even a failing login seam is never invoked signed out', async () => {
    let tuiOpened = false;
    const r = await runMain([], {}, {
      interactive: true,
      effectiveModel: argo,
      signedIn: async () => false,
      login: async () => 1,
      tui: async () => { tuiOpened = true; return 0; },
    });
    expect(r.code).toBe(EXIT.ok);
    expect(tuiOpened).toBe(true);
    expect(r.err).not.toContain('Sign-in is required');
  });

  test('signed in, BYO model, and non-interactive runs also skip login', async () => {
    for (const io of [
      { interactive: true, effectiveModel: argo, signedIn: async () => true },
      { interactive: true, effectiveModel: async () => 'anthropic/claude', signedIn: async () => false },
      { interactive: true, effectiveModel: async () => undefined, signedIn: async () => false },
      { interactive: false, effectiveModel: argo, signedIn: async () => false },
    ]) {
      let loginCalled = false;
      const r = await runMain([], {}, {
        ...io,
        login: async () => { loginCalled = true; return 0; },
        tui: async () => 0,
      });
      expect(r.code).toBe(EXIT.ok);
      expect(loginCalled).toBe(false);
    }
  });
});
