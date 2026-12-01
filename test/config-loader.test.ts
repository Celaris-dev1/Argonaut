import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError } from '../src/core/errors';
import { expandSecrets, loadConfig } from '../src/config/loader';

/**
 * Every test runs inside a throwaway sandbox:
 *   <root>/home/.config/argonaut   → user layer
 *   <root>/managed/settings.json   → managed layer (via ARGO_MANAGED_CONFIG)
 *   <root>/repo/...                → project tree
 * The env passed to loadConfig is fully synthetic so the host machine's real
 * settings can never influence the result.
 */
interface Sandbox {
  root: string;
  home: string;
  configHome: string;
  managed: string;
  repo: string;
  env: NodeJS.ProcessEnv;
}

let sandbox: Sandbox | null = null;

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'argo-cfg-'));
  const home = join(root, 'home');
  const configHome = join(home, '.config', 'argonaut');
  const managed = join(root, 'managed', 'settings.json');
  const repo = join(root, 'repo');
  await mkdir(configHome, { recursive: true });
  await mkdir(join(root, 'managed'), { recursive: true });
  await mkdir(repo, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    ARGO_MANAGED_CONFIG: managed,
  };
  return { root, home, configHome, managed, repo, env };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8');
}

async function writeRaw(path: string, text: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text, 'utf8');
}

beforeEach(async () => {
  sandbox = await makeSandbox();
});

afterEach(async () => {
  if (sandbox) await rm(sandbox.root, { recursive: true, force: true });
  sandbox = null;
});

function sb(): Sandbox {
  if (!sandbox) throw new Error('sandbox missing');
  return sandbox;
}

describe('loadConfig — layer precedence', () => {
  test('returns an empty config when no files exist', async () => {
    const { repo, env } = sb();
    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config).toEqual({});
    expect(loaded.layers).toEqual([]);
    expect(loaded.invalidKeys).toEqual([]);
  });

  test('project settings override user settings for scalars', async () => {
    const { repo, env, configHome } = sb();
    await writeJson(join(configHome, 'settings.json'), { model: 'user/model', theme: 'dark' });
    await writeJson(join(repo, 'settings.json'), { model: 'project/model' });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.model).toBe('project/model');
    // Untouched user scalar survives.
    expect(loaded.config.theme).toBe('dark');
  });

  test('project search walks upward from cwd, nearest ancestor wins', async () => {
    const { repo, env } = sb();
    const nested = join(repo, 'packages', 'app', 'src');
    await mkdir(nested, { recursive: true });
    await writeJson(join(repo, 'settings.json'), { model: 'root/model', theme: 'root-theme' });
    await writeJson(join(repo, 'packages', 'settings.json'), { model: 'packages/model' });

    const loaded = await loadConfig({ cwd: nested, env });
    expect(loaded.config.model).toBe('packages/model');
    expect(loaded.config.theme).toBe('root-theme');
    // Both ancestor layers are recorded, root first.
    const paths = loaded.layers.map((l) => l.path);
    expect(paths).toContain(join(repo, 'settings.json'));
    expect(paths).toContain(join(repo, 'packages', 'settings.json'));
    expect(paths.indexOf(join(repo, 'settings.json'))).toBeLessThan(
      paths.indexOf(join(repo, 'packages', 'settings.json')),
    );
  });

  test('settings.local.jsonc overrides project settings', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), { model: 'project/model', debug: 'project' });
    await writeRaw(
      join(repo, '.argonaut', 'settings.local.jsonc'),
      `{
        // local developer override
        "model": "local/model",
      }`,
    );

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.model).toBe('local/model');
    expect(loaded.config.debug).toBe('project');
  });

  test('--settings (path) beats project and local layers', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), { model: 'project/model' });
    await writeRaw(join(repo, '.argonaut', 'settings.local.jsonc'), `{"model":"local/model"}`);
    const cliPath = join(repo, 'cli-settings.json');
    await writeJson(cliPath, { model: 'cli/model' });

    const loaded = await loadConfig({ cwd: repo, env, cliSettings: cliPath });
    expect(loaded.config.model).toBe('cli/model');
    expect(loaded.layers.at(-1)?.path).toBe(cliPath);
  });

  test('--settings accepts an inline JSON object', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), { model: 'project/model' });

    const loaded = await loadConfig({
      cwd: repo,
      env,
      cliSettings: { model: 'inline/model', theme: 'light' },
    });
    expect(loaded.config.model).toBe('inline/model');
    expect(loaded.config.theme).toBe('light');
  });

  test('--settings accepts an inline JSONC string', async () => {
    const { repo, env } = sb();
    const loaded = await loadConfig({
      cwd: repo,
      env,
      cliSettings: `{ "model": "inline/model", /* comment */ }`,
    });
    expect(loaded.config.model).toBe('inline/model');
  });

  test('managed layer always wins over every other layer', async () => {
    const { repo, env, configHome, managed } = sb();
    await writeJson(join(configHome, 'settings.json'), { model: 'user/model', theme: 'dark' });
    await writeJson(join(repo, 'settings.json'), { model: 'project/model' });
    await writeRaw(join(repo, '.argonaut', 'settings.local.jsonc'), `{"model":"local/model"}`);
    await writeJson(managed, { model: 'managed/model' });

    const loaded = await loadConfig({
      cwd: repo,
      env,
      cliSettings: { model: 'cli/model' },
    });
    expect(loaded.config.model).toBe('managed/model');
    // Managed layer is flagged and applied last.
    const last = loaded.layers.at(-1);
    expect(last?.managed).toBe(true);
    expect(last?.path).toBe(managed);
  });

  test('managed layer can force a permission mode', async () => {
    const { repo, env, managed } = sb();
    await writeJson(join(repo, 'settings.json'), { mode: 'yolo' });
    await writeJson(managed, { mode: 'plan' });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.mode).toBe('plan');
  });

  test('missing --settings file raises ConfigInvalid', async () => {
    const { repo, env } = sb();
    const missing = join(repo, 'nope.json');
    await expect(loadConfig({ cwd: repo, env, cliSettings: missing })).rejects.toBeInstanceOf(
      ArgoError,
    );
  });
});

