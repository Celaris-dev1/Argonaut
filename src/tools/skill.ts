/**
 * `skill` tool — load a SKILL.md body into the conversation on demand.
 *
 * Skills are discovered by the skills loader (`src/core/skills.ts`) and only
 * their name/description/when-to-use line is injected into the system prompt.
 * When the model decides a skill applies, it calls this tool with the skill id
 * and the body is returned as a tool result, so the full instructions enter the
 * transcript exactly once and only when needed.
 *
 * Contract (§2 / §11):
 *   input:  { id: string, args?: string | string[] | Record<string, unknown> }
 *   output: ToolOutput whose `text` is the rendered SKILL.md body.
 *
 * Model invocation can be disabled per skill. The skills loader surfaces that
 * as `userInvocable: false` (the inverse of Claude's
 * `disable-model-invocation: true`); a skill carrying an explicit
 * `disableModelInvocation: true` flag is treated the same way. Such skills are
 * still loadable by the user through slash commands, but this tool refuses
 * them so the model cannot pull in instructions it was not meant to see.
 *
 * Argument handling is deliberately small and predictable:
 *   - `$ARGUMENTS`            → the raw argument string
 *   - `$1`, `$2`, …           → positional arguments (shell-like quoting)
 *   - `{{name}}`              → named argument from an object payload
 * If the body contains no placeholder, the arguments are appended under an
 * `## Arguments` heading so nothing is silently dropped.
 *
 * Substitution is a single pass: text inserted for one placeholder is never
 * rescanned, so an argument value that happens to contain `$1` or `{{x}}` is
 * emitted verbatim instead of being expanded again.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type { Tool, ToolCtx } from './interface';

/**
 * Structural view of a skill. Mirrors `Skill` from the skills loader without
 * importing it at runtime, so this module works even while that loader is
 * still being written (and in isolation tests).
 */
export interface SkillLike {
  name: string;
  description?: string;
  whenToUse?: string;
  allowedTools?: string[];
  model?: string;
  contextFork?: boolean;
  userInvocable?: boolean;
  /** Optional explicit flag some loaders pass through verbatim. */
  disableModelInvocation?: boolean;
  body: string;
  dir: string;
}

export type SkillLoader = (cwd: string) => Promise<SkillLike[]>;

export interface SkillToolInput {
  id: string;
  args?: string | string[] | Record<string, unknown>;
}

export interface SkillToolOptions {
  /** Override skill discovery (tests, custom loaders). Defaults to `loadSkills`. */
  loadSkills?: SkillLoader;
}

/** Heading used when arguments are appended to a body without placeholders. */
const ARGUMENTS_HEADING = '## Arguments';

/* ------------------------------------------------------------------ */
/* Skill discovery                                                     */
/* ------------------------------------------------------------------ */

/**
 * Default loader: dynamically import the skills loader so a missing module
 * surfaces as a clean `tool.failed` instead of a module-resolution crash.
 */
async function defaultLoadSkills(cwd: string): Promise<SkillLike[]> {
  let mod: { loadSkills?: (dir: string) => Promise<SkillLike[]> };
  try {
    mod = (await import('../core/skills.ts')) as typeof mod;
  } catch (err) {
    throw new ArgoError(Codes.ToolFailed, 'skill: skills loader is unavailable', err);
  }
  if (typeof mod.loadSkills !== 'function') {
    throw new ArgoError(Codes.ToolFailed, 'skill: skills loader does not export loadSkills');
  }
  try {
    const skills = await mod.loadSkills(cwd);
    return Array.isArray(skills) ? skills : [];
  } catch (err) {
    if (err instanceof ArgoError) throw err;
    throw new ArgoError(Codes.ToolFailed, `skill: failed to load skills from ${cwd}`, err);
  }
}

/** Normalise a model-supplied id: trim and drop a leading slash. */
function normaliseId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ArgoError(Codes.ToolFailed, 'skill: "id" must be a string');
  }
  const id = raw.trim().replace(/^\/+/, '').trim();
  if (id === '') {
    throw new ArgoError(Codes.ToolFailed, 'skill: "id" must not be empty');
  }
  return id;
}

