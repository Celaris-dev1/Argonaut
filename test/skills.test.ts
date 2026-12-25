import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSkills, watchSkills, type Skill } from '../src/core/skills';

/* ------------------------------------------------------------------ */
/* harness                                                             */
/* ------------------------------------------------------------------ */

let root: string;
let home: string;
const savedEnv: Record<string, string | undefined> = {};

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'ARGONAUT_CONFIG_DIR'] as const;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-skills-'));
  home = join(root, 'home');
  await mkdir(home, { recursive: true });

  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.ARGONAUT_CONFIG_DIR;
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content, 'utf8');
}

function byName(skills: Skill[], name: string): Skill | undefined {
  return skills.find((s) => s.name === name);
}

/* ------------------------------------------------------------------ */
/* tests                                                               */
/* ------------------------------------------------------------------ */

describe('loadSkills', () => {
  test('returns an empty list when nothing is installed', async () => {
    expect(await loadSkills(root)).toEqual([]);
  });

  test('parses frontmatter and body from .argonaut/skills/<name>/SKILL.md', async () => {
    await write(
      join(root, '.argonaut', 'skills', 'pdf-tools', 'SKILL.md'),
      [
        '---',
        'name: pdf-tools',
        'description: Work with PDF files',
        'when-to-use: when the user mentions a .pdf',
        'allowed-tools: [read, write, shell]',
        'model: anthropic/claude-sonnet-4',
        'context-fork: true',
        'user-invocable: false',
        '---',
        '',
        '# PDF tools',
        '',
        'Use `pdftotext` to extract text.',
        '',
      ].join('\n'),
    );

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);

    const skill = skills[0]!;
    expect(skill.name).toBe('pdf-tools');
    expect(skill.description).toBe('Work with PDF files');
    expect(skill.whenToUse).toBe('when the user mentions a .pdf');
    expect(skill.allowedTools).toEqual(['read', 'write', 'shell']);
    expect(skill.model).toBe('anthropic/claude-sonnet-4');
    expect(skill.contextFork).toBe(true);
    expect(skill.userInvocable).toBe(false);
    expect(skill.body).toBe('# PDF tools\n\nUse `pdftotext` to extract text.');
    expect(skill.dir).toBe(join(root, '.argonaut', 'skills', 'pdf-tools'));
  });

  test('falls back to the directory name when frontmatter omits name', async () => {
    await write(join(root, '.argonaut', 'skills', 'my skill', 'SKILL.md'), 'Just a body.\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('my-skill');
    expect(skills[0]!.body).toBe('Just a body.');
    expect(skills[0]!.description).toBeUndefined();
  });

  test('treats a file without frontmatter as pure body', async () => {
    await write(join(root, '.argonaut', 'skills', 'plain', 'SKILL.md'), '---\nnot closed\nbody\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.body).toBe('---\nnot closed\nbody');
  });

  test('accepts a lowercase skill.md filename', async () => {
    await write(join(root, '.argonaut', 'skills', 'lower', 'skill.md'), '---\ndescription: lower\n---\nbody\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('lower');
    expect(skills[0]!.description).toBe('lower');
  });

  test('lists supporting files next to SKILL.md, sorted and hidden-free', async () => {
    const dir = join(root, '.argonaut', 'skills', 'with-files');
    await write(join(dir, 'SKILL.md'), '---\nname: with-files\n---\nbody\n');
    await write(join(dir, 'reference.md'), 'ref\n');
    await write(join(dir, 'scripts', 'run.sh'), 'echo hi\n');
    await write(join(dir, '.hidden'), 'nope\n');
    await write(join(dir, 'node_modules', 'dep', 'index.js'), 'nope\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.files).toEqual(['reference.md', 'scripts/run.sh']);
  });

  test('reads compat layouts: .claude/skills and .opencode/skills', async () => {
    await write(join(root, '.claude', 'skills', 'claude-skill', 'SKILL.md'), '---\nname: claude-skill\n---\nfrom claude\n');
    await write(join(root, '.opencode', 'skills', 'oc-skill', 'SKILL.md'), '---\nname: oc-skill\n---\nfrom opencode\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['claude-skill', 'oc-skill']);
    expect(byName(skills, 'claude-skill')!.body).toBe('from claude');
    expect(byName(skills, 'oc-skill')!.body).toBe('from opencode');
  });

  test('reads the singular .opencode/skill layout', async () => {
    await write(join(root, '.opencode', 'skill', 'single', 'SKILL.md'), '---\nname: single\n---\nbody\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['single']);
  });

  test('project skills shadow user-level skills with the same name', async () => {
    await write(join(home, '.config', 'argonaut', 'skills', 'shared', 'SKILL.md'), '---\nname: shared\n---\nuser version\n');
    await write(join(root, '.argonaut', 'skills', 'shared', 'SKILL.md'), '---\nname: shared\n---\nproject version\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.body).toBe('project version');
  });

  test('native .argonaut layout shadows compat layouts at the same level', async () => {
    await write(join(root, '.claude', 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\nclaude\n');
    await write(join(root, '.argonaut', 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\nargonaut\n');

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.body).toBe('argonaut');
  });

  test('loads user-level skills from the config dir and ~/.claude', async () => {
    await write(join(home, '.config', 'argonaut', 'skills', 'user-a', 'SKILL.md'), '---\nname: user-a\n---\na\n');
    await write(join(home, '.claude', 'skills', 'user-b', 'SKILL.md'), '---\nname: user-b\n---\nb\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['user-a', 'user-b']);
  });

  test('honours ARGONAUT_CONFIG_DIR for the user skills root', async () => {
    const custom = join(root, 'custom-config');
    process.env.ARGONAUT_CONFIG_DIR = custom;
    await write(join(custom, 'skills', 'custom', 'SKILL.md'), '---\nname: custom\n---\ncustom body\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['custom']);
  });

  test('honours XDG_CONFIG_HOME when ARGONAUT_CONFIG_DIR is unset', async () => {
    const xdg = join(root, 'xdg');
    process.env.XDG_CONFIG_HOME = xdg;
    await write(join(xdg, 'argonaut', 'skills', 'xdg-skill', 'SKILL.md'), '---\nname: xdg-skill\n---\nx\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['xdg-skill']);
  });

  test('accepts flat <name>.md files in a skills root', async () => {
    await write(join(root, '.argonaut', 'skills', 'flat.md'), '---\ndescription: flat skill\n---\nflat body\n');
    await write(join(root, '.argonaut', 'skills', 'README.md'), 'ignore me\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['flat']);
    expect(skills[0]!.description).toBe('flat skill');
    expect(skills[0]!.files).toBeUndefined();
  });

  test('skips directories without a SKILL.md and dot-directories', async () => {
    await mkdir(join(root, '.argonaut', 'skills', 'empty-dir'), { recursive: true });
    await write(join(root, '.argonaut', 'skills', '.hidden', 'SKILL.md'), '---\nname: hidden\n---\nbody\n');
    await write(join(root, '.argonaut', 'skills', 'real', 'SKILL.md'), '---\nname: real\n---\nbody\n');

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['real']);
  });

  test('sorts results by name for determinism', async () => {
    for (const name of ['zeta', 'alpha', 'mike']) {
      await write(join(root, '.argonaut', 'skills', name, 'SKILL.md'), `---\nname: ${name}\n---\nbody\n`);
    }

    const skills = await loadSkills(root);
    expect(skills.map((s) => s.name)).toEqual(['alpha', 'mike', 'zeta']);
  });

  test('parses block-style tool lists and comma strings', async () => {
    await write(
      join(root, '.argonaut', 'skills', 'block', 'SKILL.md'),
      ['---', 'name: block', 'allowed-tools:', '  - read', '  - grep', '---', 'body'].join('\n'),
    );
    await write(
      join(root, '.argonaut', 'skills', 'inline', 'SKILL.md'),
      ['---', 'name: inline', 'allowed_tools: read, grep', '---', 'body'].join('\n'),
    );

    const skills = await loadSkills(root);
    expect(byName(skills, 'block')!.allowedTools).toEqual(['read', 'grep']);
    expect(byName(skills, 'inline')!.allowedTools).toEqual(['read', 'grep']);
  });

  test('strips a leading blank line from the body but keeps trailing structure', async () => {
    await write(
      join(root, '.argonaut', 'skills', 'trim', 'SKILL.md'),
      '---\nname: trim\n---\n\n\n# Title\n\nline\n\n',
    );

    const skills = await loadSkills(root);
    expect(skills[0]!.body).toBe('# Title\n\nline');
  });

  test('is resilient to a missing cwd', async () => {
    expect(await loadSkills(join(root, 'does-not-exist'))).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* wave-2: paths, disable-model-invocation, live reload                */
/* ------------------------------------------------------------------ */

describe('skills wave-2', () => {
  test('parses paths and disable-model-invocation frontmatter', async () => {
    await write(
      join(root, '.argonaut', 'skills', 'scoped', 'SKILL.md'),
      [
        '---',
        'name: scoped',
        'description: scoped skill',
        'paths:',
        '  - src/**/*.ts',
        '  - docs/*.md',
        'disable-model-invocation: true',
        '---',
        'body',
      ].join('\n'),
    );

    const skills = await loadSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.paths).toEqual(['src/**/*.ts', 'docs/*.md']);
    expect(skills[0]!.disableModelInvocation).toBe(true);
  });

  test('accepts alternate spellings: globs and no-model-invocation', async () => {
    await write(
      join(root, '.argonaut', 'skills', 'alt', 'SKILL.md'),
      '---\nname: alt\nglobs: src/**\nno-model-invocation: yes\n---\nbody\n',
    );

    const skills = await loadSkills(root);
    expect(skills[0]!.paths).toEqual(['src/**']);
    expect(skills[0]!.disableModelInvocation).toBe(true);
  });

  test('omits paths/disableModelInvocation when absent', async () => {
    await write(join(root, '.argonaut', 'skills', 'bare', 'SKILL.md'), '---\nname: bare\n---\nbody\n');

    const skills = await loadSkills(root);
    expect(skills[0]!.paths).toBeUndefined();
    expect(skills[0]!.disableModelInvocation).toBeUndefined();
  });

  test('watchSkills reloads when a skill file changes', async () => {
    const dir = join(root, '.argonaut', 'skills', 'live');
    await write(join(dir, 'SKILL.md'), '---\nname: live\n---\nversion one\n');

    const watcher = await watchSkills(root, { debounceMs: 10 });
    try {
      expect(watcher.current().map((s) => s.body)).toEqual(['version one']);

      const changed = new Promise<Skill[]>((resolvePromise) => {
        watcher.onChange((skills) => resolvePromise(skills));
      });

      // macOS starts watching a moment late, so a single early change could go unseen.
      const save = () => write(join(dir, 'SKILL.md'), '---\nname: live\n---\nversion two\n');
      await save();
      const again = setInterval(save, 200);
      const updated = await changed.finally(() => clearInterval(again));

      expect(updated.map((s) => s.body)).toEqual(['version two']);
      expect(watcher.current().map((s) => s.body)).toEqual(['version two']);
    } finally {
      await watcher.close();
    }
  });

  test('watchSkills notices newly added skills', async () => {
    const watcher = await watchSkills(root, { debounceMs: 10 });
    try {
      expect(watcher.current()).toEqual([]);

      const changed = new Promise<Skill[]>((resolvePromise) => {
        watcher.onChange((skills) => resolvePromise(skills));
      });

      await write(join(root, '.argonaut', 'skills', 'fresh', 'SKILL.md'), '---\nname: fresh\n---\nfresh body\n');
      const updated = await changed;

      expect(updated.map((s) => s.name)).toEqual(['fresh']);
    } finally {
      await watcher.close();
    }
  });

  test('watchSkills onChange unsubscribe works', async () => {
    const watcher = await watchSkills(root, { debounceMs: 10 });
    try {
      let calls = 0;
      const off = watcher.onChange(() => {
        calls++;
      });
      off();

      await write(join(root, '.argonaut', 'skills', 'later', 'SKILL.md'), '---\nname: later\n---\nbody\n');
      const names = () => watcher.current().map((s) => s.name);
      for (let i = 0; i < 200 && names().length === 0; i++) await Bun.sleep(20);

      expect(names()).toEqual(['later']);
      expect(calls).toBe(0);
    } finally {
      await watcher.close();
    }
  });
});
