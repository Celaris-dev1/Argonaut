/**
 * core-types — the shared vocabulary of Argonaut.
 *
 * This module is intentionally logic-free: it declares the data shapes that
 * every other module speaks, plus structural type guards so that data coming
 * from disk (sqlite rows, JSON imports, provider payloads) can be narrowed
 * without trusting it.
 */

/* ------------------------------------------------------------------ */
/* Roles & parts                                                       */
/* ------------------------------------------------------------------ */

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export type PartType =
  | 'text'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'file'
  | 'image'
  | 'patch';

export type EffortLevel = 'low' | 'medium' | 'high' | 'max';

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ReasoningPart {
  type: 'reasoning';
  text: string;
  effort?: EffortLevel;
  /** How the provider sent it, when it can be sent back the same way. */
  field?: 'reasoning' | 'reasoning_content' | 'thinking';
}

export interface ToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  output: ToolOutput;
  isError?: boolean;
}

export interface FilePart {
  type: 'file';
  path: string;
  mime: string;
  data?: Uint8Array;
  blobHash?: string;
}

export interface ImagePart {
  type: 'image';
  mime: string;
  data?: Uint8Array;
  blobHash?: string;
}

export interface PatchPart {
  type: 'patch';
  patchText: string;
}

export type Part =
  | TextPart
  | ReasoningPart
  | ToolCallPart
  | ToolResultPart
  | FilePart
  | ImagePart
  | PatchPart;

/* ------------------------------------------------------------------ */
/* Messages & usage                                                    */
/* ------------------------------------------------------------------ */

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface Message {
  id: string;
  sessionId: string;
  role: Role;
  parts: Part[];
  createdAt: number;
  usage?: Usage;
  costUsd?: number;
  model?: string;
  agent?: string;
  parentMessageId?: string;
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export interface SessionMeta {
  id: string;
  projectDir: string;
  title: string;
  parentId?: string;
  agent: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  forkOf?: string;
}

export type PermissionMode = 'ask' | 'accept-edits' | 'plan' | 'dont-ask' | 'yolo';

/* ------------------------------------------------------------------ */
/* Tool output & models                                                */
/* ------------------------------------------------------------------ */

export interface ToolOutput {
  text: string;
  spilledToFile?: string;
  truncated?: boolean;
  attachments?: Array<FilePart | ImagePart>;
}

export interface ModelInfo {
  id: string;
  provider: string;
  context: number;
  maxOutput: number;
  inputCost: number;
  outputCost: number;
  capabilities: {
    tools: boolean;
    vision: boolean;
    reasoning: boolean;
    attachments: boolean;
  };
  variants?: Record<string, Record<string, unknown>>;
}

/* ------------------------------------------------------------------ */
/* Primitive guards                                                    */
/* ------------------------------------------------------------------ */

const ROLES: readonly Role[] = ['user', 'assistant', 'system', 'tool'];
const PART_TYPES: readonly PartType[] = [
  'text',
  'reasoning',
  'tool_call',
  'tool_result',
  'file',
  'image',
  'patch',
];
const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];
const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'accept-edits',
  'plan',
  'dont-ask',
  'yolo',
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isOptionalString(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string';
}

function isOptionalBoolean(v: unknown): v is boolean | undefined {
  return v === undefined || typeof v === 'boolean';
}

function isOptionalFiniteNumber(v: unknown): v is number | undefined {
  return v === undefined || isFiniteNumber(v);
}

function isOptionalBytes(v: unknown): v is Uint8Array | undefined {
  return v === undefined || v instanceof Uint8Array;
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

export function isPartType(v: unknown): v is PartType {
  return typeof v === 'string' && (PART_TYPES as readonly string[]).includes(v);
}

export function isEffortLevel(v: unknown): v is EffortLevel {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v);
}

export function isPermissionMode(v: unknown): v is PermissionMode {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
}

/* ------------------------------------------------------------------ */
/* Part guards                                                         */
/* ------------------------------------------------------------------ */

export function isTextPart(v: unknown): v is TextPart {
  return isRecord(v) && v.type === 'text' && typeof v.text === 'string';
}

export function isReasoningPart(v: unknown): v is ReasoningPart {
  return (
    isRecord(v) &&
    v.type === 'reasoning' &&
    typeof v.text === 'string' &&
    (v.effort === undefined || isEffortLevel(v.effort)) &&
    (v.field === undefined || v.field === 'reasoning' || v.field === 'reasoning_content' || v.field === 'thinking')
  );
}

export function isToolCallPart(v: unknown): v is ToolCallPart {
  return (
    isRecord(v) &&
    v.type === 'tool_call' &&
    isNonEmptyString(v.id) &&
    isNonEmptyString(v.name) &&
    isRecord(v.input)
  );
}

