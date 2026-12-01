/**
 * init-cmd — the `/init` slash command.
 *
 * `/init` bootstraps project instructions: it inspects the repository (file
 * tree, package manifests, test runner, tooling config), asks the model to
 * draft an `AGENTS.md` from that evidence, and — after the user confirms —
 * writes the file to disk.
 *
 * The module is deliberately split into pure, offline-testable pieces:
 *
 *   - {@link analyzeRepo}     scans the working tree and returns a structured
 *                             {@link RepoAnalysis} (no model involved).
 *   - {@link buildInitPrompt} turns an analysis into the prompt handed to the
 *                             model.
 *   - {@link draftAgentsMd}   calls `client.prompt` and collects the reply.
 *   - {@link generateAgentsMd} is the convenience wrapper used by the command.
 *   - {@link initCommand}     the slash command: analyze → draft → confirm →
 *                             write, reporting progress through `SlashCtx`.
 *
 * Everything that touches the model goes through the tiny {@link PromptClient}
 * surface (`prompt(sessionId, text)` + `bus`), so tests can drive it with a
 * fake provider without booting the whole TUI.
 */

import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { bus as globalBus, type EventBus } from './event-bus.ts';
import type { Message, Part } from './types.ts';

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** A package manifest discovered at the repository root. */
export interface ManifestInfo {
  /** Manifest filename, e.g. `package.json`. */
  file: string;
  /** Package/workspace name when the manifest declares one. */
  name?: string;
  /** Declared scripts (name → command), for manifests that have them. */
  scripts?: Record<string, string>;
  /** Runtime/dev dependencies (names only), for manifests that have them. */
  dependencies?: string[];
  /** Workspace globs, when the manifest declares them. */
  workspaces?: string[];
}

/** The detected test runner, if any. */
export interface TestRunnerInfo {
  /** Human-readable runner name, e.g. `bun test`, `vitest`, `pytest`. */
  name: string;
  /** Command a contributor would run. */
  command: string;
  /** Where the detection came from (manifest script, config file, ...). */
  source: string;
}

/** Structured description of a repository, produced without a model. */
export interface RepoAnalysis {
  /** Absolute path that was analysed. */
  root: string;
  /** Top-level entries (directories get a trailing `/`), sorted. */
  topLevel: string[];
  /** Source directories that exist, e.g. `src`, `test`, `lib`. */
  sourceDirs: string[];
  /** Manifests found at the root. */
  manifests: ManifestInfo[];
  /** Detected language(s), most likely first. */
  languages: string[];
  /** Detected test runner, when one is identifiable. */
  testRunner?: TestRunnerInfo;
  /** Notable tooling config files present at the root. */
  tooling: string[];
  /** Existing instruction file, when the repo already has one. */
  existingInstructions?: string;
  /** A short, deterministic summary suitable for prompts and toasts. */
  summary: string;
}

/** The minimal client surface `/init` needs. */
export interface PromptClient {
  /** Send a prompt to the active session; the reply arrives on `bus`. */
  prompt(sessionId: string, text: string): Promise<void>;
  /**
   * Event bus carrying `message.part` / `message.end` events. Optional so a
   * bare `Pick<TuiClient,'prompt'>` still type-checks; when omitted the
   * process-wide bus is used.
   */
  bus?: EventBus;
}

/** Options accepted by {@link analyzeRepo}. */
export interface AnalyzeOptions {
  /** Maximum number of top-level entries to report. Default 40. */
  maxTopLevel?: number;
}

/** Options accepted by {@link draftAgentsMd}. */
export interface DraftOptions {
  /** Session to prompt on. Defaults to `'init'`. */
  sessionId?: string;
  /** Hard deadline for the model reply, in ms. Default 60_000. */
  timeoutMs?: number;
  /** Abort signal, honoured in addition to the deadline. */
  signal?: AbortSignal;
}