describe('loadConfig — merge semantics', () => {
  test('permissions.rules concatenate across layers in precedence order', async () => {
    const { repo, env, configHome } = sb();
    await writeJson(join(configHome, 'settings.json'), {
      permissions: { rules: [{ action: 'shell', pattern: 'git status', effect: 'allow' }] },
    });
    await writeJson(join(repo, 'settings.json'), {
      permissions: { rules: [{ action: 'shell', pattern: 'git push *', effect: 'ask' }] },
    });
    await writeRaw(
      join(repo, '.argonaut', 'settings.local.jsonc'),
      `{"permissions":{"rules":[{"action":"read","pattern":"**/*.md","effect":"allow"}]}}`,
    );

    const loaded = await loadConfig({ cwd: repo, env });
    const rules = loaded.config.permissions?.rules ?? [];
    expect(rules).toHaveLength(3);
    expect(rules.map((r) => r.pattern)).toEqual(['git status', 'git push *', '**/*.md']);
  });

  test('managed_denies concatenate too', async () => {
    const { repo, env, managed } = sb();
    await writeJson(join(repo, 'settings.json'), {
      permissions: { managed_denies: [{ action: 'shell', pattern: 'rm -rf *', effect: 'deny' }] },
    });
    await writeJson(managed, {
      permissions: { managed_denies: [{ action: 'write', pattern: '**/.env*', effect: 'deny' }] },
    });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.permissions?.managed_denies).toHaveLength(2);
  });

  test('nested objects deep-merge instead of replacing', async () => {
    const { repo, env, configHome } = sb();
    await writeJson(join(configHome, 'settings.json'), {
      shell: { defaultTimeoutMs: 1000, maxTimeoutMs: 9000 },
      compaction: { bufferPct: 20 },
    });
    await writeJson(join(repo, 'settings.json'), {
      shell: { defaultTimeoutMs: 5000 },
    });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.shell).toEqual({ defaultTimeoutMs: 5000, maxTimeoutMs: 9000 });
    expect(loaded.config.compaction).toEqual({ bufferPct: 20 });
  });

  test('instructions arrays concatenate', async () => {
    const { repo, env, configHome } = sb();
    await writeJson(join(configHome, 'settings.json'), { instructions: ['~/.argo/rules.md'] });
    await writeJson(join(repo, 'settings.json'), { instructions: ['AGENTS.md'] });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.instructions).toEqual(['~/.argo/rules.md', 'AGENTS.md']);
  });

  test('providers merge per-provider', async () => {
    const { repo, env, configHome } = sb();
    await writeJson(join(configHome, 'settings.json'), {
      providers: { anthropic: { apiKey: 'user-key' }, openai: { apiKey: 'openai-key' } },
    });
    await writeJson(join(repo, 'settings.json'), {
      providers: { anthropic: { baseURL: 'https://proxy.local' } },
    });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.providers?.anthropic).toEqual({
      apiKey: 'user-key',
      baseURL: 'https://proxy.local',
    });
    expect(loaded.config.providers?.openai?.apiKey).toBe('openai-key');
  });
});

