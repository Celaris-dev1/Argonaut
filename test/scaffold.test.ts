import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  EXIT,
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

async function runMain(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    out: (s) => (out += s),
    err: (s) => (err += s),
    env,
    cwd: ROOT,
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
    expect(pkg.scripts.test).toBe('bun test');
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

  test('no command exits with usage code', async () => {
    const r = await runMain([], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain('no command');
  });

  test('wave-1 stubs exit 1 with a "not in wave 1" message', async () => {
    for (const cmd of ['mcp', 'update', 'uninstall']) {
      const r = await runMain([cmd], { HOME: '/home/t' });
      expect(r.code).toBe(EXIT.error);
      expect(r.err).toContain('not in wave 1');
    }
  });

  test('an unrecognised command exits 1', async () => {
    const r = await runMain(['frobnicate'], { HOME: '/home/t' });
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain('not in wave 1');
  });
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