/** Result of {@link draftAgentsMd}. */
export interface DraftResult {
  /** The cleaned markdown draft. */
  markdown: string;
  /** The raw model reply, before cleanup. */
  raw: string;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** Instruction filenames probed, in priority order. */
const INSTRUCTION_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** Directories never descended into while scanning. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.next',
  '.cache',
  'coverage',
]);

/** Source directories worth naming in the draft, in display order. */
const SOURCE_DIR_CANDIDATES = [
  'src',
  'lib',
  'app',
  'packages',
  'test',
  'tests',
  'spec',
  'docs',
  'scripts',
  'examples',
  'fixtures',
] as const;

/** Tooling config files worth mentioning when present. */
const TOOLING_FILES = [
  'tsconfig.json',
  'jsconfig.json',
  'bunfig.toml',
  'vite.config.ts',
  'vite.config.js',
  'vitest.config.ts',
  'vitest.config.js',
  'jest.config.js',
  'jest.config.ts',
  'playwright.config.ts',
  'eslint.config.js',
  '.eslintrc',
  '.eslintrc.json',
  '.prettierrc',
  '.prettierrc.json',
  'prettier.config.js',
  'biome.json',
  'rust-toolchain.toml',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Gemfile',
  'pom.xml',
  'build.gradle',
  'Makefile',
  'Dockerfile',
  'docker-compose.yml',
  '.editorconfig',
  '.nvmrc',
  '.tool-versions',
] as const;

/** Manifest filenames recognised at the root. */
const MANIFEST_FILES = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Gemfile',
  'pom.xml',
  'build.gradle',
] as const;

/** Default model deadline for the draft. */
const DEFAULT_DRAFT_TIMEOUT_MS = 60_000;

/** Cap on the number of dependency names reported per manifest. */
const MAX_DEPS = 60;

/* ------------------------------------------------------------------ */
/* Repository analysis                                                 */
/* ------------------------------------------------------------------ */

/**
 * Inspect `cwd` and describe it. Never throws: unreadable entries are skipped
 * so `/init` still works in a partially-permissioned tree.
 */
export async function analyzeRepo(cwd: string, opts: AnalyzeOptions = {}): Promise<RepoAnalysis> {
  const root = resolve(cwd);
  const maxTopLevel = opts.maxTopLevel ?? 40;

  const topLevel = await listTopLevel(root, maxTopLevel);
  const sourceDirs = await detectSourceDirs(root);
  const manifests = await readManifests(root);
  const tooling = await detectTooling(root);
  const languages = detectLanguages(topLevel, manifests, tooling);
  const testRunner = detectTestRunner(manifests, tooling);
  const existingInstructions = await findExistingInstructions(root);

  const analysis: RepoAnalysis = {
    root,
    topLevel,
    sourceDirs,
    manifests,
    languages,
    tooling,
    summary: '',
  };
  if (testRunner) analysis.testRunner = testRunner;
  if (existingInstructions) analysis.existingInstructions = existingInstructions;
  analysis.summary = summarize(analysis);
  return analysis;
}

/** List top-level entries, directories suffixed with `/`, sorted. */
async function listTopLevel(root: string, limit: number): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    out.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
  }
  out.sort();
  return out.slice(0, limit);
}

/** Which conventional source directories exist. */
async function detectSourceDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of SOURCE_DIR_CANDIDATES) {
    if (await isDirectory(join(root, name))) out.push(name);
  }
  return out;
}

/** Read every recognised manifest at the root. */
async function readManifests(root: string): Promise<ManifestInfo[]> {
  const out: ManifestInfo[] = [];
  for (const file of MANIFEST_FILES) {
    const path = join(root, file);
    if (!(await isFile(path))) continue;
    const info = await readManifest(file, path);
    if (info) out.push(info);
  }
  return out;
}