export function isToolResultPart(v: unknown): v is ToolResultPart {
  return (
    isRecord(v) &&
    v.type === 'tool_result' &&
    isNonEmptyString(v.callId) &&
    isToolOutput(v.output) &&
    isOptionalBoolean(v.isError)
  );
}

export function isFilePart(v: unknown): v is FilePart {
  return (
    isRecord(v) &&
    v.type === 'file' &&
    typeof v.path === 'string' &&
    typeof v.mime === 'string' &&
    isOptionalBytes(v.data) &&
    isOptionalString(v.blobHash)
  );
}

export function isImagePart(v: unknown): v is ImagePart {
  return (
    isRecord(v) &&
    v.type === 'image' &&
    typeof v.mime === 'string' &&
    isOptionalBytes(v.data) &&
    isOptionalString(v.blobHash)
  );
}

export function isPatchPart(v: unknown): v is PatchPart {
  return isRecord(v) && v.type === 'patch' && typeof v.patchText === 'string';
}

export function isPart(v: unknown): v is Part {
  if (!isRecord(v)) return false;
  switch (v.type) {
    case 'text':
      return isTextPart(v);
    case 'reasoning':
      return isReasoningPart(v);
    case 'tool_call':
      return isToolCallPart(v);
    case 'tool_result':
      return isToolResultPart(v);
    case 'file':
      return isFilePart(v);
    case 'image':
      return isImagePart(v);
    case 'patch':
      return isPatchPart(v);
    default:
      return false;
  }
}

export function isPartArray(v: unknown): v is Part[] {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (!isPart(v[i])) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Usage / ToolOutput / Message / SessionMeta / ModelInfo guards       */
/* ------------------------------------------------------------------ */

export function isUsage(v: unknown): v is Usage {
  return (
    isRecord(v) &&
    isFiniteNumber(v.input) &&
    isFiniteNumber(v.output) &&
    isFiniteNumber(v.cacheRead) &&
    isFiniteNumber(v.cacheWrite) &&
    isFiniteNumber(v.reasoning)
  );
}

export function isToolOutput(v: unknown): v is ToolOutput {
  if (!isRecord(v) || typeof v.text !== 'string') return false;
  if (!isOptionalString(v.spilledToFile)) return false;
  if (!isOptionalBoolean(v.truncated)) return false;
  if (v.attachments !== undefined) {
    if (!Array.isArray(v.attachments)) return false;
    for (let i = 0; i < v.attachments.length; i++) {
      const a = v.attachments[i];
      if (!isFilePart(a) && !isImagePart(a)) return false;
    }
  }
  return true;
}

export function isMessage(v: unknown): v is Message {
  return (
    isRecord(v) &&
    isNonEmptyString(v.id) &&
    isNonEmptyString(v.sessionId) &&
    isRole(v.role) &&
    isPartArray(v.parts) &&
    isFiniteNumber(v.createdAt) &&
    (v.usage === undefined || isUsage(v.usage)) &&
    isOptionalFiniteNumber(v.costUsd) &&
    isOptionalString(v.model) &&
    isOptionalString(v.agent) &&
    isOptionalString(v.parentMessageId)
  );
}

export function isSessionMeta(v: unknown): v is SessionMeta {
  return (
    isRecord(v) &&
    isNonEmptyString(v.id) &&
    typeof v.projectDir === 'string' &&
    typeof v.title === 'string' &&
    isOptionalString(v.parentId) &&
    typeof v.agent === 'string' &&
    typeof v.model === 'string' &&
    isFiniteNumber(v.createdAt) &&
    isFiniteNumber(v.updatedAt) &&
    typeof v.archived === 'boolean' &&
    isOptionalString(v.forkOf)
  );
}

export function isModelInfo(v: unknown): v is ModelInfo {
  if (!isRecord(v)) return false;
  if (!isNonEmptyString(v.id) || !isNonEmptyString(v.provider)) return false;
  if (!isFiniteNumber(v.context) || !isFiniteNumber(v.maxOutput)) return false;
  if (!isFiniteNumber(v.inputCost) || !isFiniteNumber(v.outputCost)) return false;
  const caps = v.capabilities;
  if (
    !isRecord(caps) ||
    typeof caps.tools !== 'boolean' ||
    typeof caps.vision !== 'boolean' ||
    typeof caps.reasoning !== 'boolean' ||
    typeof caps.attachments !== 'boolean'
  ) {
    return false;
  }
  if (v.variants !== undefined) {
    if (!isRecord(v.variants)) return false;
    for (const variant of Object.values(v.variants)) {
      if (!isRecord(variant)) return false;
    }
  }
  return true;
}
