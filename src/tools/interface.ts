/**
 * Tool interface + registry.
 *
 * Every tool in Argonaut is a plain object implementing `Tool`: a name, a
 * description, a JSON-schema for its input and an async `execute`. The agent
 * loop only ever sees `ToolSchema` values (name/description/parameters), which
 * are emitted from the registry — the executable half never leaves the process.
 *
 * The registry is deliberately dumb: it validates shape, keeps insertion order
 * and filters by allow/deny lists. Permission checks, snapshots and event
 * emission all happen in the loop, not here.
 */

import { ArgoError, Codes } from '../core/errors';
import type { PermissionMode, ToolOutput, Usage } from '../core/types';
import type { Skill } from '../core/skills';
import type { Prompter } from '../permissions/prompt';
import type { ToolSchema } from '../providers/interface';
import type { LoadedConfig } from '../config/loader';
import type { EventBus } from '../core/event-bus';
import type { PermissionEngine } from '../permissions/engine';
import type { SessionStore } from '../storage/sessions';

/**
 * Structural slice of the snapshot store. Declared locally (instead of
 * importing `../core/snapshot`) so this module has no dependency on a file
 * owned by another wave module; any real SnapshotStore satisfies it.
 */
export interface SnapshotLike {
  create(sessionId: string, messageId: string): Promise<{ id: string; sessionId: string; createdAt: number; messageId: string }>;
  restore(snapshotId: string, opts: { code: boolean }): Promise<string[]>;
  list(sessionId: string): Promise<Array<{ id: string; sessionId: string; createdAt: number; messageId: string }>>;
}

/** A single question shown to the user by the `question` tool. */
export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  header: string;
  text: string;
  options: QuestionOption[];
  multi?: boolean;
}

export interface QuestionRequest {
  questions: Question[];
}

/** Answer keyed by question header; free text is always allowed. */
export interface QuestionAnswer {
  answers: Array<{ header: string; values: string[] }>;
}

export interface ToolCtx {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  permissions: PermissionEngine;
  config: LoadedConfig;
  bus: EventBus;
  /** Headless: answers the first option / free-text default. */
  askUser?(q: QuestionRequest): Promise<QuestionAnswer>;
  snapshot: SnapshotLike;
  sessions: SessionStore;
  /** Short text shown to the user while the tool runs. */
  emitProgress?(text: string): void;
  /** The session's permission mode, which may differ from the configured one. */
  mode?: PermissionMode;
  /** Asks the user about a permission. Subagents use it to ask on the parent's behalf. */
  prompter?: Prompter;
  skills?: Skill[];
  /** The session's tools, MCP ones included, for a subagent to share. */
  tools?: ToolRegistry;
  /**
   * Hand over work that outlives the call. The session's turn does not end before it
   * settles, and the model is given the text it resolves to.
   */
  background?(work: Promise<string>): void;
  /** Find tools that were left out of the prompt, and offer the matches from now on. */
  findTools?(query: string): string;
  /** Count model use a tool caused, such as a subagent's, toward this session. */
  charge?(usage: Usage, costUsd: number): void;
  /** Spending left for this session, when it is limited. */
  budgetLeftUsd?: number;
}

export interface Tool<In = any> {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  isReadOnly?: boolean;
  concurrencySafe?: boolean;
  /** May be left out of the prompt, to be found with `find_tools`, when there are many. */
  deferrable?: boolean;
  execute(input: In, ctx: ToolCtx): Promise<ToolOutput>;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, message);
}

function clone<T>(value: T): T {
  const sc = (globalThis as { structuredClone?: <V>(v: V) => V }).structuredClone;
  if (typeof sc === 'function') return sc(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Normalise a tool schema into a well-formed JSON schema for an object input.
 * Tools may omit `properties`; we always emit an object schema so providers
 * that require `type: "object"` at the root keep working.
 */
function normaliseSchema(tool: Tool): Record<string, unknown> {
  const raw = tool.schema;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`tool "${tool.name}" schema must be an object`);
  }
  const schema = clone(raw) as Record<string, unknown>;
  const type = schema.type;
  if (type === undefined) {
    schema.type = 'object';
  } else if (typeof type !== 'string') {
    fail(`tool "${tool.name}" schema.type must be a string`);
  }
  if (schema.type === 'object') {
    const props = schema.properties;
    if (props === undefined) {
      schema.properties = {};
    } else if (props === null || typeof props !== 'object' || Array.isArray(props)) {
      fail(`tool "${tool.name}" schema.properties must be an object`);
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== 'string')) {
        fail(`tool "${tool.name}" schema.required must be an array of strings`);
      }
    }
  }
  return schema;
}

function validateTool(tool: Tool): void {
  if (tool === null || typeof tool !== 'object') fail('tool must be an object');
  if (typeof tool.name !== 'string' || !NAME_RE.test(tool.name)) {
    fail(`invalid tool name: ${String(tool.name)}`);
  }
  if (typeof tool.description !== 'string' || tool.description.trim() === '') {
    fail(`tool "${tool.name}" needs a non-empty description`);
  }
  if (typeof tool.execute !== 'function') {
    fail(`tool "${tool.name}" needs an execute function`);
  }
  if (tool.isReadOnly !== undefined && typeof tool.isReadOnly !== 'boolean') {
    fail(`tool "${tool.name}" isReadOnly must be a boolean`);
  }
  if (tool.concurrencySafe !== undefined && typeof tool.concurrencySafe !== 'boolean') {
    fail(`tool "${tool.name}" concurrencySafe must be a boolean`);
  }
}

/**
 * Match a tool name against a filter entry. Entries are exact names or
 * wildcard patterns (`*`, `mcp_*`, `task_*`). A bare `*` matches everything.
 */
function matches(name: string, pattern: string): boolean {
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
  return patterns.some((p) => matches(name, p));
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  add(t: Tool): void {
    validateTool(t);
    if (this.tools.has(t.name)) {
      fail(`tool "${t.name}" is already registered`);
    }
    // Validate eagerly so a broken schema fails at registration, not at call time.
    normaliseSchema(t);
    this.tools.set(t.name, t);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /**
   * Emit provider-facing schemas. `allowed` is a whitelist (empty/undefined =
   * everything), `disallowed` is applied afterwards and always wins.
   */
  schemas(allowed?: string[], disallowed?: string[]): ToolSchema[] {
    const out: ToolSchema[] = [];
    for (const tool of this.tools.values()) {
      if (allowed && allowed.length > 0 && !matchesAny(tool.name, allowed)) continue;
      if (disallowed && disallowed.length > 0 && matchesAny(tool.name, disallowed)) continue;
      out.push({
        name: tool.name,
        description: tool.description,
        parameters: normaliseSchema(tool),
      });
    }
    return out;
  }
}

/** Registry the scaffold populates with the wave-1 built-in tools. */
export const builtinTools = new ToolRegistry();