async function readManifest(file: string, path: string): Promise<ManifestInfo | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }

  if (file === 'package.json') return parsePackageJson(file, raw);
  if (file === 'pyproject.toml') return parsePyproject(file, raw);
  if (file === 'Cargo.toml') return parseCargo(file, raw);
  if (file === 'go.mod') return parseGoMod(file, raw);
  if (file === 'requirements.txt') return parseRequirements(file, raw);
  // Other manifests: record presence only.
  return { file };
}

function parsePackageJson(file: string, raw: string): ManifestInfo {
  const info: ManifestInfo = { file };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return info;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return info;
  const pkg = parsed as Record<string, unknown>;

  if (typeof pkg.name === 'string' && pkg.name.trim()) info.name = pkg.name.trim();

  if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
    const scripts: Record<string, string> = {};
    for (const [key, value] of Object.entries(pkg.scripts as Record<string, unknown>)) {
      if (typeof value === 'string') scripts[key] = value;
    }
    if (Object.keys(scripts).length > 0) info.scripts = scripts;
  }

  const deps = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const bucket = pkg[field];
    if (bucket && typeof bucket === 'object' && !Array.isArray(bucket)) {
      for (const name of Object.keys(bucket as Record<string, unknown>)) deps.add(name);
    }
  }
  if (deps.size > 0) info.dependencies = [...deps].sort().slice(0, MAX_DEPS);

  const workspaces = pkg.workspaces;
  if (Array.isArray(workspaces)) {
    const globs = workspaces.filter((w): w is string => typeof w === 'string');
    if (globs.length > 0) info.workspaces = globs;
  } else if (workspaces && typeof workspaces === 'object') {
    const packages = (workspaces as Record<string, unknown>).packages;
    if (Array.isArray(packages)) {
      const globs = packages.filter((w): w is string => typeof w === 'string');
      if (globs.length > 0) info.workspaces = globs;
    }
  }

  return info;
}

function parsePyproject(file: string, raw: string): ManifestInfo {
  const info: ManifestInfo = { file };
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(raw);
  if (name && name[1]) info.name = name[1];
  const deps = extractTomlArray(raw, 'dependencies');
  if (deps.length > 0) info.dependencies = deps.slice(0, MAX_DEPS);
  return info;
}

function parseCargo(file: string, raw: string): ManifestInfo {
  const info: ManifestInfo = { file };
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(raw);
  if (name && name[1]) info.name = name[1];
  const deps = extractTomlTableKeys(raw, 'dependencies');
  if (deps.length > 0) info.dependencies = deps.slice(0, MAX_DEPS);
  return info;
}

function parseGoMod(file: string, raw: string): ManifestInfo {
  const info: ManifestInfo = { file };
  const module = /^module\s+(\S+)/m.exec(raw);
  if (module && module[1]) info.name = module[1];
  const deps: string[] = [];
  const block = /require\s*\(([\s\S]*?)\)/m.exec(raw);
  if (block && block[1]) {
    for (const line of block[1].split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts[0]) deps.push(parts[0]);
    }
  }
  if (deps.length > 0) info.dependencies = deps.slice(0, MAX_DEPS);
  return info;
}

function parseRequirements(file: string, raw: string): ManifestInfo {
  const info: ManifestInfo = { file };
  const deps: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
    const name = /^([A-Za-z0-9_.\-]+)/.exec(trimmed);
    if (name && name[1]) deps.push(name[1]);
  }
  if (deps.length > 0) info.dependencies = deps.slice(0, MAX_DEPS);
  return info;
}

