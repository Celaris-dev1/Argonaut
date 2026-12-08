/**
 * skills — drop-in skill management (`argonaut skills <sub>`).
 *
 * A skill is just a folder with a SKILL.md; dropping one into a skills
 * directory is enough for Argonaut to discover it (see src/core/skills.ts).
 * This command makes that easy from the terminal:
 *
 *   argonaut skills list                 discovered skills
 *   argonaut skills add <source>         install into the user skills dir
 *   argonaut skills new <name>           scaffold a skill to edit
 *   argonaut skills remove <name>        remove an installed skill
 *   argonaut skills path                 print the drop-in directories
 *
 * `add` sources: a local folder, a local .zip/.tar.gz, an https URL to a
 * .zip/.tar.gz, or github:owner/repo[/subdir][@ref]. A source may be a
 * single skill or a pack (many skill folders, e.g. under skills/).
 * Archives are extracted in-process with path-traversal checks; install
 * scripts inside a skill are never executed.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

import { loadSkills, projectSkillDirs, userSkillDirs } from '../core/skills.ts';

export interface SkillsIO {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test seam for https / github: sources. */
  fetchFn?: typeof fetch;
}

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);

export const SKILLS_USAGE = `Usage:
  argonaut skills list [--json]
  argonaut skills add <folder|.zip|.tar.gz|https://…|github:owner/repo[/subdir][@ref]> [--force]
  argonaut skills new <name> [--user] [--description <text>]
  argonaut skills remove <name>
  argonaut skills path
`;

/* ------------------------------------------------------------------ */
/* names + frontmatter validation                                      */
/* ------------------------------------------------------------------ */

/** Folder-safe skill name, or null when nothing usable remains. */
export function sanitizeSkillName(name: string): string | null {
  const clean = name
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '');
  if (!clean || clean === '.' || clean === '..') return null;
  return clean;
}

interface SkillMeta {
  name: string;
  description: string;
}

/** Parse + validate the name/description frontmatter of a SKILL.md body. */
export function parseSkillMeta(raw: string, fallbackName: string): SkillMeta {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const data: Record<string, string> = {};
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.trim() === '---') break;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let value = kv[2]!.trim();
      if (/^[>|][+-]?$/.test(value)) {
        const parts: string[] = [];
        while (i + 1 < lines.length) {
          const next = lines[i + 1]!;
          if (next.trim() !== '' && !/^\s/.test(next)) break;
          if (next.trim() === '---') break;
          parts.push(next.trim());
          i++;
        }
        value = parts.filter(Boolean).join(' ');
      }
      if (
        value.length >= 2 &&
        ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      data[key] = value;
    }
  }
  const name = sanitizeSkillName(data.name ?? fallbackName);
  if (!name) throw new Error('SKILL.md has no usable name in its frontmatter');
  const description = (data.description ?? '').trim();
  if (!description) {
    throw new Error(`skill "${name}": SKILL.md frontmatter needs a description`);
  }
  return { name, description };
}

/* ------------------------------------------------------------------ */
/* archive extraction (zip + tar.gz, traversal-safe)                   */
/* ------------------------------------------------------------------ */

interface ArchiveEntry {
  path: string;
  data: Buffer;
}

/** Reject absolute paths, drive letters, and `..` escapes. Returns posix path. */
function safeEntryPath(raw: string): string {
  const path = raw.replace(/\\/g, '/');
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new Error(`refusing archive entry with unsafe path: ${raw}`);
  }
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`refusing archive entry that escapes: ${raw}`);
    parts.push(part);
  }
  if (parts.length === 0) throw new Error(`refusing archive entry with unsafe path: ${raw}`);
  return parts.join('/');
}

function checkLimits(entries: ArchiveEntry[]): ArchiveEntry[] {
  if (entries.length > MAX_ENTRIES) throw new Error('archive has too many files');
  let total = 0;
  for (const e of entries) {
    total += e.data.length;
    if (total > MAX_EXTRACTED_BYTES) throw new Error('archive is too large when extracted');
  }
  return entries;
}

