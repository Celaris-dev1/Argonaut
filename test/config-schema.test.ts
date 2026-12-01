import { describe, expect, test } from 'bun:test';
import { ArgoError, Codes } from '../src/core/errors';
import {
  configIssues,
  isEffortLevel,
  isPermissionMode,
  validateConfig,
  type ArgoConfig,
  type ConfigIssue,
} from '../src/config/schema';

function expectInvalid(raw: unknown): ConfigIssue[] {
  let err: unknown;
  try {
    validateConfig(raw);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ArgoError);
  const ae = err as ArgoError;
  expect(ae.code).toBe(Codes.ConfigInvalid);
  const issues = configIssues(err);
  expect(issues.length).toBeGreaterThan(0);
  // every issue carries path/key/reason
  for (const issue of issues) {
    expect(typeof issue.path).toBe('string');
    expect(typeof issue.key).toBe('string');
    expect(typeof issue.reason).toBe('string');
  }
  return issues;
}

describe('validateConfig — valid configs', () => {
  test('empty / null / undefined are valid', () => {
    expect(validateConfig(undefined)).toEqual({});
    expect(validateConfig(null)).toEqual({});
    expect(validateConfig({})).toEqual({});
  });

  test('full valid config round-trips', () => {
    const raw = {
      model: 'anthropic/claude-sonnet-4',
      small_model: 'openai/gpt-4o-mini',
      default_agent: 'build',
      mode: 'accept-edits',
      theme: 'dark',
      telemetry: true,
      debug: 'provider',
      instructions: ['AGENTS.md', 'docs/*.md'],
      experimental: { foo: { bar: 1 } },
      keybinds: { submit: 'enter' },
      providers: {
        openai: {
          type: 'openai',
          baseURL: 'https://api.openai.com/v1',
          apiKey: '{env:OPENAI_API_KEY}',
          headers: { 'X-Custom': 'v' },
          body: { temperature: 0.2 },
          timeouts: { headersMs: 5000, chunkMs: 1000 },
          models: {
            'gpt-4o': { context: 128000, maxOutput: 16384, capabilities: { vision: true } },
          },
        },
      },
      agents: {
        build: {
          description: 'builder',
          mode: 'primary',
          model: 'anthropic/claude-sonnet-4',
          tools: ['read', 'edit'],
          disallowed_tools: ['webfetch'],
          permissions: [{ action: 'shell', pattern: 'git push *', effect: 'ask' }],
          steps: 25,
          color: '#ff0000',
          hidden: false,
          background: true,
        },
      },
      permissions: {
        rules: [{ action: 'write', pattern: 'src/**', effect: 'allow' }],
        managed_denies: [{ action: 'shell', pattern: 'rm -rf *', effect: 'deny' }],
        mode: 'ask',
        external_directory: 'ask',
      },
      compaction: { bufferPct: 15, keepTokens: 15000 },
      snapshots: { keepPerSession: 50, retentionDays: 30 },
      tool_output: { max_lines: 2000, max_bytes: 50000 },
      shell: { defaultTimeoutMs: 30000, maxTimeoutMs: 600000 },
      mcp: {
        servers: {
          fs: { command: 'mcp-fs', args: ['--root', '.'], env: { A: 'b' }, enabled: true, timeoutMs: 5000 },
          web: { url: 'https://mcp.example.com', enabled: false },
        },
      },
      update: { auto: false },
    };
    const cfg = validateConfig(raw);
    expect(cfg.model).toBe('anthropic/claude-sonnet-4');
    expect(cfg.providers?.openai?.timeouts?.chunkMs).toBe(1000);
    expect(cfg.providers?.openai?.models?.['gpt-4o']?.capabilities?.vision).toBe(true);
    expect(cfg.agents?.build?.steps).toBe(25);
    expect(cfg.permissions?.managed_denies?.[0]?.effect).toBe('deny');
    expect(cfg.compaction).toEqual({ bufferPct: 15, keepTokens: 15000 });
    expect(cfg.mcp?.servers?.fs?.args).toEqual(['--root', '.']);
    expect(cfg.mcp?.servers?.web?.url).toBe('https://mcp.example.com');
    // normalising: fresh object, not the input
    expect(cfg).not.toBe(raw);
  });

  test('null values are treated as absent', () => {
    const cfg = validateConfig({ model: null, telemetry: null, instructions: null });
    expect(cfg.model).toBeUndefined();
    expect(cfg.telemetry).toBeUndefined();
    expect(cfg.instructions).toBeUndefined();
  });
});

