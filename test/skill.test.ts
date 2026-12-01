/**
 * Tests for the `skill` tool.
 *
 * Fully offline and deterministic: skill discovery is injected, so the suite
 * never touches the filesystem or the real skills loader (which another bot
 * owns). The tool context is a hand-rolled stub for the same reason.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError, Codes } from '../src/core/errors';
import type { Tool, ToolCtx } from '../src/tools/interface';
import {
  createSkillTool,
  registerSkillTool,
  skillTool,
  type SkillLike,
  type SkillToolInput,
} from '../src/tools/skill';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const reviewSkill: SkillLike = {
  name: 'review',
  description: 'Review a diff for bugs',
  whenToUse: 'the user asks for a code review',
  allowedTools: ['read', 'grep'],
  body: '# Review\n\nRead the diff and report issues.',
  dir: '/project/.argonaut/skills/review',
};

const commitSkill: SkillLike = {
  name: 'commit',
  description: 'Write a commit message',
  body: 'Write a conventional commit for $ARGUMENTS.',
  dir: '/project/.argonaut/skills/commit',
};

const hiddenSkill: SkillLike = {
  name: 'internal',
  description: 'Not for the model',
  userInvocable: false,
  body: 'secret instructions',
  dir: '/project/.argonaut/skills/internal',
};

const flaggedSkill: SkillLike = {
  name: 'flagged',
  description: 'Explicitly disabled',
  disableModelInvocation: true,
  body: 'flagged body',
  dir: '/project/.argonaut/skills/flagged',
};

const forkedSkill: SkillLike = {
  name: 'team/review',
  description: 'Team review',
  model: 'anthropic/claude-sonnet-4',
  contextFork: true,
  body: 'Team review body.',
  dir: '/project/.argonaut/skills/team/review',
};

const allSkills: SkillLike[] = [reviewSkill, commitSkill, hiddenSkill, flaggedSkill, forkedSkill];

/** Build a tool whose loader returns a fixed list and records calls. */
function toolWith(skills: SkillLike[]) {
  const calls: string[] = [];
  const tool = createSkillTool({
    loadSkills: async (cwd) => {
      calls.push(cwd);
      return skills;
    },
  });
  return { tool, calls };
}

function ctx(overrides: Partial<ToolCtx> = {}): ToolCtx {
  const progress: string[] = [];
  const base = {
    sessionId: 'ses_test',
    cwd: '/project',
    signal: new AbortController().signal,
    permissions: {} as ToolCtx['permissions'],
    config: { config: {}, layers: [], invalidKeys: [] } as unknown as ToolCtx['config'],
    bus: {} as ToolCtx['bus'],
    snapshot: {} as ToolCtx['snapshot'],
    sessions: {} as ToolCtx['sessions'],
    emitProgress: (text: string) => progress.push(text),
    ...overrides,
  } as ToolCtx;
  (base as unknown as { progress: string[] }).progress = progress;
  return base;
}

async function rejection(p: Promise<unknown>): Promise<ArgoError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    return err as ArgoError;
  }
  throw new Error('expected the skill tool to reject');
}

/* ------------------------------------------------------------------ */
/* Metadata                                                            */
/* ------------------------------------------------------------------ */

describe('skill tool metadata', () => {
  test('name, description and schema are well formed', () => {
    expect(skillTool.name).toBe('skill');
    expect(skillTool.description.length).toBeGreaterThan(20);
    expect(skillTool.isReadOnly).toBe(true);
    expect(skillTool.concurrencySafe).toBe(true);
    expect(skillTool.schema.type).toBe('object');
    expect(skillTool.schema.required).toEqual(['id']);
    const props = skillTool.schema.properties as Record<string, any>;
    expect(props.id.type).toBe('string');
    expect(props.args.type).toBe('string');
    expect(skillTool.schema.additionalProperties).toBe(false);
  });

  test('createSkillTool returns an independent tool instance', () => {
    const a = createSkillTool({ loadSkills: async () => [] });
    const b = createSkillTool({ loadSkills: async () => [] });
    expect(a).not.toBe(b);
    expect(a.name).toBe('skill');
  });
});

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

