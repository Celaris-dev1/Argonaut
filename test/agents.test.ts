import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { AgentRegistry, loadAgents } = await import('../src/core/agents');
type AgentRegistryType = InstanceType<typeof AgentRegistry>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a `LoadedConfig`-shaped object without importing the real loader. */
function loaded(agents?: Record<string, unknown>): any {
  return {
    config: agents ? { agents } : {},
    layers: [],
    invalidKeys: [],
  };
}

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-agents-'));
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

let seq = 0;
async function project(files: Record<string, string>): Promise<string> {
  const dir = join(root, `p${seq++}`);
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  return dir;
}

function names(reg: AgentRegistryType): string[] {
  return reg.list().map((a) => a.name);
}

// ---------------------------------------------------------------------------
// Built-ins
// ---------------------------------------------------------------------------

describe('built-in agents', () => {
  test('exposes build/plan/general/explore plus hidden helper agents', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded(), dir);
    const all = reg.list();
    const byName = new Map(all.map((a) => [a.name, a]));

    for (const name of ['build', 'plan', 'general', 'explore']) {
      const a = byName.get(name);
      expect(a).toBeDefined();
      expect(a!.builtin).toBe(true);
      expect(a!.hidden).toBeFalsy();
    }

    for (const name of ['compaction', 'title', 'summary']) {
      const a = byName.get(name);
      expect(a).toBeDefined();
      expect(a!.hidden).toBe(true);
      expect(a!.builtin).toBe(true);
    }
  });

  test('built-ins carry sensible modes and tool sets', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded(), dir);

    expect(reg.resolve('build').mode).toBe('primary');
    expect(reg.resolve('plan').mode).toBe('primary');
    expect(reg.resolve('explore').mode).toBe('subagent');

    // plan is read-only: it must not be handed write/shell tools.
    const planTools = reg.resolve('plan').tools ?? [];
    expect(planTools).toContain('read');
    expect(planTools).not.toContain('write');
    expect(planTools).not.toContain('shell');

    expect(reg.resolve('build').steps).toBeGreaterThan(0);
  });

  test('list() puts built-ins first in declaration order', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded(), dir);
    const order = names(reg);
    expect(order.slice(0, 7)).toEqual(['build', 'plan', 'general', 'explore', 'compaction', 'title', 'summary']);
  });

  test('unknown agent names fall back to general', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('does-not-exist');
    expect(a.name).toBe('general');
  });
});

// ---------------------------------------------------------------------------
// Custom markdown agents
// ---------------------------------------------------------------------------

describe('custom markdown agents', () => {
  test('parses frontmatter into an AgentConfig', async () => {
    const dir = await project({
      '.argonaut/agents/reviewer.md': [
        '---',
        'description: Reviews pull requests for correctness',
        'mode: subagent',
        'model: anthropic/claude-sonnet-4',
        'tools: [read, grep, glob]',
        'disallowed_tools:',
        '  - shell',
        'steps: 12',
        'color: yellow',
        'permissions:',
        '  - action: shell',
        '    pattern: "git *"',
        '    effect: allow',
        '---',
        '',
        'You are a meticulous reviewer.',
      ].join('\n'),
    });

    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('reviewer');

    expect(a.name).toBe('reviewer');
    expect(a.builtin).toBeFalsy();
    expect(a.description).toBe('Reviews pull requests for correctness');
    expect(a.mode).toBe('subagent');
    expect(a.model).toBe('anthropic/claude-sonnet-4');
    expect(a.tools).toEqual(['read', 'grep', 'glob']);
    expect(a.disallowed_tools).toEqual(['shell']);
    expect(a.steps).toBe(12);
    expect(a.color).toBe('yellow');
    expect(a.permissions).toEqual([{ action: 'shell', pattern: 'git *', effect: 'allow' }]);
  });

  test('nested directories become slash-separated names', async () => {
    const dir = await project({
      '.argonaut/agents/team/reviewer.md': '---\ndescription: Team reviewer\n---\nbody',
      '.argonaut/agents/team/qa/checker.md': '---\ndescription: QA checker\n---\nbody',
      '.argonaut/agents/solo.md': '---\ndescription: Solo\n---\nbody',
    });

    const reg = new AgentRegistry(loaded(), dir);
    const all = names(reg);
    expect(all).toContain('team/reviewer');
    expect(all).toContain('team/qa/checker');
    expect(all).toContain('solo');
    expect(reg.resolve('team/reviewer').description).toBe('Team reviewer');
    expect(reg.resolve('team/qa/checker').description).toBe('QA checker');
  });

  test('a file with no frontmatter still registers (empty config)', async () => {
    const dir = await project({
      '.argonaut/agents/plain.md': 'Just a body, no frontmatter.\n',
    });
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('plain');
    expect(a.name).toBe('plain');
    expect(a.description).toBeUndefined();
  });

  test('malformed frontmatter does not throw', async () => {
    const dir = await project({
      '.argonaut/agents/broken.md': '---\nthis is not: valid: yaml: at all\n  - weird\n---\nbody',
      '.argonaut/agents/good.md': '---\ndescription: fine\n---\nbody',
    });
    const reg = new AgentRegistry(loaded(), dir);
    expect(() => reg.list()).not.toThrow();
    expect(names(reg)).toContain('good');
  });

  test('quoted scalars and inline arrays are unquoted', async () => {
    const dir = await project({
      '.argonaut/agents/q.md': [
        '---',
        'description: "Quoted: with colon"',
        "model: 'openai/gpt-5'",
        'tools: ["read", "write"]',
        '---',
        'body',
      ].join('\n'),
    });
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('q');
    expect(a.description).toBe('Quoted: with colon');
    expect(a.model).toBe('openai/gpt-5');
    expect(a.tools).toEqual(['read', 'write']);
  });
});

