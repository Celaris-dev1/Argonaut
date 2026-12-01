/**
 * structured-output — `--json-schema` support.
 *
 * Injects a `structured_output` tool whose parameters are the caller supplied
 * JSON schema. The model is expected to terminate the turn by calling that
 * tool; the tool validates the arguments against the schema and fails with
 * `tool.failed` when they do not match, which lets the loop retry exactly once
 * before giving up.
 *
 * Only a deliberately small subset of JSON Schema is supported:
 *   type (string | string[]), properties, required, additionalProperties,
 *   items, enum, const, minimum, maximum, minLength, maxLength, minItems,
 *   maxItems, pattern.
 *
 * Errors are `ArgoError`s: `config.invalid` for an unusable schema at
 * construction time, `tool.failed` for a payload that does not match.
 */

import { ArgoError, Codes } from '../core/errors.ts';
import type { ToolOutput } from '../core/types.ts';
import type { Tool, ToolCtx, ToolRegistry } from '../tools/interface.ts';

// Codes are inlined as literals: other suites `mock.module` the errors module
// with a partial `Codes` object, and the values are contract-stable anyway.
const CODE_CONFIG_INVALID = Codes?.ConfigInvalid ?? 'config.invalid';
const CODE_TOOL_FAILED = Codes?.ToolFailed ?? 'tool.failed';

interface ArgoLikeError extends Error {
  code: string;
  retryExhausted?: boolean;
}

function argoError(code: string, message: string): ArgoLikeError {
  return new ArgoError(code, message) as ArgoLikeError;
}

function fail(code: string, message: string): never {
  throw argoError(code, message);
}

/* -------------------------------------------------------------------------- */
/* schema subset                                                              */
/* -------------------------------------------------------------------------- */

type JsonSchema = Record<string, unknown>;

const KNOWN_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

const MAX_ATTEMPTS = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Own-property check. `in` walks the prototype chain, so a payload key like
 * `toString` or `constructor` would otherwise look present (and a schema key
 * of the same name would look declared).
 */
function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return `string ${JSON.stringify(truncate(value))}`;
  if (typeof value === 'number') return `number ${value}`;
  if (typeof value === 'boolean') return `boolean ${value}`;
  if (typeof value === 'object') return 'object';
  return typeof value;
}

function truncate(text: string, max = 40): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function declaredTypes(schema: JsonSchema): string[] | null {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === 'string');
  return null;
}

function joinPath(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  return path === '' ? key : `${path}.${key}`;
}