describe('skill tool loading', () => {
  test('returns the SKILL.md body for a known skill', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'review' }, ctx());
    expect(out.text).toContain('# Review');
    expect(out.text).toContain('Read the diff and report issues.');
    expect(out.text).toContain('Skill: review');
    expect(out.spilledToFile).toBeUndefined();
  });

  test('includes allowed tools metadata', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'review' }, ctx());
    expect(out.text).toContain('Allowed tools: read, grep');
  });

  test('includes preferred model and fork metadata', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'team/review' }, ctx());
    expect(out.text).toContain('Preferred model: anthropic/claude-sonnet-4');
    expect(out.text).toContain('Runs in a forked context.');
  });

  test('loads skills from the context cwd', async () => {
    const { tool, calls } = toolWith(allSkills);
    await tool.execute({ id: 'review' }, ctx({ cwd: '/somewhere/else' }));
    expect(calls).toEqual(['/somewhere/else']);
  });

  test('matches ids case-insensitively', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'REVIEW' }, ctx());
    expect(out.text).toContain('# Review');
  });

  test('tolerates a leading slash on the id', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: '/review' }, ctx());
    expect(out.text).toContain('# Review');
  });

  test('trims surrounding whitespace on the id', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: '  review  ' }, ctx());
    expect(out.text).toContain('# Review');
  });

  test('emits progress naming the loaded skill', async () => {
    const { tool } = toolWith(allSkills);
    const c = ctx();
    await tool.execute({ id: 'review' }, c);
    const progress = (c as unknown as { progress: string[] }).progress;
    expect(progress).toEqual(['Loaded skill: review']);
  });

  test('nested skill ids resolve', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'team/review' }, ctx());
    expect(out.text).toContain('Team review body.');
  });
});

/* ------------------------------------------------------------------ */
/* Model invocation gating                                             */
/* ------------------------------------------------------------------ */

describe('disable-model-invocation', () => {
  test('refuses a skill with userInvocable: false', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 'internal' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('disable-model-invocation');
    expect(err.message).toContain('internal');
  });

  test('refuses a skill with an explicit disableModelInvocation flag', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 'flagged' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('disable-model-invocation');
  });

  test('does not leak the body of a disabled skill', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 'internal' }, ctx()));
    expect(err.message).not.toContain('secret instructions');
  });

  test('disabled skills are omitted from the unknown-skill hint', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 'nope' }, ctx()));
    expect(err.message).toContain('unknown skill "nope"');
    expect(err.message).toContain('review');
    expect(err.message).not.toContain('internal');
    expect(err.message).not.toContain('flagged');
  });
});

/* ------------------------------------------------------------------ */
/* Frontmatter sniffing for disable-model-invocation                    */
/* ------------------------------------------------------------------ */