export function extractZip(buf: Buffer): ArchiveEntry[] {
  // Locate the End Of Central Directory record (scan the tail comment window).
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('not a valid zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries: ArchiveEntry[] = [];

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt zip archive');
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttrs = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // directory
    const unixMode = externalAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new Error(`refusing symlink in archive: ${name}`);
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('corrupt zip archive');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    entries.push({ path: safeEntryPath(name), data });
  }
  return checkLimits(entries);
}

export function extractTar(buf: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const readStr = (start: number, len: number): string =>
      header.toString('utf8', start, start + len).replace(/\0.*$/, '').trim();
    const name = readStr(0, 100);
    const prefix = readStr(345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(readStr(124, 12) || '0', 8);
    const type = String.fromCharCode(header[156] ?? 48);
    offset += 512;
    const data = buf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (!fullName || fullName.endsWith('/')) continue;
    if (type === '1' || type === '2') {
      throw new Error(`refusing link entry in archive: ${fullName}`);
    }
    if (type !== '0' && type !== '\0' && type !== '') continue; // pax/gnu headers etc.
    entries.push({ path: safeEntryPath(fullName), data: Buffer.from(data) });
  }
  return checkLimits(entries);
}

function extractArchive(buf: Buffer, hint: string): ArchiveEntry[] {
  if (buf.length > MAX_ARCHIVE_BYTES) throw new Error('archive download is too large');
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (isZip || /\.zip($|\?)/i.test(hint)) return extractZip(buf);
  if (isGzip || /\.(tar\.gz|tgz)($|\?)/i.test(hint)) return extractTar(gunzipSync(buf));
  throw new Error('unsupported archive: expected a .zip or .tar.gz');
}

async function writeEntries(entries: ArchiveEntry[], dest: string): Promise<void> {
  for (const entry of entries) {
    const target = join(dest, ...entry.path.split('/'));
    if (!resolve(target).startsWith(resolve(dest) + sep)) {
      throw new Error(`refusing archive entry that escapes: ${entry.path}`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, entry.data);
  }
}

/* ------------------------------------------------------------------ */
/* finding skills inside a source tree                                 */
/* ------------------------------------------------------------------ */

async function hasSkillFile(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir);
    return entries.some((e) => e.toLowerCase() === 'skill.md');
  } catch {
    return false;
  }
}

/**
 * Every skill folder under `root`: the root itself when it is a skill,
 * otherwise any descendant (depth-limited, not descending into a found
 * skill) containing SKILL.md. Handles packs laid out as skills/<name>/…
 * and repo archives with one wrapping folder.
 */