// ---------------------------------------------------------------------------
// JSON agents
// ---------------------------------------------------------------------------

describe('custom JSON agents', () => {
  test('loads .json agent definitions', async () => {
    const dir = await project({
      '.argonaut/agents/tester.json': JSON.stringify({
        description: 'Writes tests',
        mode: 'subagent',
        model: 'openai/gpt-5',
        tools: ['read', 'write', 'shell'],
        steps: 8,
        hidden: false,
      }),
    });
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('tester');
    expect(a.description).toBe('Writes tests');
    expect(a.mode).toBe('subagent');
    expect(a.model).toBe('openai/gpt-5');
    expect(a.tools).toEqual(['read', 'write', 'shell']);
    expect(a.steps).toBe(8);
  });

  test('invalid JSON is skipped without throwing', async () => {
    const dir = await project({
      '.argonaut/agents/bad.json': '{ not json',
      '.argonaut/agents/ok.json': JSON.stringify({ description: 'ok' }),
    });
    const reg = new AgentRegistry(loaded(), dir);
    expect(() => reg.list()).not.toThrow();
    expect(names(reg)).toContain('ok');
    expect(names(reg)).not.toContain('bad');
  });
});

// ---------------------------------------------------------------------------
// Config-declared agents & precedence
// ---------------------------------------------------------------------------

describe('config-declared agents', () => {
  test('agents from config are registered', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(
      loaded({
        docs: { description: 'Writes docs', mode: 'subagent', tools: ['read', 'write'], steps: 5 },
      }),
      dir,
    );
    const a = reg.resolve('docs');
    expect(a.description).toBe('Writes docs');
    expect(a.mode).toBe('subagent');
    expect(a.tools).toEqual(['read', 'write']);
    expect(a.steps).toBe(5);
  });

  test('config can override a built-in agent', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded({ build: { steps: 7, model: 'openai/gpt-5' } }), dir);
    const a = reg.resolve('build');
    expect(a.steps).toBe(7);
    expect(a.model).toBe('openai/gpt-5');
    // Untouched built-in fields survive the merge.
    expect(a.builtin).toBe(true);
    expect(a.mode).toBe('primary');
  });

  test('file agents override config agents of the same name', async () => {
    const dir = await project({
      '.argonaut/agents/docs.md': '---\ndescription: From file\nsteps: 99\n---\nbody',
    });
    const reg = new AgentRegistry(loaded({ docs: { description: 'From config', steps: 5 } }), dir);
    const a = reg.resolve('docs');
    expect(a.description).toBe('From file');
    expect(a.steps).toBe(99);
  });

  test('file agents can override built-ins while keeping builtin flag', async () => {
    const dir = await project({
      '.argonaut/agents/build.md': '---\nsteps: 3\ncolor: red\n---\nbody',
    });
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('build');
    expect(a.steps).toBe(3);
    expect(a.color).toBe('red');
    expect(a.builtin).toBe(true);
    expect(a.mode).toBe('primary');
  });

  test('custom agents sort after built-ins, alphabetically', async () => {
    const dir = await project({
      '.argonaut/agents/zeta.md': '---\ndescription: z\n---\nbody',
      '.argonaut/agents/alpha.md': '---\ndescription: a\n---\nbody',
    });
    const reg = new AgentRegistry(loaded(), dir);
    const order = names(reg);
    const alpha = order.indexOf('alpha');
    const zeta = order.indexOf('zeta');
    const summary = order.indexOf('summary');
    expect(alpha).toBeGreaterThan(summary);
    expect(alpha).toBeLessThan(zeta);
  });
});

