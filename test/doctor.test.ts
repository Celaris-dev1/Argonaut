import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { doctor } from '../src/cli/doctor';

/**
 * Minimal structural stand-in for the loader's `LoadedConfig`. The doctor module
 * only reads `config` and `invalidKeys`, so we build those directly and stay
 * independent of the config-loader module (which is owned elsewhere).
 */
type LoadedConfig = Parameters<typeof doctor>[0];

function makeCfg(overrides: {
  config?: Record<string, unknown>;
  invalidKeys?: Array<{ path: string; key: string; reason: string }>;
}): LoadedConfig {
  return {
    config: (overrides.config ?? {}) as any,
    layers: [],
    invalidKeys: overrides.invalidKeys ?? [],
  } as LoadedConfig;
}

function byCheck(checks: Array<{ check: string; ok: boolean; detail?: string }>, name: string) {
  const found = checks.find((c) => c.check === name);
  if (!found) throw new Error(`missing check "${name}" in ${checks.map((c) => c.check).join(',')}`);
  return found;
}

const ENV_KEYS = [
  // A ripgrep installed on this machine must not count.
  'PATH',
  'HOME',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_OPENAI_API_KEY',
  'ARGO_VENDOR_DIR',
];

let savedEnv: Record<string, string | undefined>;
let tmpDirs: string[] = [];

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  tmpDirs = [];
});

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Point the doctor at a temp vendor dir containing (or not) a ripgrep binary. */
function useVendorDir(withRipgrep: boolean, executable = true): string {
  const dir = mkTmp('argo-vendor-');
  process.env.ARGO_VENDOR_DIR = dir;
  if (withRipgrep) {
    const binDir = path.join(dir, 'ripgrep', `${process.platform}-${process.arch}`);
    mkdirSync(binDir, { recursive: true });
    const bin = path.join(binDir, process.platform === 'win32' ? 'rg.exe' : 'rg');
    writeFileSync(bin, '#!/bin/sh\necho rg\n');
    if (process.platform !== 'win32') chmodSync(bin, executable ? 0o755 : 0o644);
  }
  return dir;
}

