import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PermissionEngine,
  buildPattern,
  matchGlobPattern,
  isProtectedPath,
  type PermissionRule,
  type LoadedConfigLike,
} from '../src/permissions/engine';

function cfg(rules: PermissionRule[] = [], managed: PermissionRule[] = [], extra: Record<string, unknown> = {}): LoadedConfigLike {
  return {
    config: { permissions: { rules, managed_denies: managed, ...extra } },
    layers: [],
    invalidKeys: [],
  };
}

const MODE = { mode: 'ask' as const, toolName: 'write' };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-perm-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('glob matching', () => {
  test('project-relative ./ anchor', () => {
    expect(matchGlobPattern('./src/**', join(dir, 'src/a/b.ts'), dir)).toBe(true);
    expect(matchGlobPattern('./src/**', join(dir, 'lib/a.ts'), dir)).toBe(false);
  });

  test('absolute // anchor', () => {
    expect(matchGlobPattern('//etc/**', '/etc/hosts', dir)).toBe(true);
    expect(matchGlobPattern('//etc/**', join(dir, 'etc/hosts'), dir)).toBe(false);
  });

  test('bare pattern matches at any depth', () => {
    expect(matchGlobPattern('*.md', join(dir, 'docs/readme.md'), dir)).toBe(true);
    expect(matchGlobPattern('*.md', join(dir, 'readme.ts'), dir)).toBe(false);
  });

  test('trailing slash is a directory prefix', () => {
    expect(matchGlobPattern('./build/', join(dir, 'build/x/y.js'), dir)).toBe(true);
    expect(matchGlobPattern('./build/', join(dir, 'buildx/y.js'), dir)).toBe(false);
  });

  test('single star does not cross segments', () => {
    expect(matchGlobPattern('./src/*.ts', join(dir, 'src/a/b.ts'), dir)).toBe(false);
    expect(matchGlobPattern('./src/*.ts', join(dir, 'src/a.ts'), dir)).toBe(true);
  });
});

describe('precedence', () => {
  test('deny beats allow regardless of order', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'write', pattern: './src/**', effect: 'allow' },
        { action: 'write', pattern: './src/secret/**', effect: 'deny' },
      ]),
      dir,
    );
    expect(e.check('write', join(dir, 'src/secret/k.ts'), MODE).effect).toBe('deny');
    expect(e.check('write', join(dir, 'src/ok.ts'), MODE).effect).toBe('allow');
  });

  test('ask beats allow', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'write', pattern: './**', effect: 'allow' },
        { action: 'write', pattern: './migrations/**', effect: 'ask' },
      ]),
      dir,
    );
    expect(e.check('write', join(dir, 'migrations/1.sql'), MODE).effect).toBe('ask');
  });

  test('managed denies cannot be overridden by an allow rule', () => {
    const e = new PermissionEngine(
      cfg(
        [{ action: 'write', pattern: './**', effect: 'allow' }],
        [{ action: 'write', pattern: './.git/**', effect: 'deny' }],
      ),
      dir,
    );
    const d = e.check('write', join(dir, '.git/config'), MODE);
    expect(d.effect).toBe('deny');
    expect(d.managed).toBe(true);
  });

  test('managed deny wins even in yolo mode', () => {
    const e = new PermissionEngine(cfg([], [{ action: 'shell', pattern: 'rm *', effect: 'deny' }]), dir);
    expect(e.check('shell', 'rm -rf /', { mode: 'yolo', toolName: 'shell' }).effect).toBe('deny');
  });
});

describe('defaults', () => {
  test('.env files default to ask even with a broad allow', () => {
    const e = new PermissionEngine(cfg([{ action: 'write', pattern: './**', effect: 'allow' }]), dir);
    expect(e.check('write', join(dir, '.env'), MODE).effect).toBe('ask');
    expect(e.check('write', join(dir, '.env.local'), MODE).effect).toBe('ask');
  });

  test('protected paths are never auto-allowed for writes', () => {
    const e = new PermissionEngine(cfg([{ action: 'write', pattern: './**', effect: 'allow' }]), dir);
    expect(e.check('write', join(dir, '.git/hooks/pre-commit'), MODE).effect).toBe('ask');
    expect(isProtectedPath(join(dir, '.git/hooks/pre-commit'))).toBe(true);
  });

  test('protected paths still allow reads', () => {
    const e = new PermissionEngine(cfg([{ action: 'read', pattern: './**', effect: 'allow' }]), dir);
    expect(e.check('read', join(dir, '.git/config'), { mode: 'ask', toolName: 'read' }).effect).toBe('allow');
  });

  test('unmatched target asks in ask mode', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('write', join(dir, 'x.ts'), MODE).effect).toBe('ask');
  });

  test('yolo allows unmatched writes', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('write', join(dir, 'x.ts'), { mode: 'yolo', toolName: 'write' }).effect).toBe('allow');
  });

  test('plan mode denies writes and allows reads', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('write', join(dir, 'x.ts'), { mode: 'plan', toolName: 'write' }).effect).toBe('deny');
    expect(e.check('read', join(dir, 'x.ts'), { mode: 'plan', toolName: 'read' }).effect).toBe('allow');
  });

  test('external directory policy is honored', () => {
    const e = new PermissionEngine(cfg([], [], { external_directory: 'deny' }), dir);
    expect(e.check('read', '/tmp/other/x.ts', { mode: 'ask', toolName: 'read' }).effect).toBe('deny');
  });
});