/** Find a skill by id: exact match first, then case-insensitive. */
function findSkill(skills: readonly SkillLike[], id: string): SkillLike | undefined {
  const exact = skills.find((s) => s.name === id);
  if (exact) return exact;
  const lower = id.toLowerCase();
  return skills.find((s) => s.name.toLowerCase() === lower);
}

/**
 * True when the model is not allowed to invoke this skill.
 *
 * The skills loader maps `user-invocable: false` onto `userInvocable`; the
 * Claude-compatible `disable-model-invocation: true` key is not part of the
 * `Skill` shape, so when neither flag is present we sniff the skill's own
 * SKILL.md frontmatter. A missing or unreadable file simply means "enabled".
 */
async function isModelInvocationDisabled(skill: SkillLike): Promise<boolean> {
  if (skill.disableModelInvocation === true) return true;
  if (skill.userInvocable === false) return true;
  if (skill.userInvocable === true || skill.disableModelInvocation === false) return false;
  return sniffDisableFlag(skill.dir);
}

/** Read `disable-model-invocation` from a skill directory's SKILL.md. */
async function sniffDisableFlag(dir: string): Promise<boolean> {
  if (typeof dir !== 'string' || dir === '') return false;
  let raw: string;
  try {
    raw = await readFile(join(dir, 'SKILL.md'), 'utf8');
  } catch {
    return false;
  }
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return false;
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^\s*disable[-_ ]?model[-_ ]?invocation\s*:\s*(.+?)\s*$/.exec(line);
    if (kv) return /^(true|yes|on|1)$/i.test(kv[1]!.replace(/^["']|["']$/g, ''));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Argument handling                                                   */
/* ------------------------------------------------------------------ */

interface NormalisedArgs {
  raw: string;
  positional: string[];
  named: Record<string, string>;
}

/** Split a string into shell-like tokens, honouring single and double quotes. */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (started || current !== '') {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
  }
  if (started || current !== '') tokens.push(current);
  return tokens;
}

/** Coerce an arbitrary argument value to the string shown in the body. */
function stringifyArgValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function normaliseArgs(raw: unknown): NormalisedArgs {
  if (raw === undefined || raw === null) {
    return { raw: '', positional: [], named: {} };
  }
  if (typeof raw === 'string') {
    return { raw, positional: tokenize(raw), named: {} };
  }
  if (Array.isArray(raw)) {
    const positional = raw.map((v) => stringifyArgValue(v));
    return { raw: positional.join(' '), positional, named: {} };
  }
  if (typeof raw === 'object') {
    const named: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      named[key] = stringifyArgValue(value);
    }
    let rawText: string;
    try {
      const json = JSON.stringify(raw);
      rawText = json === undefined ? String(raw) : json;
    } catch {
      rawText = String(raw);
    }
    return { raw: rawText, positional: [], named };
  }
  throw new ArgoError(Codes.ToolFailed, 'skill: "args" must be a string, array or object');
}

/** One combined pattern so every placeholder is expanded exactly once. */
const PLACEHOLDER_RE = /\$ARGUMENTS\b|\$([1-9]\d?)\b|\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/**
 * Replace placeholders in the body. Returns the rendered text plus whether any
 * placeholder was consumed, so callers can decide to append the raw arguments.
 *
 * A single `replace` pass guarantees that substituted values are not scanned
 * again for further placeholders.
 */
function substitute(body: string, args: NormalisedArgs): { text: string; used: boolean } {
  let used = false;

  const text = body.replace(
    PLACEHOLDER_RE,
    (match: string, digits: string | undefined, key: string | undefined): string => {
      if (digits !== undefined) {
        const index = Number(digits) - 1;
        if (index < 0 || index >= args.positional.length) return '';
        used = true;
        return args.positional[index]!;
      }
      if (key !== undefined) {
        if (!Object.prototype.hasOwnProperty.call(args.named, key)) return match;
        used = true;
        return args.named[key]!;
      }
      // `$ARGUMENTS`
      used = true;
      return args.raw;
    },
  );

  return { text, used };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderSkill(skill: SkillLike, args: NormalisedArgs): string {
  const header: string[] = [`Skill: ${skill.name}`];
  if (skill.allowedTools && skill.allowedTools.length > 0) {
    header.push(`Allowed tools: ${skill.allowedTools.join(', ')}`);
  }
  if (skill.model) header.push(`Preferred model: ${skill.model}`);
  if (skill.contextFork) header.push('Runs in a forked context.');

  const body = typeof skill.body === 'string' ? skill.body : '';
  const { text, used } = substitute(body, args);

  const sections: string[] = [header.join('\n')];
  if (text.trim() !== '') sections.push(text.trim());

  if (!used && args.raw.trim() !== '') {
    sections.push(`${ARGUMENTS_HEADING}\n\n${args.raw}`);
  }

  return sections.join('\n\n');
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

const schema: Record<string, unknown> = {
  type: 'object',
  properties: {
    id: {
      type: 'string',
      description: 'Skill id as listed in the "Available skills" section (e.g. "review" or "team/review").',
    },
    args: {
      type: 'string',
      description:
        'Optional arguments for the skill. Substituted into $ARGUMENTS, $1, $2, … placeholders; ' +
        'an object payload fills {{name}} placeholders instead.',
    },
  },
  required: ['id'],
  additionalProperties: false,
};

/**
 * Build a `skill` tool. Passing `loadSkills` swaps out discovery, which keeps
 * the tool testable without touching the filesystem or the real loader.
 */
export function createSkillTool(options: SkillToolOptions = {}): Tool<SkillToolInput> {
  const load: SkillLoader = options.loadSkills ?? defaultLoadSkills;

  return {
    name: 'skill',
    description:
      'Load the full instructions of a skill by id. Call this when a skill listed under ' +
      '"Available skills" matches the task at hand; the SKILL.md body is returned as the tool result. ' +
      'Skills marked as not model-invocable cannot be loaded this way.',
    schema,
    isReadOnly: true,
    concurrencySafe: true,

    async execute(input: SkillToolInput, ctx: ToolCtx): Promise<ToolOutput> {
      if (ctx?.signal?.aborted) {
        throw new ArgoError(Codes.Abort, 'skill: aborted before execution');
      }

      const id = normaliseId(input?.id);
      const args = normaliseArgs(input?.args);

      let skills: SkillLike[];
      try {
        skills = await load(ctx.cwd);
      } catch (err) {
        if (err instanceof ArgoError) throw err;
        throw new ArgoError(Codes.ToolFailed, `skill: failed to load skills from ${ctx.cwd}`, err);
      }
      if (!Array.isArray(skills)) skills = [];

      if (ctx?.signal?.aborted) {
        throw new ArgoError(Codes.Abort, 'skill: aborted while loading skills');
      }

      const skill = findSkill(skills, id);
      if (!skill) {
        const available: string[] = [];
        for (const candidate of skills) {
          if (!(await isModelInvocationDisabled(candidate))) available.push(candidate.name);
        }
        available.sort();
        const suffix = available.length > 0 ? ` Available skills: ${available.join(', ')}.` : ' No skills are available.';
        throw new ArgoError(Codes.ToolFailed, `skill: unknown skill "${id}".${suffix}`);
      }

      if (await isModelInvocationDisabled(skill)) {
        throw new ArgoError(
          Codes.ToolFailed,
          `skill: "${skill.name}" has model invocation disabled (disable-model-invocation)`,
        );
      }

      if (ctx?.signal?.aborted) {
        throw new ArgoError(Codes.Abort, 'skill: aborted before rendering');
      }

      const text = renderSkill(skill, args);
      ctx.emitProgress?.(`Loaded skill: ${skill.name}`);
      return { text };
    },
  };
}

/** Default `skill` tool wired to the real skills loader. */
export const skillTool: Tool<SkillToolInput> = createSkillTool();

/** Register the skill tool on a registry (or any object with a compatible `add`). */
export function registerSkillTool(registry: { add(t: Tool): void }): void {
  registry.add(skillTool);
}

export default skillTool;