describe('doctor', () => {
  test('returns the four contract checks in order', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({}));
    expect(checks.map((c) => c.check)).toEqual([
      'config.keys',
      'providers.credentials',
      'mcp.servers',
      'vendor.ripgrep',
    ]);
    for (const c of checks) {
      expect(typeof c.ok).toBe('boolean');
    }
  });

  test('never throws on a totally empty config', async () => {
    useVendorDir(true);
    await expect(doctor(makeCfg({}))).resolves.toBeDefined();
  });

  /* ---------------------------------------------------------------- */
  /* config.keys                                                       */
  /* ---------------------------------------------------------------- */

  test('config.keys passes when there are no invalid keys', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ invalidKeys: [] }));
    const check = byCheck(checks, 'config.keys');
    expect(check.ok).toBe(true);
  });

  test('config.keys fails and lists every rejected key', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        invalidKeys: [
          { path: '/home/u/.config/argonaut/settings.jsonc', key: 'modle', reason: 'unknown key' },
          { path: '/repo/.argonaut/settings.jsonc', key: 'permissions.rules[0].effect', reason: 'expected allow|ask|deny' },
        ],
      }),
    );
    const check = byCheck(checks, 'config.keys');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('2 rejected config keys');
    expect(check.detail).toContain('modle');
    expect(check.detail).toContain('unknown key');
    expect(check.detail).toContain('permissions.rules[0].effect');
    expect(check.detail).toContain('expected allow|ask|deny');
  });

  test('config.keys tolerates a missing invalidKeys array', async () => {
    useVendorDir(true);
    const cfg = { config: {}, layers: [] } as unknown as LoadedConfig;
    const checks = await doctor(cfg);
    expect(byCheck(checks, 'config.keys').ok).toBe(true);
  });

  /* ---------------------------------------------------------------- */
  /* providers.credentials                                             */
  /* ---------------------------------------------------------------- */

  test('credentials pass when config apiKey is present', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { anthropic: { type: 'anthropic', apiKey: 'sk-ant-xxx' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('anthropic');
  });

  test('credentials pass via environment variable', async () => {
    useVendorDir(true);
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env';
    const checks = await doctor(
      makeCfg({ config: { providers: { anthropic: { type: 'anthropic' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('google accepts any one of its alternative env vars', async () => {
    useVendorDir(true);
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'g-key';
    const checks = await doctor(
      makeCfg({ config: { providers: { google: { type: 'google' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('bedrock requires both AWS env vars', async () => {
    useVendorDir(true);
    process.env.AWS_ACCESS_KEY_ID = 'id';
    const checks = await doctor(
      makeCfg({ config: { providers: { bedrock: { type: 'bedrock' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('AWS_SECRET_ACCESS_KEY');
  });

  test('credentials fail when the env var is missing', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { anthropic: { type: 'anthropic' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('ANTHROPIC_API_KEY');
  });

  test('credentials resolve {env:VAR} placeholders', async () => {
    useVendorDir(true);
    process.env.OPENAI_API_KEY = 'sk-openai';
    const checks = await doctor(
      makeCfg({ config: { providers: { openai: { type: 'openai', apiKey: '{env:OPENAI_API_KEY}' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('credentials fail when an {env:VAR} placeholder is unresolved', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { openai: { type: 'openai', apiKey: '{env:OPENAI_API_KEY}' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('did not resolve');
  });

  test('credentials resolve {file:path} placeholders', async () => {
    useVendorDir(true);
    const dir = mkTmp('argo-secret-');
    const secretFile = path.join(dir, 'key.txt');
    writeFileSync(secretFile, 'sk-from-file\n');
    const checks = await doctor(
      makeCfg({ config: { providers: { openai: { type: 'openai', apiKey: `{file:${secretFile}}` } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('credentials fail when a {file:path} placeholder points nowhere', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { openai: { type: 'openai', apiKey: '{file:/nope/missing.txt}' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(false);
  });

  test('local providers need no credentials', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { ollama: { type: 'ollama', baseURL: 'http://localhost:11434' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('a localhost baseURL satisfies a cloud provider type', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { proxy: { type: 'openai', baseURL: 'http://127.0.0.1:8080/v1' } } } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('reports every provider missing credentials, not just the first', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          providers: {
            anthropic: { type: 'anthropic' },
            openai: { type: 'openai' },
          },
        },
      }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('anthropic');
    expect(check.detail).toContain('openai');
    expect(check.detail).toContain('ANTHROPIC_API_KEY');
    expect(check.detail).toContain('OPENAI_API_KEY');
  });

  test('a fresh install passes: Argo is used and needs no key', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: {} }));
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('Argo');
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  test('a saved Argo model passes without a key', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: { model: 'argo/gpt-6.3-astra' } }));
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('no key needed');
  });

  test('a custom provider whose name starts with argo still needs settings', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: { providers: { 'argo-custom': {} } } }));
    expect(byCheck(checks, 'providers.credentials').ok).toBe(false);
  });

  test('no providers configured but env credentials present is a pass', async () => {
    useVendorDir(true);
    process.env.OPENROUTER_API_KEY = 'sk-or';
    const checks = await doctor(makeCfg({ config: {} }));
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('flags a default model whose provider has no credentials', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          model: 'google/gemini-2.5-pro',
          providers: { anthropic: { type: 'anthropic', apiKey: 'sk-ant' } },
        },
      }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('default model');
    expect(check.detail).toContain('google/gemini-2.5-pro');
  });

  test('default model provider is checked even with no providers declared', async () => {
    useVendorDir(true);
    process.env.OPENROUTER_API_KEY = 'sk-or';
    const checks = await doctor(
      makeCfg({ config: { model: 'google/gemini-2.5-pro' } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('default model');
    expect(check.detail).toContain('google/gemini-2.5-pro');
  });

  test('default model provider passes when its own env var is set', async () => {
    useVendorDir(true);
    process.env.GEMINI_API_KEY = 'g-key';
    const checks = await doctor(
      makeCfg({ config: { model: 'google/gemini-2.5-pro' } }),
    );
    expect(byCheck(checks, 'providers.credentials').ok).toBe(true);
  });

  test('a provider named after a prototype key does not crash', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { constructor: { type: 'constructor' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('constructor');
  });

  test('providers that are not an object are reported', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: { providers: ['anthropic'] } }));
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('providers must be an object');
  });

  test('unknown provider type without apiKey or baseURL fails', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { providers: { mystery: { type: 'mystery' } } } }),
    );
    const check = byCheck(checks, 'providers.credentials');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('unknown provider type');
  });

  /* ---------------------------------------------------------------- */
  /* mcp.servers                                                       */
  /* ---------------------------------------------------------------- */

  test('mcp.servers passes when absent', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: {} }));
    expect(byCheck(checks, 'mcp.servers').ok).toBe(true);
  });

  test('mcp.servers passes for a valid stdio server', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          mcp: {
            servers: {
              fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: { HOME: '/tmp' }, timeoutMs: 5000 },
            },
          },
        },
      }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('not connected in wave 1');
  });

  test('mcp.servers passes for a valid http server', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { mcp: { servers: { remote: { url: 'https://mcp.example.com/sse' } } } } }),
    );
    expect(byCheck(checks, 'mcp.servers').ok).toBe(true);
  });

  test('mcp.servers fails when a server has neither command nor url', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { mcp: { servers: { broken: { args: ['x'] } } } } }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('broken');
    expect(check.detail).toContain('missing command or url');
  });

  test('mcp.servers fails on a malformed url', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { mcp: { servers: { bad: { url: 'not a url' } } } } }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('not a valid URL');
  });

  test('mcp.servers rejects non-http(s) url protocols', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({ config: { mcp: { servers: { weird: { url: 'ftp://example.com/x' } } } } }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('not http(s)');
  });

  test('mcp.servers validates args, env, timeoutMs and enabled types', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          mcp: {
            servers: {
              messy: {
                command: 'node',
                args: 'not-an-array',
                env: { A: 1 },
                timeoutMs: -5,
                enabled: 'yes',
              },
            },
          },
        },
      }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('args must be an array of strings');
    expect(check.detail).toContain('env must contain only string values');
    expect(check.detail).toContain('timeoutMs must be a positive number');
    expect(check.detail).toContain('enabled must be a boolean');
  });

  test('mcp.servers fails when the servers map is not an object', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: { mcp: { servers: ['a', 'b'] } } }));
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('must be an object');
  });

  test('mcp that is not an object is reported', async () => {
    useVendorDir(true);
    const checks = await doctor(makeCfg({ config: { mcp: 'nope' } }));
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('mcp must be an object');
  });

  test('mcp.servers reports every broken server', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          mcp: {
            servers: {
              one: {},
              two: { url: '::bad::' },
            },
          },
        },
      }),
    );
    const check = byCheck(checks, 'mcp.servers');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('one');
    expect(check.detail).toContain('two');
  });

  /* ---------------------------------------------------------------- */
  /* vendor.ripgrep                                                    */
  /* ---------------------------------------------------------------- */

  test('vendor.ripgrep passes when the platform binary exists', async () => {
    const dir = useVendorDir(true);
    const checks = await doctor(makeCfg({}));
    const check = byCheck(checks, 'vendor.ripgrep');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain(dir);
  });

  test('vendor.ripgrep fails when no binary is present', async () => {
    const dir = useVendorDir(false);
    const checks = await doctor(makeCfg({}));
    const check = byCheck(checks, 'vendor.ripgrep');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('no ripgrep binary found');
    expect(check.detail).toContain(dir);
  });

  test('vendor.ripgrep fails when the binary is not executable', async () => {
    if (process.platform === 'win32') return; // exec bit is meaningless on Windows
    useVendorDir(true, false);
    const checks = await doctor(makeCfg({}));
    const check = byCheck(checks, 'vendor.ripgrep');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('not executable');
  });

  test('vendor.ripgrep finds a binary in a nested layout', async () => {
    const dir = mkTmp('argo-vendor-nested-');
    process.env.ARGO_VENDOR_DIR = dir;
    const nested = path.join(dir, 'rg-x86_64-unknown-linux-musl', 'bin');
    mkdirSync(nested, { recursive: true });
    const bin = path.join(nested, process.platform === 'win32' ? 'rg.exe' : 'rg');
    writeFileSync(bin, '#!/bin/sh\n');
    if (process.platform !== 'win32') chmodSync(bin, 0o755);

    const checks = await doctor(makeCfg({}));
    const check = byCheck(checks, 'vendor.ripgrep');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain(bin);
  });

  test('vendor.ripgrep fails when the vendor dir does not exist', async () => {
    process.env.ARGO_VENDOR_DIR = path.join(tmpdir(), 'argo-does-not-exist-xyz');
    const checks = await doctor(makeCfg({}));
    expect(byCheck(checks, 'vendor.ripgrep').ok).toBe(false);
  });

  /* ---------------------------------------------------------------- */
  /* aggregate                                                         */
  /* ---------------------------------------------------------------- */

  test('a fully broken environment reports all four checks as failing', async () => {
    useVendorDir(false);
    const checks = await doctor(
      makeCfg({
        invalidKeys: [{ path: '/cfg', key: 'bogus', reason: 'unknown key' }],
        config: {
          providers: { anthropic: { type: 'anthropic' } },
          mcp: { servers: { broken: {} } },
        },
      }),
    );
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.ok === false)).toBe(true);
  });

  test('a fully healthy environment reports all four checks as passing', async () => {
    useVendorDir(true);
    const checks = await doctor(
      makeCfg({
        config: {
          providers: { anthropic: { type: 'anthropic', apiKey: 'sk-ant' } },
          mcp: { servers: { fs: { command: 'npx', args: ['-y', 'server'] } } },
        },
      }),
    );
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.ok === true)).toBe(true);
  });
});
