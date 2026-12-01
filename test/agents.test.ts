import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Stub `src/core/errors.ts` — it is owned by another module and may not exist
// yet. The registry only needs `ArgoError` (with `.code`) and `Codes`.
// ---------------------------------------------------------------------------
const errorsPath = join(import.meta.dir, '..', 'src', 'core', 'errors.ts');
mock.module(errorsPath, () => {
  class ArgoError extends Error {
    constructor(
      public code: string,
      message: string,
      public cause?: unknown,
    ) {
      super(message);
      this.name = 'ArgoError';
    }
  }
  return {
    ArgoError,
    Codes: {
      ConfigInvalid: 'config.invalid',
      ProviderHttp: 'provider.http',
      ProviderStreamCut: 'provider.stream_cut',
      ProviderAuth: 'provider.auth',
      PermissionDenied: 'permission.denied',
      BudgetExceeded: 'budget.exceeded',
      TurnLimit: 'turn_limit.exceeded',
      ToolFailed: 'tool.failed',
      StaleFile: 'tool.stale_file',
      Abort: 'abort',
    },
  };
});

const { AgentRegistry } = await import('../src/core/agents');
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
