import type { Message, Part, SessionMeta } from './types.ts';
import type { LoadedConfig, PermissionRule } from '../config/schema.ts';
import type { ResolvedAgent } from './agents.ts';
import type { Skill } from './skills.ts';
import type { SessionStore } from '../storage/sessions.ts';
import type { ToolRegistry } from '../tools/interface.ts';
import type { ToolSchema } from '../providers/interface.ts';

/**
 * Fully assembled prompt context for one model call.
 *
 * `system` blocks are ordered from most stable to most volatile so providers can
 * cache the prefix: identity → project rules → permission rules → skills index.
 * `messages` is a windowed view of the session transcript (oldest first).
 */
export interface BuiltContext {
  system: string[];
  messages: Message[];
  tools: ToolSchema[];
  approxTokens: number;
}

/** Rough chars-per-token ratio used for the approximation (contract: chars / 4). */
const CHARS_PER_TOKEN = 4;

/** Fallback transcript window when the config does not specify one. */
const DEFAULT_WINDOW_TOKENS = 15_000;

/** Parts that carry no textual payload for the model. */
const SILENT_PARTS = new Set(['file', 'image']);

function partText(part: Part): string {
  switch (part.type) {
    case 'text':
      return part.text;
    case 'reasoning':
      return part.text;
    case 'tool_call':
      return `${part.name}(${safeJson(part.input)})`;
    case 'tool_result':
      return part.output?.text ?? '';
    case 'patch':
      return part.patchText;
    default:
      return '';
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function messageText(message: Message): string {
  let out = '';
  for (const part of message.parts) {
    if (SILENT_PARTS.has(part.type)) continue;
    const text = partText(part);
    if (text) out += text + '\n';
  }
  return out;
}

function approxTokensOf(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function ruleLine(rule: PermissionRule): string {
  return `- ${rule.effect}: ${rule.action}(${rule.pattern})`;
}

function identityBlock(agent: ResolvedAgent, session: SessionMeta, cwd: string): string {
  const lines: string[] = [
    'You are Argonaut, an autonomous coding agent working inside a terminal.',
    `Active agent: ${agent.name}${agent.mode ? ` (${agent.mode})` : ''}.`,
  ];
  if (agent.description) lines.push(agent.description);
  lines.push(`Working directory: ${cwd}`);
  if (session.model) lines.push(`Model: ${session.model}`);
  lines.push(
    'Prefer reading files before editing them, keep changes minimal, and verify your work with the available tools.',
  );
  return lines.join('\n');
}

function skillsBlock(skills: Skill[]): string {
  const lines = [
    '## Available skills',
    '',
    'Load a skill with the `skill` tool when its trigger matches the task.',
    '',
  ];
  for (const skill of skills) {
    const bits = [`- ${skill.name}`];
    if (skill.description) bits.push(`— ${skill.description}`);
    if (skill.whenToUse) bits.push(`(use when: ${skill.whenToUse})`);
    lines.push(bits.join(' '));
  }
  return lines.join('\n');
}

function assembleSystem(args: {
  session: SessionMeta;
  agent: ResolvedAgent;
  cfg: LoadedConfig;
  instructions: string[];
  skills: Skill[];
  cwd: string;
}): string[] {
  const blocks: string[] = [identityBlock(args.agent, args.session, args.cwd)];

  const instructions = args.instructions.filter((i) => i.trim().length > 0);
  if (instructions.length > 0) {
    blocks.push(`## Project instructions\n\n${instructions.join('\n\n---\n\n')}`);
  }

  // Managed denies cannot be overridden, so surface them first; then the
  // layered config rules; then agent-scoped rules (most specific last).
  const rules: PermissionRule[] = [
    ...(args.cfg.config.permissions?.managed_denies ?? []),
    ...(args.cfg.config.permissions?.rules ?? []),
    ...(args.agent.permissions ?? []),
  ];
  if (rules.length > 0) {
    blocks.push(`## Permission rules\n\n${rules.map(ruleLine).join('\n')}`);
  }

  const skills = args.skills.filter((s) => s.userInvocable !== false);
  if (skills.length > 0) {
    blocks.push(skillsBlock(skills));
  }

  return blocks;
}

function windowBudget(cfg: LoadedConfig): number {
  const configured = cfg.config.compaction?.keepTokens;
  if (typeof configured === 'number' && configured > 0) return configured;
  return DEFAULT_WINDOW_TOKENS;
}

/**
 * Keeps the newest messages that fit the budget, always keeping at least the
 * final message. Leading orphaned tool results (whose call fell out of the
 * window) are trimmed so the transcript stays provider-valid — but never down
 * to an empty window: the final message always survives.
 */
function windowMessages(messages: Message[], budgetTokens: number): Message[] {
  const kept: Message[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const cost = approxTokensOf(messageText(message));
    if (kept.length > 0 && used + cost > budgetTokens) break;
    kept.push(message);
    used += cost;
  }
  kept.reverse();

  while (kept.length > 1 && isOrphaned(kept[0]!)) kept.shift();
  return kept;
}

function isOrphaned(message: Message): boolean {
  if (message.role === 'tool') return true;
  if (message.parts.length === 0) return true;
  return message.parts.every((p) => p.type === 'tool_result');
}

/**
 * Match a tool name against a filter entry. Entries are exact names or glob
 * patterns (`*`, `mcp_*`, `task_*`), mirroring the tool registry's semantics so
 * allow and deny lists behave identically.
 */
function matchesPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (!pattern.includes('*')) return false;
  const re = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((chunk) => chunk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );
  return re.test(name);
}

function matchesAny(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesPattern(name, pattern));
}

async function loadBuiltinRegistry(): Promise<ToolRegistry | undefined> {
  try {
    const mod = (await import('../tools/interface.ts')) as { builtinTools?: ToolRegistry };
    return mod.builtinTools;
  } catch {
    return undefined;
  }
}

async function resolveTools(args: {
  agent: ResolvedAgent;
  tools?: ToolRegistry;
}): Promise<ToolSchema[]> {
  const registry = args.tools ?? (await loadBuiltinRegistry());
  if (!registry) return [];

  const allowed = args.agent.tools;
  const disallowed = args.agent.disallowed_tools ?? [];

  const selected = registry
    .list()
    .filter((tool) => {
      if (allowed && allowed.length > 0 && !matchesAny(tool.name, allowed)) return false;
      if (disallowed.length > 0 && matchesAny(tool.name, disallowed)) return false;
      return true;
    })
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.schema,
    }));

  const seen = new Set<string>();
  return selected.filter((schema) => {
    if (seen.has(schema.name)) return false;
    seen.add(schema.name);
    return true;
  });
}

/**
 * Builds the prompt context for the next model call: system blocks, a windowed
 * transcript, the agent's permitted tool schemas and a rough token estimate.
 */
export async function buildContext(args: {
  session: SessionMeta;
  agent: ResolvedAgent;
  store: SessionStore;
  cfg: LoadedConfig;
  instructions: string[];
  skills: Skill[];
  cwd: string;
  /** Optional registry override; falls back to the builtin registry when omitted. */
  tools?: ToolRegistry;
}): Promise<BuiltContext> {
  const system = assembleSystem(args);

  const transcript = await args.store.getMessages(args.session.id);
  const messages = windowMessages(transcript, windowBudget(args.cfg));

  const tools = await resolveTools({ agent: args.agent, tools: args.tools });

  let chars = 0;
  for (const block of system) chars += block.length;
  for (const message of messages) chars += messageText(message).length;
  for (const schema of tools) {
    chars += schema.name.length + schema.description.length + safeJson(schema.parameters).length;
  }

  return {
    system,
    messages,
    tools,
    approxTokens: Math.ceil(chars / CHARS_PER_TOKEN),
  };
}
