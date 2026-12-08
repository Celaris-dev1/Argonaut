import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { extractTar, extractZip, skillsMain } from '../src/cli/skills';

let root: string;
let cwd: string;
let env: NodeJS.ProcessEnv;
let out: string[];
let err: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-skills-cli-'));
  cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  env = { HOME: join(root, 'home'), ARGONAUT_CONFIG_DIR: join(root, 'config') };
  out = [];
  err = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(argv: string[], fetchFn?: typeof fetch): Promise<number> {
  return skillsMain(argv, {
    cwd,
    env,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...(fetchFn ? { fetchFn } : {}),
  });
}

async function writeSkill(dir: string, name: string, description = `The ${name} skill.`): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\nDo the thing.\n`,
    'utf8',
  );
}

const userSkills = () => join(root, 'config', 'skills');

/* Minimal store-only zip builder for fixtures. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

/* Minimal ustar builder for fixtures. */
function makeTar(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    header.write('0', 156);
    header.write('ustar\0', 257);
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`;

describe('argonaut skills', () => {
  test('add from a local folder, then list shows it', async () => {
    const src = join(root, 'src', 'pdf-tools');
    await writeSkill(src, 'pdf-tools', 'Work with PDFs.');
    await writeFile(join(src, 'reference.md'), 'notes', 'utf8');

    expect(await run(['add', src])).toBe(0);
    expect(out.join('')).toContain('installed pdf-tools');
    expect(await readFile(join(userSkills(), 'pdf-tools', 'reference.md'), 'utf8')).toBe('notes');

    out = [];
    expect(await run(['list'])).toBe(0);
    expect(out.join('')).toContain('pdf-tools — Work with PDFs.');
    expect(out.join('')).toContain(join(userSkills(), 'pdf-tools'));
  });

  test('add refuses to overwrite without --force', async () => {
    const src = join(root, 'src', 'demo');
    await writeSkill(src, 'demo');
    expect(await run(['add', src])).toBe(0);
    expect(await run(['add', src])).toBe(1);
    expect(err.join('')).toContain('--force');
    expect(await run(['add', src, '--force'])).toBe(0);
  });

  test('add installs a whole pack from skills/ subfolders', async () => {
    const pack = join(root, 'pack');
    await writeSkill(join(pack, 'skills', 'alpha'), 'alpha');
    await writeSkill(join(pack, 'skills', 'beta'), 'beta');
    await writeSkill(join(pack, 'skills', 'gamma'), 'gamma');

    expect(await run(['add', pack])).toBe(0);
    expect(out.join('')).toContain('3 skills installed');
    for (const name of ['alpha', 'beta', 'gamma']) {
      expect(await stat(join(userSkills(), name, 'SKILL.md'))).toBeTruthy();
    }
  });

  test('add from a local zip and a tar.gz', async () => {
    const zipPath = join(root, 'one.zip');
    await writeFile(zipPath, makeZip({ 'zip-skill/SKILL.md': skillMd('zip-skill') }));
    expect(await run(['add', zipPath])).toBe(0);

    const tarPath = join(root, 'two.tar.gz');
    await writeFile(
      tarPath,
      gzipSync(makeTar({ 'repo-main/skills/tar-skill/SKILL.md': skillMd('tar-skill') })),
    );
    expect(await run(['add', tarPath])).toBe(0);

    expect(await stat(join(userSkills(), 'zip-skill', 'SKILL.md'))).toBeTruthy();
    expect(await stat(join(userSkills(), 'tar-skill', 'SKILL.md'))).toBeTruthy();
  });

  test('add from github:owner/repo/subdir via codeload', async () => {
    const archive = gzipSync(
      makeTar({
        'repo-main/skills/gh-skill/SKILL.md': skillMd('gh-skill'),
        'repo-main/other/skip-me/SKILL.md': skillMd('skip-me'),
      }),
    );
    const fetchFn = (async (url: string) => {
      expect(String(url)).toContain('codeload.github.com/owner/repo/tar.gz/HEAD');
      return new Response(archive);
    }) as typeof fetch;

    expect(await run(['add', 'github:owner/repo/skills'], fetchFn)).toBe(0);
    expect(await stat(join(userSkills(), 'gh-skill', 'SKILL.md'))).toBeTruthy();
    expect(await stat(join(userSkills(), 'skip-me')).catch(() => null)).toBeNull();
  });

  test('archives with path traversal are refused', async () => {
    const evilZip = join(root, 'evil.zip');
    await writeFile(evilZip, makeZip({ '../escape/SKILL.md': skillMd('escape') }));
    expect(await run(['add', evilZip])).toBe(1);
    expect(err.join('')).toContain('escapes');
    expect(await stat(join(root, 'escape')).catch(() => null)).toBeNull();

    expect(() => extractTar(makeTar({ '/abs/SKILL.md': skillMd('abs') }))).toThrow(/unsafe/);
    expect(() => extractZip(makeZip({ 'a/../../b.md': 'x' }))).toThrow(/escapes/);
  });

  test('add validates frontmatter description', async () => {
    const src = join(root, 'src', 'nodesc');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'SKILL.md'), '---\nname: nodesc\n---\n\n# nodesc\n', 'utf8');
    expect(await run(['add', src])).toBe(1);
    expect(err.join('')).toContain('description');
  });

  test('folded description frontmatter is understood', async () => {
    const src = join(root, 'src', 'folded');
    await mkdir(src, { recursive: true });
    await writeFile(
      join(src, 'SKILL.md'),
      '---\nname: folded\ndescription: >-\n  A long description\n  over two lines.\n---\n\n# folded\n',
      'utf8',
    );
    expect(await run(['add', src])).toBe(0);
    out = [];
    expect(await run(['list'])).toBe(0);
    expect(out.join('')).toContain('A long description over two lines.');
  });

  test('new scaffolds a project skill; remove deletes it', async () => {
    expect(await run(['new', 'my-skill', '--description', 'Does my thing.'])).toBe(0);
    const file = join(cwd, '.argonaut', 'skills', 'my-skill', 'SKILL.md');
    expect(await readFile(file, 'utf8')).toContain('description: Does my thing.');

    out = [];
    expect(await run(['list'])).toBe(0);
    expect(out.join('')).toContain('my-skill — Does my thing.');

    expect(await run(['new', 'my-skill'])).toBe(1); // already exists
    expect(await run(['remove', 'my-skill'])).toBe(0);
    expect(await stat(dirname(file)).catch(() => null)).toBeNull();
    expect(await run(['remove', 'my-skill'])).toBe(1);
  });

  test('new --user scaffolds into the user folder; path prints drop-in dirs', async () => {
    expect(await run(['new', 'user-skill', '--user'])).toBe(0);
    expect(await stat(join(userSkills(), 'user-skill', 'SKILL.md'))).toBeTruthy();

    out = [];
    expect(await run(['path'])).toBe(0);
    expect(out.join('')).toContain(join(cwd, '.argonaut', 'skills'));
    expect(out.join('')).toContain(userSkills());
  });

  test('remove refuses traversal names', async () => {
    expect(await run(['remove', '../config'])).toBe(2);
  });
});
