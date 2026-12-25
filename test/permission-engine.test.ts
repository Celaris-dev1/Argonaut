import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

  test('~/ anchor expands to home', () => {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? '~';
    expect(matchGlobPattern('~/.config/**', `${home}/.config/x/y.toml`, dir)).toBe(true);
    expect(matchGlobPattern('~/.config/**', join(dir, '.config/x'), dir)).toBe(false);
  });

  test('single star does not cross segments', () => {
    expect(matchGlobPattern('./src/*.ts', join(dir, 'src/a/b.ts'), dir)).toBe(false);
    expect(matchGlobPattern('./src/*.ts', join(dir, 'src/a.ts'), dir)).toBe(true);
  });

  test('single leading slash is filesystem-absolute', () => {
    expect(matchGlobPattern('/etc/hosts', '/etc/hosts', dir)).toBe(true);
    expect(matchGlobPattern('/etc/**', '/etc/ssh/sshd_config', dir)).toBe(true);
    expect(matchGlobPattern('/etc/**', join(dir, 'etc/hosts'), dir)).toBe(false);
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

  test('negation re-includes a denied subtree', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'write', pattern: './**', effect: 'deny' },
        { action: 'write', pattern: '!./src/**', effect: 'allow' },
      ]),
      dir,
    );
    expect(e.check('write', join(dir, 'src/a.ts'), MODE).effect).toBe('allow');
    expect(e.check('write', join(dir, 'docs/a.md'), MODE).effect).toBe('deny');
  });

  test('negated rule keeps its own effect (ask stays ask)', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'write', pattern: './**', effect: 'deny' },
        { action: 'write', pattern: '!./src/**', effect: 'ask' },
      ]),
      dir,
    );
    expect(e.check('write', join(dir, 'src/a.ts'), MODE).effect).toBe('ask');
  });

  test('negated deny overrides a broader allow', () => {
    const e = new PermissionEngine(
      cfg([
        { action: 'write', pattern: './**', effect: 'allow' },
        { action: 'write', pattern: '!./secret/**', effect: 'deny' },
      ]),
      dir,
    );
    expect(e.check('write', join(dir, 'secret/x.ts'), MODE).effect).toBe('deny');
    expect(e.check('write', join(dir, 'ok.ts'), MODE).effect).toBe('allow');
  });

  test('negation cannot override a managed deny', () => {
    const e = new PermissionEngine(
      cfg(
        [{ action: 'write', pattern: '!./.git/**', effect: 'allow' }],
        [{ action: 'write', pattern: './.git/**', effect: 'deny' }],
      ),
      dir,
    );
    expect(e.check('write', join(dir, '.git/HEAD'), MODE).effect).toBe('deny');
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

  test('accept-edits allows writes but asks for shell', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('write', join(dir, 'x.ts'), { mode: 'accept-edits', toolName: 'write' }).effect).toBe('allow');
    expect(e.check('shell', 'ls', { mode: 'accept-edits', toolName: 'shell' }).effect).toBe('ask');
  });

  test('reading .env still asks by default', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('read', join(dir, '.env'), { mode: 'ask', toolName: 'read' }).effect).toBe('ask');
  });

  test('dont-ask defers to rules (prompter rejects the ask)', () => {
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('write', join(dir, 'x.ts'), { mode: 'dont-ask', toolName: 'write' }).effect).toBe('ask');
  });

  test('addDirs are not treated as external', () => {
    const e = new PermissionEngine(cfg([], [], { external_directory: 'deny' }), dir);
    const extra = resolve('/tmp/extra');
    e.addDirs = [extra];
    expect(e.check('read', join(extra, 'x.ts'), { mode: 'ask', toolName: 'read' }).effect).toBe('allow');
    expect(e.check('write', join(extra, 'x.ts'), MODE).effect).toBe('ask');
  });

  test('external directory policy is honored', () => {
    const e = new PermissionEngine(cfg([], [], { external_directory: 'deny' }), dir);
    expect(e.check('read', '/tmp/other/x.ts', { mode: 'ask', toolName: 'read' }).effect).toBe('deny');
  });

  test('plan mode denies writes even when external policy allows', () => {
    const e = new PermissionEngine(cfg([], [], { external_directory: 'allow' }), dir);
    expect(e.check('write', '/tmp/other/x.ts', { mode: 'plan', toolName: 'write' }).effect).toBe('deny');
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

  test('shell prefix respects word boundaries', () => {
    const e = new PermissionEngine(cfg([{ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' }]), dir);
    expect(e.check('shell', 'git push', { mode: 'ask', toolName: 'shell' }).effect).toBe('allow');
    expect(e.check('shell', 'git pushy', { mode: 'ask', toolName: 'shell' }).effect).toBe('ask');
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
    expect(buildPattern('write', join(dir, 'src/a/b.ts'), dir)).toBe('./src/a/**');
    expect(buildPattern('write', join(dir, 'top.ts'), dir)).toBe('./*');
  });

  test('file actions outside the project propose an absolute path', () => {
    expect(buildPattern('write', '/etc/hosts', dir)).toBe('/etc/hosts');
  });

  test('absolute proposal round-trips through the matcher', () => {
    const p = buildPattern('write', '/etc/hosts', dir);
    expect(matchGlobPattern(p, '/etc/hosts', dir)).toBe(true);
  });
});

describe('recordAlways', () => {
  test('persists the rule to project settings and applies it', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    const e = new PermissionEngine(cfg(), dir);
    expect(e.check('shell', 'git push origin main', { mode: 'ask', toolName: 'shell' }).effect).toBe('ask');

    await e.recordAlways({ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' });

    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.permissions.rules).toEqual([{ action: 'shell', pattern: 'shell(git push *)', effect: 'allow' }]);
    expect(e.check('shell', 'git push origin main', { mode: 'ask', toolName: 'shell' }).effect).toBe('allow');
  });

  test('creates the .argonaut directory when missing', async () => {
    const e = new PermissionEngine(cfg(), dir);
    await e.recordAlways({ action: 'mcp', pattern: 'mcp(x)', effect: 'allow' });
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.permissions.rules).toHaveLength(1);
  });

  test('recovers from a corrupt settings file', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    await Bun.write(join(dir, '.argonaut/settings.local.jsonc'), '{ not json');
    const e = new PermissionEngine(cfg(), dir);
    await e.recordAlways({ action: 'mcp', pattern: 'mcp(y)', effect: 'allow' });
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.permissions.rules).toHaveLength(1);
  });

  test('rejects an invalid effect', async () => {
    const e = new PermissionEngine(cfg(), dir);
    await expect(
      e.recordAlways({ action: 'mcp', pattern: 'mcp(x)', effect: 'nope' as never }),
    ).rejects.toMatchObject({ code: 'config.invalid' });
  });

  test('throws an ArgoError instance for an invalid effect', async () => {
    const { ArgoError } = await import('../src/core/errors');
    const e = new PermissionEngine(cfg(), dir);
    let caught: unknown;
    try {
      await e.recordAlways({ action: 'mcp', pattern: 'mcp(x)', effect: 'nope' as never });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgoError);
    expect((caught as { code: string }).code).toBe('config.invalid');
  });

  test('does not mutate the caller config rules array', async () => {
    const rules: PermissionRule[] = [];
    const e = new PermissionEngine(cfg(rules), dir);
    await e.recordAlways({ action: 'mcp', pattern: 'mcp(z)', effect: 'allow' });
    expect(rules).toHaveLength(0);
    expect(e.check('mcp', 'z', { mode: 'ask', toolName: 'mcp' }).effect).toBe('allow');
  });

  test('does not duplicate an identical rule', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    const e = new PermissionEngine(cfg(), dir);
    const rule = { action: 'mcp', pattern: 'mcp(github)', effect: 'allow' as const };
    await e.recordAlways(rule);
    await e.recordAlways(rule);
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.permissions.rules).toHaveLength(1);
  });

  test('tolerates JSONC comments and trailing commas in the settings file', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    await Bun.write(
      join(dir, '.argonaut/settings.local.jsonc'),
      '{\n  // existing\n  "model": "x/y",\n  "permissions": { "rules": [], },\n}\n',
    );
    const e = new PermissionEngine(cfg(), dir);
    await e.recordAlways({ action: 'mcp', pattern: 'mcp(q)', effect: 'allow' });
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.model).toBe('x/y');
    expect(raw.permissions.rules).toHaveLength(1);
  });

  test('preserves unrelated existing config keys', async () => {
    await mkdir(join(dir, '.argonaut'), { recursive: true });
    await Bun.write(join(dir, '.argonaut/settings.local.jsonc'), JSON.stringify({ model: 'x/y', permissions: { rules: [] } }));
    const e = new PermissionEngine(cfg(), dir);
    await e.recordAlways({ action: 'skill', pattern: 'skill(deploy)', effect: 'allow' });
    const raw = JSON.parse(await readFile(join(dir, '.argonaut/settings.local.jsonc'), 'utf8'));
    expect(raw.model).toBe('x/y');
    expect(raw.permissions.rules).toHaveLength(1);
  });
});