export async function findSkillDirs(root: string, depth = 0): Promise<string[]> {
  if (await hasSkillFile(root)) return [root];
  if (depth >= 4) return [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    found.push(...(await findSkillDirs(join(root, entry.name), depth + 1)));
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* source resolution                                                   */
/* ------------------------------------------------------------------ */

interface ResolvedSource {
  dir: string;
  cleanup?: () => Promise<void>;
}

async function download(url: string, fetchFn: typeof fetch): Promise<Buffer> {
  const res = await fetchFn(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: ${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ARCHIVE_BYTES) throw new Error('archive download is too large');
  return buf;
}

async function unpackToTemp(buf: Buffer, hint: string): Promise<ResolvedSource> {
  const dir = await mkdtemp(join(tmpdir(), 'argonaut-skills-'));
  try {
    await writeEntries(extractArchive(buf, hint), dir);
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function resolveSource(
  source: string,
  cwd: string,
  fetchFn: typeof fetch,
): Promise<ResolvedSource> {
  const gh = /^github:([^/\s]+)\/([^/@\s]+)(?:\/([^@\s]+))?(?:@(\S+))?$/.exec(source);
  if (gh) {
    const [, owner, repo, subdir, ref] = gh as unknown as [string, string, string, string?, string?];
    const refs = ref ? [`refs/heads/${ref}`, `refs/tags/${ref}`, ref] : ['HEAD'];
    let buf: Buffer | null = null;
    let lastError: Error | null = null;
    for (const r of refs) {
      try {
        buf = await download(
          `https://codeload.github.com/${owner}/${repo}/tar.gz/${r}`,
          fetchFn,
        );
        break;
      } catch (e) {
        lastError = e as Error;
      }
    }
    if (!buf) throw lastError ?? new Error(`could not download github:${owner}/${repo}`);
    const unpacked = await unpackToTemp(buf, '.tar.gz');
    // Repo archives wrap everything in one <repo>-<ref>/ folder.
    const top = await readdir(unpacked.dir, { withFileTypes: true });
    const wrapper =
      top.length === 1 && top[0]!.isDirectory() ? join(unpacked.dir, top[0]!.name) : unpacked.dir;
    const dir = subdir ? join(wrapper, ...subdir.split('/')) : wrapper;
    if (!(await stat(dir).catch(() => null))?.isDirectory()) {
      await unpacked.cleanup?.();
      throw new Error(`github:${owner}/${repo} has no folder "${subdir}"`);
    }
    return { dir, cleanup: unpacked.cleanup };
  }

  if (/^https:\/\//i.test(source)) {
    return unpackToTemp(await download(source, fetchFn), source);
  }
  if (/^http:\/\//i.test(source)) {
    throw new Error('refusing plain http skill source; use https');
  }

  const local = resolve(cwd, source);
  const info = await stat(local).catch(() => null);
  if (!info) throw new Error(`no such file or folder: ${source}`);
  if (info.isDirectory()) return { dir: local };
  if (/\.(zip|tar\.gz|tgz)$/i.test(local)) {
    return unpackToTemp(await readFile(local), local);
  }
  throw new Error(`unsupported skill source: ${source} (folder, .zip, .tar.gz, https URL, or github:owner/repo)`);
}

/* ------------------------------------------------------------------ */
/* install                                                             */
/* ------------------------------------------------------------------ */

export function userSkillsDir(env: NodeJS.ProcessEnv): string {
  return userSkillDirs(env)[0]!;
}

async function copySkill(src: string, dest: string): Promise<void> {
  await cp(src, dest, {
    recursive: true,
    dereference: false,
    filter: (from) => {
      const name = basename(from);
      return !SKIP_DIRS.has(name);
    },
  });
  // cp copies symlinks as symlinks; drop any that came along so an installed
  // skill can never point outside its folder.
  const prune = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) await rm(full, { force: true });
      else if (entry.isDirectory()) await prune(full);
    }
  };
  await prune(dest);
}

async function addSkills(
  source: string,
  force: boolean,
  io: Required<Pick<SkillsIO, 'cwd' | 'env' | 'out' | 'fetchFn'>>,
): Promise<number> {
  const resolved = await resolveSource(source, io.cwd, io.fetchFn);
  try {
    const dirs = await findSkillDirs(resolved.dir);
    if (dirs.length === 0) {
      throw new Error(`no skills found in ${source} (looking for folders with SKILL.md)`);
    }

    const planned: Array<{ dir: string; meta: SkillMeta }> = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      const file = (await readdir(dir)).find((e) => e.toLowerCase() === 'skill.md')!;
      const meta = parseSkillMeta(await readFile(join(dir, file), 'utf8'), basename(dir));
      if (seen.has(meta.name)) throw new Error(`duplicate skill name in source: ${meta.name}`);
      seen.add(meta.name);
      planned.push({ dir, meta });
    }

    const targetRoot = userSkillsDir(io.env);
    await mkdir(targetRoot, { recursive: true });

    if (!force) {
      const clashes: string[] = [];
      for (const { meta } of planned) {
        if (await stat(join(targetRoot, meta.name)).catch(() => null)) clashes.push(meta.name);
      }
      if (clashes.length > 0) {
        throw new Error(
          `already installed: ${clashes.join(', ')} (re-run with --force to overwrite)`,
        );
      }
    }

    for (const { dir, meta } of planned) {
      const dest = join(targetRoot, meta.name);
      await rm(dest, { recursive: true, force: true });
      await copySkill(dir, dest);
      io.out(`installed ${meta.name} — ${meta.description}\n`);
    }
    io.out(
      `${planned.length} skill${planned.length === 1 ? '' : 's'} installed to ${targetRoot}\n`,
    );
    return EXIT_OK;
  } finally {
    await resolved.cleanup?.();
  }
}

/* ------------------------------------------------------------------ */
/* subcommands                                                         */
/* ------------------------------------------------------------------ */

export async function skillsMain(argv: string[], io: SkillsIO = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const out = io.out ?? ((s: string) => process.stdout.write(s));
  const err = io.err ?? ((s: string) => process.stderr.write(s));
  const fetchFn = io.fetchFn ?? fetch;

  const [sub, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const positional = rest.filter((a) => !a.startsWith('--'));

  try {
    switch (sub) {
      case undefined:
      case 'list': {
        const skills = await loadSkills(cwd, env);
        if (flags.has('--json')) {
          out(
            JSON.stringify(
              skills.map((s) => ({ name: s.name, description: s.description ?? '', path: s.dir })),
              null,
              2,
            ) + '\n',
          );
        } else if (skills.length === 0) {
          out('No skills found. Add one with: argonaut skills add <source>\n');
        } else {
          for (const s of skills) {
            out(`${s.name}${s.description ? ` — ${s.description}` : ''}\n  ${s.dir}\n`);
          }
          out(`${skills.length} skill${skills.length === 1 ? '' : 's'}\n`);
        }
        return EXIT_OK;
      }

      case 'add': {
        const source = positional[0];
        if (!source) {
          err(SKILLS_USAGE);
          return EXIT_USAGE;
        }
        return await addSkills(source, flags.has('--force'), { cwd, env, out, fetchFn });
      }

      case 'new': {
        const rawName = positional[0];
        const name = rawName ? sanitizeSkillName(rawName) : null;
        if (!name) {
          err('usage: argonaut skills new <name> [--user] [--description <text>]\n');
          return EXIT_USAGE;
        }
        const descIdx = rest.indexOf('--description');
        const description =
          descIdx !== -1 && rest[descIdx + 1]
            ? rest[descIdx + 1]!
            : `Describe when Argonaut should use the ${name} skill.`;
        const root = flags.has('--user')
          ? userSkillsDir(env)
          : join(cwd, '.argonaut', 'skills');
        const dir = join(root, name);
        if (await stat(dir).catch(() => null)) {
          err(`skill already exists: ${dir}\n`);
          return EXIT_ERROR;
        }
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nWrite the instructions Argonaut should follow when this skill is used.\nSupporting files (references, templates, scripts) can sit next to SKILL.md.\n`,
          'utf8',
        );
        out(`created ${join(dir, 'SKILL.md')}\nEdit it, then check with: argonaut skills list\n`);
        return EXIT_OK;
      }

      case 'remove':
      case 'rm': {
        const rawName = positional[0];
        const name = rawName ? sanitizeSkillName(rawName) : null;
        if (!name || name !== rawName) {
          err('usage: argonaut skills remove <name>\n');
          return EXIT_USAGE;
        }
        const roots = [join(cwd, '.argonaut', 'skills'), userSkillsDir(env)];
        for (const root of roots) {
          for (const candidate of [join(root, name), join(root, `${name}.md`)]) {
            if (await stat(candidate).catch(() => null)) {
              await rm(candidate, { recursive: true, force: true });
              out(`removed ${name} (${candidate})\n`);
              return EXIT_OK;
            }
          }
        }
        err(`no installed skill named "${name}" in the project or user skills folder\n`);
        return EXIT_ERROR;
      }

      case 'path': {
        out('Drop a skill folder (with SKILL.md) into any of these:\n');
        out(`  project: ${projectSkillDirs(cwd)[0]}\n`);
        out(`  user:    ${userSkillsDir(env)}\n`);
        out('Also read (compat):\n');
        for (const dir of [...projectSkillDirs(cwd).slice(1), ...userSkillDirs(env).slice(1)]) {
          out(`  ${dir}\n`);
        }
        return EXIT_OK;
      }

      default:
        err(`unknown skills command: ${sub}\n${SKILLS_USAGE}`);
        return EXIT_USAGE;
    }
  } catch (e) {
    err(`skills: ${(e as Error).message}\n`);
    return EXIT_ERROR;
  }
}