/** Extract a `key = ["a", "b"]` TOML array's string members. */
function extractTomlArray(raw: string, key: string): string[] {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm');
  const match = re.exec(raw);
  if (!match || !match[1]) return [];
  const out: string[] = [];
  const itemRe = /["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(match[1])) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/** Extract the keys of a `[dependencies]` TOML table. */
function extractTomlTableKeys(raw: string, table: string): string[] {
  const re = new RegExp(`^\\[${table}\\]\\s*$([\\s\\S]*?)(?=^\\[|\\s*$)`, 'm');
  const match = re.exec(raw);
  if (!match || !match[1]) return [];
  const out: string[] = [];
  for (const line of match[1].split('\n')) {
    const kv = /^\s*([A-Za-z0-9_.\-]+)\s*=/.exec(line);
    if (kv && kv[1]) out.push(kv[1]);
  }
  return out;
}

/** Tooling config files present at the root. */
async function detectTooling(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const file of TOOLING_FILES) {
    if (await isFile(join(root, file))) out.push(file);
  }
  return out;
}

/** Best-effort language detection from manifests, extensions and tooling. */
function detectLanguages(
  topLevel: string[],
  manifests: ManifestInfo[],
  tooling: string[],
): string[] {
  const scores = new Map<string, number>();
  const bump = (lang: string, by = 1): void => {
    scores.set(lang, (scores.get(lang) ?? 0) + by);
  };

  for (const manifest of manifests) {
    switch (manifest.file) {
      case 'package.json':
        bump('TypeScript', 2);
        bump('JavaScript', 1);
        break;
      case 'Cargo.toml':
        bump('Rust', 3);
        break;
      case 'go.mod':
        bump('Go', 3);
        break;
      case 'pyproject.toml':
      case 'setup.py':
      case 'requirements.txt':
        bump('Python', 3);
        break;
      case 'Gemfile':
        bump('Ruby', 3);
        break;
      case 'pom.xml':
      case 'build.gradle':
        bump('Java', 3);
        break;
      default:
        break;
    }
  }

  if (tooling.includes('tsconfig.json') || tooling.includes('jsconfig.json')) bump('TypeScript', 2);
  if (tooling.includes('rust-toolchain.toml')) bump('Rust', 1);

  for (const entry of topLevel) {
    if (entry.endsWith('.ts') || entry.endsWith('.tsx')) bump('TypeScript', 1);
    else if (entry.endsWith('.js') || entry.endsWith('.mjs') || entry.endsWith('.cjs')) bump('JavaScript', 1);
    else if (entry.endsWith('.py')) bump('Python', 1);
    else if (entry.endsWith('.rs')) bump('Rust', 1);
    else if (entry.endsWith('.go')) bump('Go', 1);
    else if (entry.endsWith('.rb')) bump('Ruby', 1);
  }

  return [...scores.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
    .map(([lang]) => lang);
}

/** Identify the test runner from scripts and config files. */
function detectTestRunner(
  manifests: ManifestInfo[],
  tooling: string[],
): TestRunnerInfo | undefined {
  const pkg = manifests.find((m) => m.file === 'package.json');
  const scripts = pkg?.scripts ?? {};
  const testScript = scripts.test;

  // Config-file evidence first: it is unambiguous.
  if (tooling.includes('vitest.config.ts') || tooling.includes('vitest.config.js')) {
    return { name: 'vitest', command: 'npx vitest run', source: 'vitest config' };
  }
  if (tooling.includes('jest.config.js') || tooling.includes('jest.config.ts')) {
    return { name: 'jest', command: 'npx jest', source: 'jest config' };
  }
  if (tooling.includes('playwright.config.ts')) {
    return { name: 'playwright', command: 'npx playwright test', source: 'playwright config' };
  }

  if (typeof testScript === 'string') {
    const cmd = testScript.trim();
    if (/\bbun\s+test\b/.test(cmd)) {
      return { name: 'bun test', command: 'bun test', source: 'package.json scripts.test' };
    }
    if (/\bvitest\b/.test(cmd)) {
      return { name: 'vitest', command: 'npx vitest run', source: 'package.json scripts.test' };
    }
    if (/\bjest\b/.test(cmd)) {
      return { name: 'jest', command: 'npx jest', source: 'package.json scripts.test' };
    }
    if (/\bnode\s+--test\b/.test(cmd)) {
      return { name: 'node:test', command: 'node --test', source: 'package.json scripts.test' };
    }
    if (/\bmocha\b/.test(cmd)) {
      return { name: 'mocha', command: 'npx mocha', source: 'package.json scripts.test' };
    }
    if (cmd.length > 0) {
      return { name: 'npm test', command: 'npm test', source: 'package.json scripts.test' };
    }
  }

  if (tooling.includes('pyproject.toml') || tooling.includes('setup.py')) {
    return { name: 'pytest', command: 'pytest', source: 'python project' };
  }
  if (tooling.includes('Cargo.toml')) {
    return { name: 'cargo test', command: 'cargo test', source: 'Cargo.toml' };
  }
  if (tooling.includes('go.mod')) {
    return { name: 'go test', command: 'go test ./...', source: 'go.mod' };
  }
  return undefined;
}

/** Locate an existing instruction file at the root. */
async function findExistingInstructions(root: string): Promise<string | undefined> {
  for (const name of INSTRUCTION_NAMES) {
    if (await isFile(join(root, name))) return name;
  }
  return undefined;
}

/** One-line deterministic summary of the analysis. */
function summarize(analysis: RepoAnalysis): string {
  const bits: string[] = [];
  if (analysis.languages.length > 0) bits.push(analysis.languages.slice(0, 3).join('/'));
  if (analysis.manifests.length > 0) {
    bits.push(analysis.manifests.map((m) => m.file).join(', '));
  }
  if (analysis.testRunner) bits.push(`tests: ${analysis.testRunner.name}`);
  if (analysis.sourceDirs.length > 0) bits.push(`dirs: ${analysis.sourceDirs.join(', ')}`);
  return bits.length > 0 ? bits.join(' · ') : 'empty or unrecognised repository';
}

/* ------------------------------------------------------------------ */
/* Prompt construction                                                 */
/* ------------------------------------------------------------------ */

/** System-style preamble handed to the model alongside the analysis. */
export const INIT_SYSTEM_PROMPT = [
  'You write AGENTS.md files: concise onboarding notes for AI coding agents',
  'working in a repository. Base every statement on the repository facts you',
  'are given; never invent commands, directories or conventions.',
  '',
  'Structure the document with these sections, omitting any that do not apply:',
  '  # <project name>',
  '  ## Overview        — what the project is, in two or three sentences',
  '  ## Layout          — the important directories and what lives in them',
  '  ## Commands        — install, build, test, lint (exact commands)',
  '  ## Conventions     — code style, testing expectations, gotchas',
  '',
  'Rules:',
  '  - Output markdown only: no preamble, no closing commentary, no code fences',
  '    around the whole document.',
  '  - Prefer short bullet lists over prose.',
  '  - Use the exact commands discovered in the repository.',
  '  - Keep the whole file under 120 lines.',
].join('\n');

/**
 * Render an analysis into the user-facing prompt for the model.
 *
 * The output is deterministic for a given analysis, which keeps tests stable.
 */
export function buildInitPrompt(analysis: RepoAnalysis): string {
  const lines: string[] = [];
  lines.push('Analyse this repository and draft an AGENTS.md file.');
  lines.push('');
  lines.push(`Repository root: ${analysis.root}`);
  lines.push(`Languages: ${analysis.languages.length > 0 ? analysis.languages.join(', ') : '(unknown)'}`);

  if (analysis.topLevel.length > 0) {
    lines.push('', 'Top-level entries:');
    for (const entry of analysis.topLevel) lines.push(`  - ${entry}`);
  }

  if (analysis.sourceDirs.length > 0) {
    lines.push('', `Source directories: ${analysis.sourceDirs.join(', ')}`);
  }

  if (analysis.manifests.length > 0) {
    lines.push('', 'Manifests:');
    for (const manifest of analysis.manifests) {
      const parts: string[] = [manifest.file];
      if (manifest.name) parts.push(`name=${manifest.name}`);
      if (manifest.workspaces && manifest.workspaces.length > 0) {
        parts.push(`workspaces=${manifest.workspaces.join(',')}`);
      }
      lines.push(`  - ${parts.join(' ')}`);
      if (manifest.scripts && Object.keys(manifest.scripts).length > 0) {
        lines.push('    scripts:');
        for (const [name, command] of Object.entries(manifest.scripts)) {
          lines.push(`      ${name}: ${command}`);
        }
      }
      if (manifest.dependencies && manifest.dependencies.length > 0) {
        lines.push(`    dependencies: ${manifest.dependencies.join(', ')}`);
      }
    }
  }

  if (analysis.tooling.length > 0) {
    lines.push('', `Tooling config: ${analysis.tooling.join(', ')}`);
  }

  if (analysis.testRunner) {
    lines.push('', `Test runner: ${analysis.testRunner.name} (${analysis.testRunner.command})`);
  }

  if (analysis.existingInstructions) {
    lines.push('', `An existing ${analysis.existingInstructions} is present; improve on it rather than starting from scratch.`);
  }

  lines.push('', 'Write the AGENTS.md document now.');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Drafting                                                            */
/* ------------------------------------------------------------------ */

/**
 * Ask the model for an AGENTS.md draft and collect its reply.
 *
 * The reply is assembled from `message.part` events on the client's bus for
 * the assistant message that starts after the prompt is sent. The call settles
 * on `message.end`, on the deadline, or when `signal` aborts.
 */
export async function draftAgentsMd(
  analysis: RepoAnalysis,
  client: PromptClient,
  opts: DraftOptions = {},
): Promise<DraftResult> {
  const sessionId = opts.sessionId ?? 'init';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DRAFT_TIMEOUT_MS;
  const prompt = `${INIT_SYSTEM_PROMPT}\n\n---\n\n${buildInitPrompt(analysis)}`;
  const bus = client.bus ?? globalBus;

  let assistantMessageId: string | null = null;
  let text = '';
  let settled = false;

  let resolveDone!: (value: DraftResult) => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<DraftResult>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const finish = (): void => {
    if (settled) return;
    if (text.trim().length === 0) {
      fail(new Error('the model returned an empty draft'));
      return;
    }
    settled = true;
    cleanup();
    resolveDone({ markdown: cleanMarkdown(text), raw: text });
  };

  const fail = (err: unknown): void => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectDone(err);
  };

  const offStart = bus.on('message.start', (payload) => {
    if (payload.sessionId !== sessionId) return;
    if (payload.role !== 'assistant') return;
    if (assistantMessageId === null) assistantMessageId = payload.messageId;
  });

  const offPart = bus.on('message.part', (payload) => {
    if (payload.sessionId !== sessionId) return;
    if (assistantMessageId !== null && payload.messageId !== assistantMessageId) return;
    if (assistantMessageId === null) assistantMessageId = payload.messageId;
    const chunk = textOfPart(payload.part, payload.delta);
    if (chunk) text += chunk;
  });

  const offEnd = bus.on('message.end', (payload) => {
    if (payload.sessionId !== sessionId) return;
    if (assistantMessageId !== null && payload.messageId !== assistantMessageId) return;
    finish();
  });

  const timer = setTimeout(() => {
    if (text.trim().length > 0) finish();
    else fail(new Error('timed out waiting for the model to draft AGENTS.md'));
  }, timeoutMs);

  const onAbort = (): void => fail(new Error('aborted'));
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  function cleanup(): void {
    clearTimeout(timer);
    offStart();
    offPart();
    offEnd();
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }

  try {
    await client.prompt(sessionId, prompt);
  } catch (err) {
    fail(err);
  }

  return done;
}

/** Extract the text contribution of a part/delta pair. */
function textOfPart(part: Part, delta?: string): string {
  if (typeof delta === 'string' && delta.length > 0) return delta;
  if (part.type === 'text') return part.text;
  return '';
}

/**
 * Normalise a model reply into a clean markdown document: strip a wrapping
 * code fence, drop leading "here is" chatter and trailing sign-offs.
 */
export function cleanMarkdown(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  if (text === '') return '';

  // Strip a single fence wrapping the whole document.
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced && fenced[1] !== undefined) text = fenced[1].trim();

  // Drop a leading sentence before the first heading, if it is short chatter.
  const firstHeading = text.indexOf('#');
  if (firstHeading > 0) {
    const preamble = text.slice(0, firstHeading).trim();
    if (preamble.length > 0 && preamble.length < 200 && !preamble.includes('\n\n')) {
      text = text.slice(firstHeading).trim();
    }
  }

  return `${text.trimEnd()}\n`;
}

/**
 * Convenience wrapper: analyse `cwd`, draft an AGENTS.md and return it.
 * Does not write anything — the caller decides whether to persist it.
 */
export async function generateAgentsMd(
  cwd: string,
  client: PromptClient,
  opts: DraftOptions & AnalyzeOptions = {},
): Promise<string> {
  const analysis = await analyzeRepo(cwd, opts);
  const draft = await draftAgentsMd(analysis, client, opts);
  return draft.markdown;
}

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

/** Write the draft to `<cwd>/AGENTS.md`, returning the absolute path. */
export async function writeAgentsMd(cwd: string, markdown: string): Promise<string> {
  const path = join(resolve(cwd), 'AGENTS.md');
  await writeFile(path, markdown, 'utf8');
  return path;
}

/* ------------------------------------------------------------------ */
/* Slash command                                                       */
/* ------------------------------------------------------------------ */

/** The slice of `SlashCtx` that `/init` needs. */
export interface InitCtx {
  client: PromptClient & {
    state?(): { sessionId?: string };
  };
  print(text: string): void;
  /** Ask the user to confirm; defaults to accepting when absent. */
  confirm?(question: string): Promise<boolean>;
  /** Working directory to analyse; defaults to `process.cwd()`. */
  cwd?: string;
}

/** The slash-command shape (structurally matches the TUI `SlashCommand`). */
export interface InitCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: InitCtx): Promise<void>;
}