describe('looking at files in the opened folder', () => {
  const look = (e: PermissionEngine, action: string, target: string, mode: 'ask' | 'accept-edits' | 'plan' | 'dont-ask' = 'ask') =>
    e.check(action, target, { mode, toolName: action }).effect;

  test('reading, listing and searching never ask', () => {
    const e = new PermissionEngine(cfg(), dir);
    for (const mode of ['ask', 'accept-edits', 'plan', 'dont-ask'] as const) {
      expect(look(e, 'read', join(dir, 'src/a.ts'), mode)).toBe('allow');
      expect(look(e, 'read', 'src/credentials.ts', mode)).toBe('allow');
      expect(look(e, 'glob', '.', mode)).toBe('allow');
      expect(look(e, 'grep', 'src', mode)).toBe('allow');
    }
  });

  test('changing files and running commands still ask', () => {
    const e = new PermissionEngine(cfg(), dir);
    for (const action of ['write', 'edit', 'multiedit', 'patch', 'shell', 'webfetch', 'mcp']) {
      expect(look(e, action, 'src/a.ts')).toBe('ask');
    }
  });

  test('leaving the folder asks, however the path is written', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'argo-out-'));
    await writeFile(join(outside, 'x.txt'), 'x');
    await symlink(outside, join(dir, 'link'));
    await symlink(join(outside, 'x.txt'), join(dir, 'x.txt'));
    const e = new PermissionEngine(cfg(), dir);
    for (const target of [outside, '../other/x', join(dir, '../other/x'), 'link/x.txt', 'link/new.txt', 'x.txt', '~/notes.txt', `${dir}-twin/x`]) {
      expect(look(e, 'read', target)).toBe('ask');
      expect(look(e, 'grep', target)).toBe('ask');
    }
    await rm(outside, { recursive: true, force: true });
  });

  test('a project opened through a symlink works', async () => {
    const link = `${dir}-link`;
    await symlink(dir, link);
    expect(look(new PermissionEngine(cfg(), link), 'read', join(link, 'a.ts'))).toBe('allow');
    await rm(link);
  });

  test('files that look like secrets ask, also behind an innocent name', async () => {
    await writeFile(join(dir, '.env'), 'KEY=x');
    await symlink(join(dir, '.env'), join(dir, 'notes.txt'));
    const e = new PermissionEngine(cfg(), dir);
    for (const target of ['.env', '.env.local', 'config/server.PEM', 'id_ed25519', '.npmrc', 'secrets.yaml', 'credentials.json', '.ssh/known_hosts', '.aws/credentials', '.git/config', '.docker/config.json', 'infra/prod.tfvars', 'notes.txt']) {
      expect(look(e, 'read', target)).toBe('ask');
      expect(look(e, 'grep', target)).toBe('ask');
    }
  });

  test('the home folder and its parents are not a project', () => {
    const home = process.env.HOME;
    process.env.HOME = join(dir, 'home/me');
    try {
      expect(look(new PermissionEngine(cfg(), join(dir, 'home/me')), 'read', 'notes.txt')).toBe('ask');
      expect(look(new PermissionEngine(cfg(), dir), 'read', 'notes.txt')).toBe('ask');
      expect(look(new PermissionEngine(cfg(), join(dir, 'home/me/app')), 'read', 'notes.txt')).toBe('allow');
    } finally {
      process.env.HOME = home;
    }
  });

  test('rules still win, and a search cannot get around a rule that limits reading', () => {
    const rule: PermissionRule = { action: 'read', pattern: './private/**', effect: 'deny' };
    for (const e of [new PermissionEngine(cfg([rule]), dir), new PermissionEngine(cfg([], [rule]), dir)]) {
      expect(look(e, 'read', 'private/a.ts')).toBe('deny');
      expect(look(e, 'read', 'src/a.ts')).toBe('allow');
      expect(look(e, 'grep', '.')).toBe('ask');
    }
  });

  test('"always allow" on a secret covers only that file', () => {
    expect(buildPattern('read', join(dir, 'secrets.json'), dir)).toBe('./secrets.json');
    expect(buildPattern('read', join(dir, 'config/.env'), dir)).toBe('./config/.env');
  });
});