function validateNode(value: unknown, schema: JsonSchema, path: string, errors: string[]): void {
  const where = path === '' ? '(root)' : path;

  const types = declaredTypes(schema);
  if (types && types.length > 0) {
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${where}: expected ${types.join(' | ')}, got ${describe(value)}`);
      return;
    }
  }

  if ('const' in schema && !deepEqual(value, schema.const)) {
    errors.push(`${where}: expected constant ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum;
    if (!allowed.some((candidate) => deepEqual(value, candidate))) {
      errors.push(
        `${where}: expected one of ${allowed.map((v) => JSON.stringify(v)).join(', ')}, got ${describe(value)}`,
      );
    }
  }

  if (typeof value === 'string') {
    const minLength = schema.minLength;
    const maxLength = schema.maxLength;
    if (typeof minLength === 'number' && value.length < minLength) {
      errors.push(`${where}: string shorter than ${minLength}`);
    }
    if (typeof maxLength === 'number' && value.length > maxLength) {
      errors.push(`${where}: string longer than ${maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      let re: RegExp | null = null;
      try {
        re = new RegExp(schema.pattern);
      } catch {
        re = null;
      }
      if (re && !re.test(value)) {
        errors.push(`${where}: string does not match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number') {
    const minimum = schema.minimum;
    const maximum = schema.maximum;
    if (typeof minimum === 'number' && value < minimum) {
      errors.push(`${where}: number below minimum ${minimum}`);
    }
    if (typeof maximum === 'number' && value > maximum) {
      errors.push(`${where}: number above maximum ${maximum}`);
    }
  }

  if (Array.isArray(value)) {
    const minItems = schema.minItems;
    const maxItems = schema.maxItems;
    if (typeof minItems === 'number' && value.length < minItems) {
      errors.push(`${where}: array shorter than ${minItems} items`);
    }
    if (typeof maxItems === 'number' && value.length > maxItems) {
      errors.push(`${where}: array longer than ${maxItems} items`);
    }
    const items = schema.items;
    if (isPlainObject(items)) {
      value.forEach((entry, index) => validateNode(entry, items, joinPath(path, index), errors));
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === 'string')
      : [];

    for (const key of required) {
      if (!hasOwn(value, key)) errors.push(`${joinPath(path, key)}: required property missing`);
    }

    for (const [key, childSchema] of Object.entries(properties)) {
      if (!hasOwn(value, key)) continue;
      if (!isPlainObject(childSchema)) continue;
      validateNode(value[key], childSchema, joinPath(path, key), errors);
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!hasOwn(properties, key)) errors.push(`${joinPath(path, key)}: unexpected property`);
      }
    }
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => deepEqual(entry, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    return ak.length === bk.length && ak.every((k) => hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Validate `value` against the supported schema subset.
 * Returns a list of human readable problems; empty means valid.
 */
function validate(value: unknown, schema: JsonSchema): string[] {
  const errors: string[] = [];
  validateNode(value, schema, '', errors);
  return errors;
}

/* -------------------------------------------------------------------------- */
/* schema sanity check                                                        */
/* -------------------------------------------------------------------------- */

function assertNodeSchema(schema: unknown, path: string): void {
  const where = path === '' ? '(root)' : path;
  if (!isPlainObject(schema)) {
    fail(CODE_CONFIG_INVALID, `json schema at ${where} must be an object`);
  }
  const types = declaredTypes(schema);
  if (types) {
    for (const t of types) {
      if (!KNOWN_TYPES.has(t)) {
        fail(CODE_CONFIG_INVALID, `json schema uses unsupported type "${t}" at ${where}`);
      }
    }
  }
  if ('properties' in schema) {
    if (!isPlainObject(schema.properties)) {
      fail(CODE_CONFIG_INVALID, `json schema "properties" at ${where} must be an object`);
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      assertNodeSchema(child, joinPath(path, key));
    }
  }
  if ('required' in schema) {
    if (!Array.isArray(schema.required) || schema.required.some((k) => typeof k !== 'string')) {
      fail(CODE_CONFIG_INVALID, `json schema "required" at ${where} must be an array of strings`);
    }
  }
  if ('enum' in schema) {
    if (!Array.isArray(schema.enum)) {
      fail(CODE_CONFIG_INVALID, `json schema "enum" at ${where} must be an array`);
    }
  }
  if ('items' in schema) {
    if (!isPlainObject(schema.items)) {
      fail(CODE_CONFIG_INVALID, `json schema "items" at ${where} must be an object`);
    }
    assertNodeSchema(schema.items, `${where}[]`);
  }
}

function assertUsableSchema(schema: unknown): asserts schema is JsonSchema {
  assertNodeSchema(schema, '');
  const root = schema as JsonSchema;
  const types = declaredTypes(root);
  if (types) {
    if (!types.includes('object')) {
      fail(CODE_CONFIG_INVALID, 'json schema root must be of type "object"');
    }
  } else if (!isPlainObject(root.properties)) {
    fail(CODE_CONFIG_INVALID, 'json schema root must declare type "object" or properties');
  }
}

/* -------------------------------------------------------------------------- */
/* retry bookkeeping                                                          */
/* -------------------------------------------------------------------------- */

interface AttemptState {
  attempts: number;
  lastErrors: string[];
}

function sessionKey(ctx: ToolCtx | undefined): string {
  const id = ctx?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : 'default';
}

/* -------------------------------------------------------------------------- */
/* public API                                                                 */
/* -------------------------------------------------------------------------- */

const TOOL_NAME = 'structured_output';

function buildDescription(schema: JsonSchema): string {
  const lines = [
    'Return the final answer by calling this tool exactly once.',
    'The arguments must satisfy the following JSON schema; invalid arguments are rejected and you get one retry.',
    JSON.stringify(schema),
  ];
  return lines.join('\n');
}

/**
 * Inject a `structured_output` tool into `tools` and return it.
 *
 * The tool validates its input against `schema` (supported subset only) and
 * throws `tool.failed` on mismatch. The first failure is retryable, the second
 * one is flagged with `retryExhausted = true` so the loop can stop.
 */
export function applyJsonSchema(schema: Record<string, unknown>, tools: ToolRegistry): Tool {
  assertUsableSchema(schema);
  const compiled = schema as JsonSchema;
  // Retry budget is tracked per session so parallel sessions never share it.
  const attemptsBySession = new Map<string, AttemptState>();

  const tool: Tool = {
    name: TOOL_NAME,
    description: buildDescription(compiled),
    schema: compiled,
    isReadOnly: true,
    concurrencySafe: true,
    async execute(input: unknown, ctx: ToolCtx): Promise<ToolOutput> {
      const key = sessionKey(ctx);
      const state = attemptsBySession.get(key) ?? { attempts: 0, lastErrors: [] };

      const errors = validate(input, compiled);
      if (errors.length === 0) {
        attemptsBySession.delete(key);
        return { text: JSON.stringify(input ?? null) };
      }

      state.attempts += 1;
      state.lastErrors = errors;
      attemptsBySession.set(key, state);

      const exhausted = state.attempts >= MAX_ATTEMPTS;
      const header = exhausted
        ? `${TOOL_NAME} validation failed (attempt ${state.attempts}/${MAX_ATTEMPTS}, no retries left)`
        : `${TOOL_NAME} validation failed (attempt ${state.attempts}/${MAX_ATTEMPTS}, retry with corrected arguments)`;
      const err = argoError(CODE_TOOL_FAILED, `${header}: ${errors.join('; ')}`);
      err.retryExhausted = exhausted;
      throw err;
    },
  };

  tools.add(tool);
  return tool;
}
