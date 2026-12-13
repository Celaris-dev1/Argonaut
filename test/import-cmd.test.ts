import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { importMain, parseToml, planImport } from '../src/cli/import';

let root: string;
let cwd: string;
let home: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-import-'));
  cwd = join(root, 'project');
  home = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await mkdir(home, { recursive: true });
  out = [];
  err = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(argv: string[] = [], extra: { dryRun?: boolean } = {}): Promise<number> {
  return importMain(argv, {
    cwd,
    env: { HOME: home },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...extra,
  });
}

async function put(base: string, rel: string, content: string): Promise<string> {
  const path = join(base, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
  return path;
}

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const settingsPath = () => join(cwd, '.argonaut', 'settings.json');
const readSettings = async (): Promise<any> =>
  JSON.parse(await readFile(settingsPath(), 'utf8'));

async function writeSkill(dir: string, name: string): Promise<void> {
  await put(dir, 'SKILL.md', `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`);
}

describe('argonaut import', () => {
  test('CLAUDE.md + .mcp.json -> AGENTS.md + .argonaut/settings.json, env stripped', async () => {
    await put(cwd, 'CLAUDE.md', '# Project rules\n\nUse bun test.\n');
    await put(
      cwd,
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_supersecretvalue123456' },
          },
          remote: {
            type: 'http',
            url: 'https://user:hunter2@example.com/mcp?api_key=abc123&x=1',
            headers: { Authorization: 'Bearer topsecret' },
          },
        },
      }),
    );

    expect(await run()).toBe(0);

    const agents = await readFile(join(cwd, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# Project rules');
    expect(agents).toContain('argonaut:imported');

    const settings = await readSettings();
    expect(settings.mcpServers).toBeUndefined();
    expect(settings.mcp.servers.github.command).toBe('npx');
    expect(settings.mcp.servers.github.env).toEqual({ GITHUB_TOKEN: '{env:GITHUB_TOKEN}' });
    expect(settings.mcp.servers.remote.url).toBe('https://user@example.com/mcp?x=1');
    expect(settings.mcp.servers.remote.headers).toBeUndefined();

    const everything = out.join('') + JSON.stringify(settings);
    expect(everything).not.toContain('ghp_supersecretvalue123456');
    expect(everything).not.toContain('hunter2');
    expect(everything).not.toContain('topsecret');
    expect(out.join('')).toContain('GITHUB_TOKEN');
    expect(out.join('')).toContain('env value stripped');
  });

  test('existing AGENTS.md is merged with a backup, and re-running is a no-op', async () => {
    await put(cwd, 'AGENTS.md', '# Mine\n\nKeep this.\n');
    await put(cwd, 'CLAUDE.md', '# From Claude\n\nImported rule.\n');

    expect(await run()).toBe(0);
    const merged = await readFile(join(cwd, 'AGENTS.md'), 'utf8');
    expect(merged).toContain('Keep this.');
    expect(merged).toContain('Imported rule.');
    expect(await readFile(join(cwd, 'AGENTS.md.bak'), 'utf8')).toBe('# Mine\n\nKeep this.\n');

    out = [];
    expect(await run()).toBe(0);
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toBe(merged);
    expect(await exists(join(cwd, 'AGENTS.md.bak-2'))).toBe(false);
    expect(out.join('')).toContain('already present in AGENTS.md');
  });

  test('existing settings keys and servers are preserved; new servers merge with backup', async () => {
    await put(
      cwd,
      join('.argonaut', 'settings.json'),
      JSON.stringify(
        { model: 'argo/sol', mcp: { servers: { mine: { command: 'mine-bin' } } } },
        null,
        2,
      ),
    );
    await put(
      cwd,
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          mine: { command: 'other-bin' },
          added: { command: 'added-bin' },
        },
      }),
    );

    expect(await run()).toBe(0);
    const settings = await readSettings();
    expect(settings.model).toBe('argo/sol');
    expect(settings.mcp.servers.mine.command).toBe('mine-bin');
    expect(settings.mcp.servers.added.command).toBe('added-bin');
    expect(out.join('')).toContain('kept as already defined');
    const backup = JSON.parse(await readFile(`${settingsPath()}.bak`, 'utf8'));
    expect(backup.mcp.servers.added).toBeUndefined();
  });

  test('--force overwrites a conflicting server (still backed up)', async () => {
    await put(
      cwd,
      join('.argonaut', 'settings.json'),
      JSON.stringify({ mcp: { servers: { mine: { command: 'old' } } } }),
    );
    await put(cwd, '.mcp.json', JSON.stringify({ mcpServers: { mine: { command: 'new' } } }));

    expect(await run(['--force'])).toBe(0);
    expect((await readSettings()).mcp.servers.mine.command).toBe('new');
    expect(await exists(`${settingsPath()}.bak`)).toBe(true);
  });

  test('Codex config.toml: [mcp_servers.*] parsed, secrets stripped, other keys reported', async () => {
    await put(cwd, 'AGENTS.md', '# Already native\n');
    await put(
      cwd,
      join('.codex', 'config.toml'),
      [
        'model = "gpt-5-codex"',
        'approval_policy = "on-request"',
        '',
        '[mcp_servers.filesystem]',
        'command = "npx"',
        'args = ["-y", "server-filesystem", "/tmp"]',
        'startup_timeout_sec = 15',
        '',
        '[mcp_servers.filesystem.env]',
        'API_KEY = "sk-1234567890abcdefghij"',
        '',
        '[mcp_servers.remote]',
        'url = "https://example.com/mcp"',
        'bearer_token_env_var = "REMOTE_TOKEN"',
        'enabled = false',
        '',
        '[model_providers.custom]',
        'env_key = "CUSTOM_API_KEY"',
        '',
      ].join('\n'),
    );

    expect(await run()).toBe(0);
    const settings = await readSettings();
    expect(settings.mcp.servers.filesystem).toEqual({
      command: 'npx',
      args: ['-y', 'server-filesystem', '/tmp'],
      timeoutMs: 15000,
      env: { API_KEY: '{env:API_KEY}' },
    });
    expect(settings.mcp.servers.remote.url).toBe('https://example.com/mcp');
    expect(settings.mcp.servers.remote.enabled).toBe(false);
    expect(out.join('')).not.toContain('sk-1234567890abcdefghij');
    expect(out.join('')).toContain('bearer_token_env_var');
    expect(out.join('')).toContain('model_providers.custom.env_key');
    expect(out.join('')).toContain('AGENTS.md already present');
    // AGENTS.md untouched, no backup made.
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toBe('# Already native\n');
    expect(await exists(join(cwd, 'AGENTS.md.bak'))).toBe(false);
  });

  test('.claude/settings.json: mcpServers imported, env/apiKeyHelper never imported', async () => {
    await put(
      cwd,
      join('.claude', 'settings.json'),
      JSON.stringify({
        model: 'opus',
        env: { ANTHROPIC_API_KEY: 'sk-ant-verysecretvalue' },
        apiKeyHelper: '/usr/local/bin/get-key',
        permissions: { allow: ['Bash(npm:*)'] },
        mcpServers: { local: { command: 'local-bin', args: ['--api-key', 'plainsecret', '--token=abc'] } },
      }),
    );

    expect(await run()).toBe(0);
    const settings = await readSettings();
    expect(settings.mcp.servers.local.args).toEqual(['--api-key', '***', '--token=***']);
    const everything = out.join('') + JSON.stringify(settings);
    expect(everything).not.toContain('sk-ant-verysecretvalue');
    expect(everything).not.toContain('plainsecret');
    expect(everything).not.toContain('get-key');
    expect(out.join('')).toContain('.claude/settings.json.env');
    expect(out.join('')).toContain('apiKeyHelper');
  });

  test('skills copied from project and home; .env inside a skill is not copied; existing skipped', async () => {
    await writeSkill(join(cwd, '.claude', 'skills', 'pdf-tools'), 'pdf-tools');
    await put(join(cwd, '.claude', 'skills', 'pdf-tools'), 'reference.md', 'notes');
    await put(join(cwd, '.claude', 'skills', 'pdf-tools'), '.env', 'SECRET=1');
    await writeSkill(join(home, '.codex', 'skills', 'deploy'), 'deploy');
    await writeSkill(join(cwd, '.argonaut', 'skills', 'deploy'), 'deploy');
    await put(join(cwd, '.argonaut', 'skills', 'deploy'), 'mine.md', 'keep me');

    expect(await run()).toBe(0);
    const target = join(cwd, '.argonaut', 'skills', 'pdf-tools');
    expect(await readFile(join(target, 'reference.md'), 'utf8')).toBe('notes');
    expect(await exists(join(target, '.env'))).toBe(false);
    expect(out.join('')).toContain('pdf-tools');
    // Existing deploy skill untouched.
    expect(await readFile(join(cwd, '.argonaut', 'skills', 'deploy', 'mine.md'), 'utf8')).toBe(
      'keep me',
    );
    expect(out.join('')).toContain('Skills skipped (already exist): deploy');
  });

  test('--force replaces an existing skill and backs the old one up', async () => {
    await writeSkill(join(cwd, '.claude', 'skills', 'deploy'), 'deploy');
    await writeSkill(join(cwd, '.argonaut', 'skills', 'deploy'), 'deploy');
    await put(join(cwd, '.argonaut', 'skills', 'deploy'), 'mine.md', 'old copy');

    expect(await run(['--force'])).toBe(0);
    expect(await exists(join(cwd, '.argonaut', 'skills', 'deploy', 'mine.md'))).toBe(false);
    expect(
      await readFile(join(cwd, '.argonaut', 'backups', 'skills', 'deploy', 'mine.md'), 'utf8'),
    ).toBe('old copy');
  });

  test('dry run (flag and io) writes nothing', async () => {
    await put(cwd, 'CLAUDE.md', '# Rules\n');
    await put(cwd, '.mcp.json', JSON.stringify({ mcpServers: { a: { command: 'a-bin' } } }));
    await writeSkill(join(cwd, '.claude', 'skills', 'one'), 'one');

    expect(await run(['--dry-run'])).toBe(0);
    expect(out.join('')).toContain('dry run');
    expect(out.join('')).toContain('create AGENTS.md from CLAUDE.md');

    out = [];
    expect(await run([], { dryRun: true })).toBe(0);
    expect(await exists(join(cwd, 'AGENTS.md'))).toBe(false);
    expect(await exists(join(cwd, '.argonaut'))).toBe(false);
  });

  test('planImport reports detection, actions and skipped secrets without writing', async () => {
    await put(cwd, 'CLAUDE.md', '# Rules\n');
    await put(home, join('.claude', 'settings.json'), JSON.stringify({
      mcpServers: { home: { command: 'home-bin', env: { KEY: 'secret' } } },
    }));

    const plan = await planImport(cwd, home);
    expect(plan.instructions.mode).toBe('create');
    expect(plan.instructions.sources).toEqual([join(cwd, 'CLAUDE.md')]);
    expect(plan.mcpServers.home?.env).toEqual({ KEY: '{env:KEY}' });
    expect(plan.detected.map((d) => d.label)).toContain('CLAUDE.md');
    expect(plan.detected.some((d) => d.scope === 'home')).toBe(true);
    expect(plan.actions.some((a) => a.kind === 'settings')).toBe(true);
    expect(plan.skipped.join('\n')).toContain('env value stripped');
    expect(JSON.stringify(plan)).not.toContain('"secret"');
    expect(await exists(join(cwd, 'AGENTS.md'))).toBe(false);
  });

  test('--no-home excludes home sources; --from filters the ecosystem', async () => {
    await put(home, join('.claude', 'settings.json'), JSON.stringify({
      mcpServers: { home: { command: 'home-bin' } },
    }));
    await put(cwd, join('.codex', 'config.toml'), '[mcp_servers.cx]\ncommand = "cx-bin"\n');

    expect(await run(['--no-home', '--from', 'codex'])).toBe(0);
    const settings = await readSettings();
    expect(Object.keys(settings.mcp.servers)).toEqual(['cx']);
  });

  test('home instructions are only a fallback when the project has none', async () => {
    await put(home, join('.claude', 'CLAUDE.md'), '# Personal prefs\n');
    expect(await run()).toBe(0);
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toContain('# Personal prefs');
  });

  test('malformed source JSON warns instead of crashing; other sources still import', async () => {
    await put(cwd, '.mcp.json', '{not json');
    await put(cwd, 'CLAUDE.md', '# Rules\n');

    expect(await run()).toBe(0);
    expect(out.join('')).toContain('Warning:');
    expect(out.join('')).toContain('.mcp.json');
    expect(await exists(join(cwd, 'AGENTS.md'))).toBe(true);
    expect(await exists(settingsPath())).toBe(false);
  });

  test('unparseable existing .argonaut/settings.json is left untouched and errors', async () => {
    await put(cwd, join('.argonaut', 'settings.json'), '{broken');
    await put(cwd, '.mcp.json', JSON.stringify({ mcpServers: { a: { command: 'a' } } }));

    expect(await run()).toBe(1);
    expect(await readFile(settingsPath(), 'utf8')).toBe('{broken');
    expect(err.join('')).toContain('left untouched');
  });

  test('nothing detected: friendly message, exit 0, nothing written', async () => {
    expect(await run()).toBe(0);
    expect(out.join('')).toContain('No Claude Code or Codex configuration found');
    expect(await readdir(cwd)).toEqual([]);
  });

  test('--json prints a parseable plan+result with no secrets', async () => {
    await put(cwd, '.mcp.json', JSON.stringify({
      mcpServers: { a: { command: 'a', env: { TOKEN: 'shhh-secret' } } },
    }));
    expect(await run(['--json'])).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.dryRun).toBe(false);
    expect(parsed.plan.mcpServers.a.env).toEqual({ TOKEN: '{env:TOKEN}' });
    expect(parsed.result.serversAdded).toEqual(['a']);
    expect(out.join('')).not.toContain('shhh-secret');
  });

  test('usage errors exit 2; --help exits 0', async () => {
    expect(await run(['--bogus'])).toBe(2);
    expect(err.join('')).toContain('unknown option');
    err = [];
    expect(await run(['--from', 'emacs'])).toBe(2);
    expect(await run(['--help'])).toBe(0);
    expect(out.join('')).toContain('argonaut import');
  });

  test('re-running with identical servers writes nothing; legacy mcpServers folds into mcp.servers', async () => {
    await put(
      cwd,
      join('.argonaut', 'settings.json'),
      JSON.stringify({ mcpServers: { legacy: { command: 'legacy-bin' } } }),
    );
    await put(cwd, '.mcp.json', JSON.stringify({ mcpServers: { a: { command: 'a-bin' } } }));

    expect(await run()).toBe(0);
    let settings = await readSettings();
    expect(settings.mcpServers).toBeUndefined();
    expect(settings.mcp.servers.legacy.command).toBe('legacy-bin');
    expect(settings.mcp.servers.a.command).toBe('a-bin');
    const first = await readFile(settingsPath(), 'utf8');

    out = [];
    expect(await run()).toBe(0);
    settings = await readSettings();
    expect(await readFile(settingsPath(), 'utf8')).toBe(first);
    expect(await exists(`${settingsPath()}.bak-2`)).toBe(false);
    expect(out.join('')).toContain('kept as already defined: a');
  });

  test('parseToml handles dotted/quoted keys, arrays, inline tables and comments', () => {
    const parsed = parseToml(
      [
        '# comment',
        '[mcp_servers."my.server"]',
        'command = "run" # trailing comment',
        'args = [',
        '  "--flag",',
        '  "value # not a comment",',
        ']',
        'env = { A = "1", B = "2" }',
        'enabled = true',
        'ratio = 1.5',
      ].join('\n'),
    );
    const servers = parsed.mcp_servers as Record<string, any>;
    expect(servers['my.server'].command).toBe('run');
    expect(servers['my.server'].args).toEqual(['--flag', 'value # not a comment']);
    expect(servers['my.server'].env).toEqual({ A: '1', B: '2' });
    expect(servers['my.server'].enabled).toBe(true);
  });
});