describe('structured targets', () => {
  test('webfetch domain wildcard', () => {
    const e = new PermissionEngine(cfg([{ action: 'webfetch', pattern: 'webfetch(domain:*.example.com)', effect: 'allow' }]), dir);
    expect(e.check('webfetch', 'https://api.example.com/x', { mode: 'ask', toolName: 'webfetch' }).effect).toBe('allow');
    expect(e.check('webfetch', 'https://example.com/x', { mode: 'ask', toolName: 'webfetch' }).effect).toBe('allow');
    expect(e.check('webfetch', 'https://evil.test/x', { mode: 'ask', toolName: 'webfetch' }).effect).toBe('ask');
  });

  test('webfetch exact domain', () => {
    const e = new PermissionEngine(cfg([{ action: 'webfetch', pattern: 'webfetch(domain:docs.rs)', effect: 'allow' }]), dir);
    expect(e.check('webfetch', 'https://docs.rs/a', { mode: 'ask', toolName: 'webfetch' }).effect).toBe('allow');
    expect(e.check('webfetch', 'https://sub.docs.rs/a', { mode: 'ask', toolName: 'webfetch' }).effect).toBe('ask');
  });

  test('shell prefix pattern', () => {
    const e = new PermissionEngine(cfg([{ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' }]), dir);
    expect(e.check('shell', 'git push origin main', { mode: 'ask', toolName: 'shell' }).effect).toBe('allow');
    expect(e.check('shell', 'git pull', { mode: 'ask', toolName: 'shell' }).effect).toBe('ask');
  });

  test('mcp / subagent / skill targets', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'mcp', pattern: 'mcp(github)', effect: 'allow' },
        { action: 'subagent', pattern: 'subagent(reviewer)', effect: 'deny' },
        { action: 'skill', pattern: 'skill(deploy)', effect: 'ask' },
      ]),
      dir,
    );
    expect(e.check('mcp', 'github', { mode: 'ask', toolName: 'mcp' }).effect).toBe('allow');
    expect(e.check('subagent', 'reviewer', { mode: 'ask', toolName: 'subagent' }).effect).toBe('deny');
    expect(e.check('skill', 'deploy', { mode: 'ask', toolName: 'skill' }).effect).toBe('ask');
  });

  test('wildcard action rule applies to every action', () => {
    const e = new PermissionEngine(cfg([{ action: '*', pattern: 'shell(npm *)', effect: 'allow' }]), dir);
    expect(e.check('shell', 'npm install', { mode: 'ask', toolName: 'shell' }).effect).toBe('allow');
  });
});

describe('buildPattern', () => {
  test('shell proposes a prefix pattern', () => {
    expect(buildPattern('shell', 'git   push origin main')).toBe('shell(git push *)');
  });

  test('webfetch proposes a domain wildcard', () => {
    expect(buildPattern('webfetch', 'https://api.example.com/v1/x')).toBe('webfetch(domain:*.example.com)');
    expect(buildPattern('webfetch', 'https://localhost:3000/x')).toBe('webfetch(domain:localhost)');
  });

  test('mcp/subagent/skill wrap the target', () => {
    expect(buildPattern('mcp', 'github')).toBe('mcp(github)');
    expect(buildPattern('subagent', 'reviewer')).toBe('subagent(reviewer)');
    expect(buildPattern('skill', 'deploy')).toBe('skill(deploy)');
  });

  test('file actions propose a project-relative glob', () => {
    const p = buildPattern('write', join(process.cwd(), 'src/a/b.ts'));
    expect(p).toBe('./src/a/**');
  });
});

describe('recordAlways', () => {
  test('persists the rule to project settings and applies it', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('shell', 'git push origin main', { mode: 'ask', toolName: 'shell' }).effect).toBe('ask');

    await e.recordAlways({ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' });

    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.json'), 'utf8'));
    expect(raw.permissions.rules).toEqual([{ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' }]);
    expect(e.check('shell', 'git push origin main', { mode: 'ask', toolName: 'shell' }).effect).toBe('allow');
  });

  test('does not duplicate an identical rule', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    const e = new PermissionEngine(cfg(), dir);
    const rule = { action: 'mcp', pattern: 'mcp(github)', effect: 'allow' as const };
    await e.recordAlways(rule);
    await e.recordAlways(rule);
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.json'), 'utf8'));
    expect(raw.permissions.rules).toHaveLength(1);
  });

  test('preserves unrelated existing config keys', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    await Bun.write(join(dir, '.argonaut/settings.local.json'), JSON.stringify({ model: 'x/y', permissions: { rules: [] } }));
    const e = new PermissionEngine(cfg(), dir);
    await e.recordAlways({ action: 'skill', pattern: 'skill(deploy)', effect: 'allow' });
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.json'), 'utf8'));
    expect(raw.model).toBe('x/y');
    expect(raw.permissions.rules).toHaveLength(1);
  });
});
