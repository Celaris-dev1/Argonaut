import { describe, expect, test, beforeEach } from 'bun:test';
import { applyJsonSchema } from '../src/cli/structured.ts';
import { ToolRegistry } from '../src/tools/interface.ts';

function ctx(sessionId = 'ses_test'): any {
  return { sessionId, cwd: '/tmp', signal: new AbortController().signal };
}

const personSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    age: { type: 'integer', minimum: 0 },
    role: { type: 'string', enum: ['dev', 'ops'] },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
  },
  required: ['name', 'role'],
  additionalProperties: false,
};

let registry: ToolRegistry;

beforeEach(() => {
  registry = new ToolRegistry();
});

/* -------------------------------------------------------------------------- */

describe('applyJsonSchema', () => {
  test('injects a structured_output tool carrying the schema', () => {
    const tool = applyJsonSchema(personSchema, registry);
    expect(tool.name).toBe('structured_output');
    expect(tool.schema).toBe(personSchema);
    expect(tool.isReadOnly).toBe(true);
    expect(registry.get('structured_output')).toBe(tool);
    expect(tool.description).toContain('JSON schema');
    expect(registry.schemas()[0]?.parameters).toEqual(personSchema);
  });

  test('accepts a valid payload and echoes it as JSON', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const out = await tool.execute({ name: 'ada', role: 'dev', age: 36, tags: ['x'] }, ctx());
    expect(JSON.parse(out.text)).toEqual({ name: 'ada', role: 'dev', age: 36, tags: ['x'] });
  });

  test('rejects a missing required property with tool.failed', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const err: any = await tool.execute({ name: 'ada' }, ctx()).catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('role');
    expect(err.retryExhausted).toBe(false);
  });

  test('rejects wrong primitive types', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const err: any = await tool.execute({ name: 7, role: 'dev' }, ctx()).catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('expected string');
  });

  test('rejects enum violations', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const err: any = await tool.execute({ name: 'a', role: 'ceo' }, ctx()).catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('one of');
  });

  test('rejects unexpected properties when additionalProperties is false', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const err: any = await tool.execute({ name: 'a', role: 'dev', extra: 1 }, ctx()).catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('unexpected property');
  });

  test('validates array items and bounds', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const tooMany: any = await tool
      .execute({ name: 'a', role: 'dev', tags: ['1', '2', '3', '4'] }, ctx())
      .catch((e: unknown) => e);
    expect(tooMany.message).toContain('longer than 3');

    const badItem: any = await tool
      .execute({ name: 'a', role: 'dev', tags: ['ok', 2] }, ctx())
      .catch((e: unknown) => e);
    expect(badItem.message).toContain('tags[1]');
  });

  test('enforces numeric bounds and integer-ness', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const negative: any = await tool
      .execute({ name: 'a', role: 'dev', age: -1 }, ctx())
      .catch((e: unknown) => e);
    expect(negative.message).toContain('below minimum');

    const fractional: any = await tool
      .execute({ name: 'a', role: 'dev', age: 1.5 }, ctx())
      .catch((e: unknown) => e);
    expect(fractional.message).toContain('expected integer');
  });

  test('allows one retry, then flags exhaustion', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const c = ctx('ses_retry');

    const first: any = await tool.execute({}, c).catch((e: unknown) => e);
    expect(first.retryExhausted).toBe(false);
    expect(first.message).toContain('retry');

    const second: any = await tool.execute({}, c).catch((e: unknown) => e);
    expect(second.retryExhausted).toBe(true);
    expect(second.message).toContain('no retries left');
  });

  test('a successful call resets the retry counter', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    const c = ctx('ses_reset');

    await tool.execute({}, c).catch(() => undefined);
    await tool.execute({ name: 'a', role: 'dev' }, c);

    const after: any = await tool.execute({}, c).catch((e: unknown) => e);
    expect(after.retryExhausted).toBe(false);
  });

  test('retry counters are per session', async () => {
    const tool = applyJsonSchema(personSchema, registry);
    await tool.execute({}, ctx('ses_a')).catch(() => undefined);
    await tool.execute({}, ctx('ses_a')).catch(() => undefined);

    const other: any = await tool.execute({}, ctx('ses_b')).catch((e: unknown) => e);
    expect(other.retryExhausted).toBe(false);
  });

  test('retry counters are per tool instance', async () => {
    const a = applyJsonSchema(personSchema, registry);
    const b = applyJsonSchema(personSchema, new ToolRegistry());
    const c = ctx('ses_shared');

    await a.execute({}, c).catch(() => undefined);
    await a.execute({}, c).catch(() => undefined);

    const other: any = await b.execute({}, c).catch((e: unknown) => e);
    expect(other.retryExhausted).toBe(false);
  });

  test('registers exactly one tool and exposes the schema to providers', () => {
    applyJsonSchema(personSchema, registry);
    expect(registry.list()).toHaveLength(1);
    const schema = registry.schemas()[0]!;
    expect(schema.name).toBe('structured_output');
    expect(schema.parameters.required).toEqual(['name', 'role']);
  });

  test('does not treat inherited properties as present', async () => {
    // `toString` lives on Object.prototype; it must not satisfy `required`.
    const tool = applyJsonSchema(
      { type: 'object', properties: {}, required: ['toString'] },
      registry,
    );
    const err: any = await tool.execute({}, ctx()).catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('toString');
  });

  test('additionalProperties:false rejects inherited-looking keys', async () => {
    const tool = applyJsonSchema(
      { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
      registry,
    );
    const err: any = await tool
      .execute({ a: 'x', constructor: 'y' }, ctx())
      .catch((e: unknown) => e);
    expect(err.code).toBe('tool.failed');
    expect(err.message).toContain('unexpected property');
  });

  test('supports type unions and const', async () => {
    const schema = {
      type: 'object',
      properties: {
        id: { type: ['string', 'number'] },
        kind: { const: 'report' },
      },
      required: ['id', 'kind'],
    };
    const tool = applyJsonSchema(schema, registry);

    await expect(tool.execute({ id: 3, kind: 'report' }, ctx())).resolves.toBeDefined();

    const err: any = await tool.execute({ id: true, kind: 'report' }, ctx()).catch((e: unknown) => e);
    expect(err.message).toContain('expected string | number');
  });

  test('supports pattern and length constraints on strings', async () => {
    const schema = {
      type: 'object',
      properties: { slug: { type: 'string', pattern: '^[a-z-]+$', maxLength: 8 } },
      required: ['slug'],
    };
    const tool = applyJsonSchema(schema, registry);

    const badPattern: any = await tool.execute({ slug: 'Nope' }, ctx()).catch((e: unknown) => e);
    expect(badPattern.message).toContain('does not match pattern');

    const tooLong: any = await tool.execute({ slug: 'abcdefghi' }, ctx()).catch((e: unknown) => e);
    expect(tooLong.message).toContain('longer than 8');
  });

  test('rejects a non-object schema at construction time', () => {
    expect(() => applyJsonSchema([] as any, registry)).toThrow(/must be an object/);
  });

  test('rejects a root schema that is not an object type', () => {
    expect(() => applyJsonSchema({ type: 'string' }, registry)).toThrow(/root must be/);
  });

  test('rejects unsupported type keywords', () => {
    expect(() =>
      applyJsonSchema({ type: 'object', properties: { x: { type: 'date' } } }, registry),
    ).toThrow(/unsupported type/);
  });

  test('rejects malformed required / enum / items', () => {
    expect(() => applyJsonSchema({ type: 'object', required: 'name' }, registry)).toThrow(
      /required/,
    );
    expect(() => applyJsonSchema({ type: 'object', enum: 'x' }, registry)).toThrow(/enum/);
    expect(() => applyJsonSchema({ type: 'object', items: [] }, registry)).toThrow(/items/);
  });

  test('a second injection on the same registry is rejected by the registry', () => {
    applyJsonSchema(personSchema, registry);
    expect(() => applyJsonSchema(personSchema, registry)).toThrow(/already registered/);
  });

  test('construction errors use the config.invalid code', () => {
    const err: any = (() => {
      try {
        applyJsonSchema({ type: 'string' }, registry);
      } catch (e) {
        return e;
      }
    })();
    expect(err.code).toBe('config.invalid');
  });
});