/**
 * `/init` — analyse the repository, draft AGENTS.md, confirm, write.
 *
 * The command is forgiving: a failed draft prints an error and writes nothing,
 * and a declined confirmation leaves the tree untouched.
 */
export const initCommand: InitCommand = {
  name: 'init',
  description: 'Analyse this repository and draft an AGENTS.md',
  args: '[--yes]',
  async run(args, ctx) {
    const cwd = ctx.cwd ?? process.cwd();
    const autoConfirm = /(^|\s)(--yes|-y)(\s|$)/.test(args);

    ctx.print('Analysing repository…');
    const analysis = await analyzeRepo(cwd);
    ctx.print(`Found: ${analysis.summary}`);

    const sessionId = ctx.client.state?.().sessionId ?? 'init';

    ctx.print('Drafting AGENTS.md…');
    let draft: DraftResult;
    try {
      draft = await draftAgentsMd(analysis, ctx.client, { sessionId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.print(`Could not draft AGENTS.md: ${message}`);
      return;
    }

    if (draft.markdown.trim() === '') {
      ctx.print('The model returned an empty draft; nothing written.');
      return;
    }

    ctx.print('');
    ctx.print(draft.markdown.trimEnd());
    ctx.print('');

    if (!autoConfirm && ctx.confirm) {
      const ok = await ctx.confirm('Write AGENTS.md?');
      if (!ok) {
        ctx.print('Cancelled; AGENTS.md was not written.');
        return;
      }
    }

    const path = await writeAgentsMd(cwd, draft.markdown);
    ctx.print(`Wrote ${path}`);
  },
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function isFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/** Synchronous existence probe, exported for callers that already have a path. */
export function instructionFileExists(cwd: string): boolean {
  return INSTRUCTION_NAMES.some((name) => existsSync(join(resolve(cwd), name)));
}

/** Re-exported for tests that want to build a fake message. */
export type { Message };