describe('loadConfig — JSONC parsing', () => {
  test('strips line comments, block comments and trailing commas', async () => {
    const { repo, env } = sb();
    await writeRaw(
      join(repo, 'settings.json'),
      `{
        // line comment
        "model": "a/b", /* inline block */
        "theme": "dark",
        "instructions": [
          "AGENTS.md", // trailing comment
        ],
      }`,
    );

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.model).toBe('a/b');
    expect(loaded.config.theme).toBe('dark');
    expect(loaded.config.instructions).toEqual(['AGENTS.md']);
  });

  test('does not treat // inside strings as a comment', async () => {
    const { repo, env } = sb();
    await writeRaw(
      join(repo, 'settings.json'),
      `{
        "providers": { "local": { "baseURL": "http://localhost:11434/v1" } }
      }`,
    );

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.providers?.local?.baseURL).toBe('http://localhost:11434/v1');
  });

  test('malformed JSONC raises ConfigInvalid', async () => {
    const { repo, env } = sb();
    await writeRaw(join(repo, 'settings.json'), `{ "model": }`);
    await expect(loadConfig({ cwd: repo, env })).rejects.toMatchObject({
      code: 'config.invalid',
    });
  });

  test('empty file is treated as an empty object', async () => {
    const { repo, env } = sb();
    await writeRaw(join(repo, 'settings.json'), '   \n // nothing here\n');
    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config).toEqual({});
  });
});

describe('loadConfig — validation', () => {
  test('unknown top-level keys are reported but do not abort', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), { model: 'a/b', nonsense: true });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.model).toBe('a/b');
    expect(loaded.invalidKeys).toHaveLength(1);
    expect(loaded.invalidKeys[0]).toMatchObject({ key: 'nonsense', reason: 'unknown key' });
    expect(loaded.invalidKeys[0]?.path).toBe(join(repo, 'settings.json'));
  });

  test('wrongly typed values are reported and dropped', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), {
      model: 42,
      telemetry: 'yes',
      instructions: 'AGENTS.md',
    });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.model).toBeUndefined();
    expect(loaded.config.telemetry).toBeUndefined();
    expect(loaded.config.instructions).toBeUndefined();
    const keys = loaded.invalidKeys.map((i) => i.key).sort();
    expect(keys).toEqual(['instructions', 'model', 'telemetry']);
  });

  test('invalid permission rules are reported individually', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), {
      permissions: {
        rules: [
          { action: 'shell', pattern: 'ls', effect: 'allow' },
          { action: 'shell', pattern: 'rm', effect: 'maybe' },
          { pattern: 'x', effect: 'allow' },
        ],
      },
    });

    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.permissions?.rules).toHaveLength(1);
    expect(loaded.invalidKeys.map((i) => i.key)).toEqual([
      'permissions.rules[1]',
      'permissions.rules[2]',
    ]);
  });

  test('invalid mode is reported and ignored', async () => {
    const { repo, env } = sb();
    await writeJson(join(repo, 'settings.json'), { mode: 'turbo' });
    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.config.mode).toBeUndefined();
    expect(loaded.invalidKeys[0]?.key).toBe('mode');
  });

  test('a non-object root is reported', async () => {
    const { repo, env } = sb();
    await writeRaw(join(repo, 'settings.json'), '[1,2,3]');
    const loaded = await loadConfig({ cwd: repo, env });
    expect(loaded.invalidKeys[0]?.key).toBe('<root>');
  });
});

describe('expandSecrets', () => {
  test('expands {env:NAME} from the process environment', () => {
    process.env.ARGO_TEST_SECRET = 'sk-test-123';
    try {
      expect(expandSecrets('key={env:ARGO_TEST_SECRET}')).toBe('key=sk-test-123');
    } finally {
      delete process.env.ARGO_TEST_SECRET;
    }
  });

  test('unset env vars expand to the empty string', () => {
    delete process.env.ARGO_TEST_MISSING;
    expect(expandSecrets('x{env:ARGO_TEST_MISSING}y')).toBe('xy');
  });

  test('expands {file:path} with trimmed file contents', async () => {
    const { root } = sb();
    const secretFile = join(root, 'token.txt');
    await writeFile(secretFile, '  file-secret\n', 'utf8');
    expect(expandSecrets(`{file:${secretFile}}`)).toBe('file-secret');
  });

  test('missing files expand to the empty string', () => {
    expect(expandSecrets('{file:/definitely/not/here.txt}')).toBe('');
  });

  test('leaves unknown placeholders and plain strings untouched', () => {
    expect(expandSecrets('no placeholders here')).toBe('no placeholders here');
    expect(expandSecrets('{other:thing}')).toBe('{other:thing}');
  });

  test('expands multiple placeholders in one string', () => {
    process.env.ARGO_TEST_A = 'one';
    process.env.ARGO_TEST_B = 'two';
    try {
      expect(expandSecrets('{env:ARGO_TEST_A}-{env:ARGO_TEST_B}')).toBe('one-two');
    } finally {
      delete process.env.ARGO_TEST_A;
      delete process.env.ARGO_TEST_B;
    }
  });
});