describe('validateConfig — collecting all errors', () => {
  test('collects multiple errors across sections with dotted paths', () => {
    const issues = expectInvalid({
      model: 42,
      mode: 'chaos',
      telemetry: 'yes',
      unknownTop: 1,
      compaction: { bufferPct: 150 },
      providers: { openai: { timeouts: { chunkMs: 0 }, nope: true } },
      agents: { build: { steps: -1 } },
      permissions: { rules: [{ action: 'write', pattern: 'src/**', effect: 'maybe' }] },
      mcp: { servers: { s: { enabled: true } } },
    });
    const paths = issues.map((i) => i.path);
    expect(paths).toContain('model');
    expect(paths).toContain('mode');
    expect(paths).toContain('telemetry');
    expect(paths).toContain('.unknownTop');
    expect(paths).toContain('compaction.bufferPct');
    expect(paths).toContain('providers.openai.timeouts.chunkMs');
    expect(paths).toContain('providers.openai.nope');
    expect(paths).toContain('agents.build.steps');
    expect(paths).toContain('permissions.rules[0].effect');
    expect(paths).toContain('mcp.servers.s');
    // key is the last path segment
    const chunk = issues.find((i) => i.path === 'providers.openai.timeouts.chunkMs');
    expect(chunk?.key).toBe('chunkMs');
  });

  test('throws when root is not an object', () => {
    expectInvalid([1, 2, 3]);
    expectInvalid('nope');
    expectInvalid(7);
  });

  test('permission rule required fields reported individually', () => {
    const issues = expectInvalid({ permissions: { rules: [{}] } });
    const paths = issues.map((i) => i.path);
    expect(paths).toContain('permissions.rules[0].action');
    expect(paths).toContain('permissions.rules[0].pattern');
    expect(paths).toContain('permissions.rules[0].effect');
  });

  test('array element errors carry index', () => {
    const issues = expectInvalid({ instructions: ['ok', 42] });
    expect(issues.map((i) => i.path)).toContain('instructions[1]');
  });

  test('mcp server needs command or url; bad url rejected', () => {
    const issues = expectInvalid({
      mcp: { servers: { a: {}, b: { url: 'ftp://x' }, c: { url: 'not a url' } } },
    });
    const paths = issues.map((i) => i.path);
    expect(paths).toContain('mcp.servers.a');
    expect(paths).toContain('mcp.servers.b.url');
    expect(paths).toContain('mcp.servers.c.url');
  });

  test('shell.defaultTimeoutMs > maxTimeoutMs is rejected', () => {
    const issues = expectInvalid({ shell: { defaultTimeoutMs: 100, maxTimeoutMs: 50 } });
    expect(issues.map((i) => i.path)).toContain('shell.defaultTimeoutMs');
  });

  test('model override capabilities and variants validated', () => {
    const issues = expectInvalid({
      providers: {
        p: {
          models: {
            m: { context: 0, capabilities: { vision: 'yes' }, variants: { fast: 'nope' } },
          },
        },
      },
    });
    const paths = issues.map((i) => i.path);
    expect(paths).toContain('providers.p.models.m.context');
    expect(paths).toContain('providers.p.models.m.capabilities.vision');
    expect(paths).toContain('providers.p.models.m.variants.fast');
  });

  test('error message lists every problem', () => {
    try {
      validateConfig({ model: 1, mode: 'x', telemetry: 'y' });
      throw new Error('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('model');
      expect(msg).toContain('mode');
      expect(msg).toContain('telemetry');
    }
  });
});

describe('helpers', () => {
  test('isPermissionMode', () => {
    expect(isPermissionMode('yolo')).toBe(true);
    expect(isPermissionMode('accept-edits')).toBe(true);
    expect(isPermissionMode('chaos')).toBe(false);
    expect(isPermissionMode(7)).toBe(false);
  });

  test('isEffortLevel', () => {
    expect(isEffortLevel('max')).toBe(true);
    expect(isEffortLevel('ultra')).toBe(false);
  });

  test('configIssues returns [] for non-config errors', () => {
    expect(configIssues(new Error('boom'))).toEqual([]);
    expect(configIssues(null)).toEqual([]);
  });
});

describe('contract shape', () => {
  test('validated config is assignable to ArgoConfig', () => {
    const cfg: ArgoConfig = validateConfig({ model: 'm', mode: 'plan' });
    expect(cfg.mode).toBe('plan');
  });
});