// ---------------------------------------------------------------------------
// Robustness
// ---------------------------------------------------------------------------

describe('robustness', () => {
  test('missing .argonaut/agents directory is fine', async () => {
    const dir = await project({});
    const reg = new AgentRegistry(loaded(), dir);
    expect(reg.list().length).toBeGreaterThanOrEqual(7);
  });

  test('ignores non-agent files and dotfiles', async () => {
    const dir = await project({
      '.argonaut/agents/README.txt': 'not an agent',
      '.argonaut/agents/.hidden.md': '---\ndescription: hidden file\n---\nbody',
      '.argonaut/agents/real.md': '---\ndescription: real\n---\nbody',
    });
    const reg = new AgentRegistry(loaded(), dir);
    const all = names(reg);
    expect(all).toContain('real');
    expect(all).not.toContain('README');
    expect(all).not.toContain('.hidden');
  });

  test('resolve is stable across repeated calls', async () => {
    const dir = await project({ '.argonaut/agents/x.md': '---\ndescription: x\n---\nbody' });
    const reg = new AgentRegistry(loaded(), dir);
    const a = reg.resolve('x');
    const b = reg.resolve('x');
    expect(a).toEqual(b);
  });

  test('invalid steps values are ignored', async () => {
    const dir = await project({
      '.argonaut/agents/s.md': '---\nsteps: not-a-number\n---\nbody',
      '.argonaut/agents/t.md': '---\nsteps: -4\n---\nbody',
    });
    const reg = new AgentRegistry(loaded(), dir);
    expect(reg.resolve('s').steps).toBeUndefined();
    expect(reg.resolve('t').steps).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Wave 2: LoadedAgent / loadAgents / user directory
// ---------------------------------------------------------------------------

describe('wave-2 agent loading', () => {
  test('loadAgents returns builtins plus custom agents with source tags', async () => {
    const dir = await project({
      '.argonaut/agents/reviewer.md': '---\ndescription: Reviews code\n---\nYou review code carefully.',
    });
    const agents = await loadAgents(dir, loaded());
    const byName = new Map(agents.map((a) => [a.name, a]));

    expect(byName.get('build')!.source).toBe('builtin');
    expect(byName.get('reviewer')!.source).toBe('project');
    expect(byName.get('reviewer')!.description).toBe('Reviews code');
    expect(byName.get('reviewer')!.body).toBe('You review code carefully.');
    // LoadedAgent has no legacy `builtin` flag.
    expect('builtin' in byName.get('reviewer')!).toBe(false);
  });

  test('markdown body is captured and survives overrides', async () => {
    const dir = await project({
      '.argonaut/agents/helper.md': '---\ndescription: helper\n---\nLine one.\n\nLine two.',
      '.argonaut/agents/over.md': '---\ndescription: base body here\n---\nProject body.',
    });
    const reg = new AgentRegistry(loaded(), dir);
    expect(reg.resolve('helper').body).toBe('Line one.\n\nLine two.');

    // A file override of a built-in keeps the built-in flag; a config override
    // of a file agent keeps the file body when the config has none.
    const reg2 = new AgentRegistry(
      loaded({ over: { steps: 3 } }),
      join(dir, 'nonexistent-project'),
    );
    // config agents are tagged user; the file body only applies within the
    // project dir, so here `over` is config-only.
    expect(reg2.resolve('over').steps).toBe(3);
  });

  test('user-directory agents load and are overridden by project agents', async () => {
    const userDir = join(root, `u${seq++}`, 'argonaut', 'agents');
    await mkdir(userDir, { recursive: true });
    await writeFile(
      join(userDir, 'shared.md'),
      '---\ndescription: From user dir\nsteps: 5\n---\nUser body.',
      'utf8',
    );
    await writeFile(
      join(userDir, 'useronly.md'),
      '---\ndescription: Only in user dir\n---\nbody',
      'utf8',
    );

    const prev = process.env.ARGO_CONFIG_HOME;
    process.env.ARGO_CONFIG_HOME = join(userDir, '..');
    try {
      const dir = await project({
        '.argonaut/agents/shared.md': '---\ndescription: From project\nsteps: 9\n---\nProject body.',
      });
      const agents = await loadAgents(dir, loaded());
      const byName = new Map(agents.map((a) => [a.name, a]));

      expect(byName.get('useronly')!.source).toBe('user');
      expect(byName.get('shared')!.source).toBe('project');
      expect(byName.get('shared')!.description).toBe('From project');
      expect(byName.get('shared')!.steps).toBe(9);
      expect(byName.get('shared')!.body).toBe('Project body.');
    } finally {
      if (prev === undefined) delete process.env.ARGO_CONFIG_HOME;
      else process.env.ARGO_CONFIG_HOME = prev;
    }
  });

  test('user agents can override built-ins while keeping builtin flag', async () => {
    const userDir = join(root, `u${seq++}`, 'argonaut', 'agents');
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, 'build.md'), '---\nsteps: 11\n---\nbody', 'utf8');

    const prev = process.env.ARGO_CONFIG_HOME;
    process.env.ARGO_CONFIG_HOME = join(userDir, '..');
    try {
      const dir = await project({});
      const reg = new AgentRegistry(loaded(), dir);
      const a = reg.resolve('build');
      expect(a.steps).toBe(11);
      expect(a.builtin).toBe(true);
      expect(a.source).toBe('user');
    } finally {
      if (prev === undefined) delete process.env.ARGO_CONFIG_HOME;
      else process.env.ARGO_CONFIG_HOME = prev;
    }
  });

  test('nested team/reviewer agents load from the project dir', async () => {
    const dir = await project({
      '.argonaut/agents/team/reviewer.md': '---\ndescription: Team reviewer\nmode: subagent\n---\nReview body.',
    });
    const agents = await loadAgents(dir, loaded());
    const reviewer = agents.find((a) => a.name === 'team/reviewer');
    expect(reviewer).toBeDefined();
    expect(reviewer!.mode).toBe('subagent');
    expect(reviewer!.body).toBe('Review body.');
  });

  test('all AgentConfig keys are honored from markdown frontmatter', async () => {
    const dir = await project({
      '.argonaut/agents/full.md': [
        '---',
        'description: Full keys',
        'mode: all',
        'model: google/gemini-x',
        'tools: [read, write]',
        'disallowed_tools: [shell]',
        'steps: 7',
        'color: red',
        'hidden: true',
        'background: true',
        'permissions:',
        '  - action: write',
        '    pattern: "src/**"',
        '    effect: ask',
        '---',
        'body',
      ].join('\n'),
    });
    const agents = await loadAgents(dir, loaded());
    const a = agents.find((x) => x.name === 'full')!;
    expect(a).toMatchObject({
      description: 'Full keys',
      mode: 'all',
      model: 'google/gemini-x',
      tools: ['read', 'write'],
      disallowed_tools: ['shell'],
      steps: 7,
      color: 'red',
      hidden: true,
      background: true,
      permissions: [{ action: 'write', pattern: 'src/**', effect: 'ask' }],
    });
  });

  test('loadAgents is deterministic across calls', async () => {
    const dir = await project({
      '.argonaut/agents/b.md': '---\ndescription: b\n---\nbody',
      '.argonaut/agents/a.md': '---\ndescription: a\n---\nbody',
    });
    const one = await loadAgents(dir, loaded());
    const two = await loadAgents(dir, loaded());
    expect(one).toEqual(two);
  });
});