describe('disable-model-invocation frontmatter', () => {
  function skillDir(frontmatter: string): string {
    const root = mkdtempSync(join(tmpdir(), 'argo-skill-'));
    const dir = join(root, 'skill');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\nBody text.\n`);
    return dir;
  }

  test('a SKILL.md with disable-model-invocation: true is refused', async () => {
    const dir = skillDir('name: sniffed\ndisable-model-invocation: true');
    try {
      const { tool } = toolWith([{ name: 'sniffed', body: 'Body text.', dir }]);
      const err = await rejection(tool.execute({ id: 'sniffed' }, ctx()));
      expect(err.code).toBe(Codes.ToolFailed);
      expect(err.message).toContain('disable-model-invocation');
    } finally {
      rmSync(join(dir, '..'), { recursive: true, force: true });
    }
  });

  test('a SKILL.md without the flag stays loadable', async () => {
    const dir = skillDir('name: open\ndescription: fine');
    try {
      const { tool } = toolWith([{ name: 'open', body: 'Body text.', dir }]);
      const out = await tool.execute({ id: 'open' }, ctx());
      expect(out.text).toContain('Body text.');
    } finally {
      rmSync(join(dir, '..'), { recursive: true, force: true });
    }
  });

  test('a missing SKILL.md is treated as enabled', async () => {
    const { tool } = toolWith([{ name: 'ghost', body: 'ghost body', dir: '/nonexistent/skill' }]);
    const out = await tool.execute({ id: 'ghost' }, ctx());
    expect(out.text).toContain('ghost body');
  });

  test('an explicit userInvocable: true wins over the file', async () => {
    const dir = skillDir('name: forced\ndisable-model-invocation: true');
    try {
      const { tool } = toolWith([{ name: 'forced', body: 'b', dir, userInvocable: true }]);
      const out = await tool.execute({ id: 'forced' }, ctx());
      expect(out.text).toContain('b');
    } finally {
      rmSync(join(dir, '..'), { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Unknown skills                                                      */
/* ------------------------------------------------------------------ */

describe('unknown skills', () => {
  test('unknown id fails with tool.failed and lists available skills', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 'missing' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('unknown skill "missing"');
    expect(err.message).toContain('review');
  });

  test('empty skill list produces a helpful message', async () => {
    const { tool } = toolWith([]);
    const err = await rejection(tool.execute({ id: 'x' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('No skills are available.');
  });
});

/* ------------------------------------------------------------------ */
/* Argument substitution                                               */
/* ------------------------------------------------------------------ */

describe('argument substitution', () => {
  test('$ARGUMENTS receives the raw argument string', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'commit', args: 'fix: handle nulls' }, ctx());
    expect(out.text).toContain('Write a conventional commit for fix: handle nulls.');
  });

  test('positional $1/$2 are filled from a quoted string', async () => {
    const skill: SkillLike = {
      name: 'pos',
      body: 'first=$1 second=$2',
      dir: '/s',
    };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'pos', args: 'alpha "beta gamma"' }, ctx());
    expect(out.text).toContain('first=alpha second=beta gamma');
  });

  test('missing positional placeholders collapse to empty', async () => {
    const skill: SkillLike = { name: 'pos', body: 'a=$1 b=$2', dir: '/s' };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'pos', args: 'only' }, ctx());
    expect(out.text).toContain('a=only b=');
  });

  test('{{name}} placeholders are filled from an object payload', async () => {
    const skill: SkillLike = { name: 'named', body: 'Hello {{who}}, count {{n}}', dir: '/s' };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'named', args: { who: 'Ada', n: 3 } }, ctx());
    expect(out.text).toContain('Hello Ada, count 3');
  });

  test('unknown {{name}} placeholders are left untouched', async () => {
    const skill: SkillLike = { name: 'named', body: 'keep {{missing}}', dir: '/s' };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'named', args: { other: 'x' } }, ctx());
    expect(out.text).toContain('keep {{missing}}');
  });

  test('arguments are appended when the body has no placeholder', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'review', args: 'focus on auth' }, ctx());
    expect(out.text).toContain('## Arguments');
    expect(out.text).toContain('focus on auth');
  });

  test('no arguments means no Arguments section', async () => {
    const { tool } = toolWith(allSkills);
    const out = await tool.execute({ id: 'review' }, ctx());
    expect(out.text).not.toContain('## Arguments');
  });

  test('a literal $100 is not treated as a positional placeholder', async () => {
    const skill: SkillLike = { name: 'money', body: 'costs $100 total', dir: '/s' };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'money', args: 'x' }, ctx());
    expect(out.text).toContain('costs $100 total');
  });

  test('array arguments are joined positionally', async () => {
    const skill: SkillLike = { name: 'pos', body: '$1/$2', dir: '/s' };
    const { tool } = toolWith([skill]);
    const out = await tool.execute({ id: 'pos', args: ['a', 'b'] }, ctx());
    expect(out.text).toContain('a/b');
  });
});

/* ------------------------------------------------------------------ */
/* Validation & cancellation                                           */
/* ------------------------------------------------------------------ */

describe('input validation', () => {
  test('missing id fails with tool.failed', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({} as SkillToolInput, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('"id" must be a string');
  });

  test('non-string id fails with tool.failed', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: 42 as unknown as string }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
  });

  test('empty id fails with tool.failed', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(tool.execute({ id: '   ' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('must not be empty');
  });

  test('non-string/array/object args fail with tool.failed', async () => {
    const { tool } = toolWith(allSkills);
    const err = await rejection(
      tool.execute({ id: 'review', args: 7 as unknown as string }, ctx()),
    );
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('"args" must be');
  });
});

describe('cancellation', () => {
  test('an already-aborted signal throws abort before loading', async () => {
    const { tool, calls } = toolWith(allSkills);
    const ac = new AbortController();
    ac.abort();
    const err = await rejection(tool.execute({ id: 'review' }, ctx({ signal: ac.signal })));
    expect(err.code).toBe(Codes.Abort);
    expect(calls).toEqual([]);
  });

  test('aborting during loading throws abort', async () => {
    const ac = new AbortController();
    const tool = createSkillTool({
      loadSkills: async () => {
        ac.abort();
        return allSkills;
      },
    });
    const err = await rejection(tool.execute({ id: 'review' }, ctx({ signal: ac.signal })));
    expect(err.code).toBe(Codes.Abort);
  });
});

/* ------------------------------------------------------------------ */
/* Loader failures                                                     */
/* ------------------------------------------------------------------ */

describe('loader failures', () => {
  test('a throwing loader surfaces as tool.failed', async () => {
    const tool = createSkillTool({
      loadSkills: async () => {
        throw new Error('boom');
      },
    });
    const err = await rejection(tool.execute({ id: 'review' }, ctx()));
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('failed to load skills');
  });

  test('an ArgoError from the loader is preserved', async () => {
    const tool = createSkillTool({
      loadSkills: async () => {
        throw new ArgoError(Codes.ConfigInvalid, 'bad skill frontmatter');
      },
    });
    const err = await rejection(tool.execute({ id: 'review' }, ctx()));
    expect(err.code).toBe(Codes.ConfigInvalid);
  });
});

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

describe('registerSkillTool', () => {
  test('adds the tool to a registry', () => {
    const added: Tool[] = [];
    registerSkillTool({ add: (t) => added.push(t) });
    expect(added).toHaveLength(1);
    expect(added[0]!.name).toBe('skill');
  });
});
