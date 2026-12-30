/** Tool calls that are nearly right are fixed instead of failed. */
import { describe, expect, test } from 'bun:test';
import { parseArguments, repairInput, resolveToolName } from '../src/tools/repair.ts';

test('tool names', () => {
  const tools = new Set(['read', 'shell', 'edit', 'find_tools', 'mcp__a__Do']);
  const name = (n: string) => resolveToolName(n, (t) => tools.has(t));
  expect(name('Read')).toBe('read');
  expect(name('functions.read')).toBe('read');
  expect(name('Bash')).toBe('shell');
  expect(name('findTools')).toBe('find_tools');
  expect(name('mcp__a__Do')).toBe('mcp__a__Do');
  expect(name('launch_rocket')).toBeUndefined();
});

test('arguments', () => {
  expect(parseArguments('')).toEqual({});
  expect(parseArguments('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  expect(parseArguments('{"a": "x\ny",}')).toEqual({ a: 'x\ny' });
  expect(parseArguments('"{\\"a\\": 1}"')).toEqual({ a: 1 });
  expect(parseArguments('{"a": ",]"}')).toEqual({ a: ',]' });
  // Half a call is never guessed at.
  expect(parseArguments('{"path": "a.txt", "content": "hal')).toBeUndefined();
  expect(parseArguments('[1]')).toBeUndefined();
});

describe('values', () => {
  const schema = {
    type: 'object',
    properties: {
      path: { type: 'string' }, limit: { type: 'number' }, all: { type: 'boolean' }, note: { type: 'string' },
      edits: { type: 'array', items: { type: 'object', properties: { n: { type: 'number' } } } },
    },
    required: ['path'],
  };
  test('are converted when there is one way to read them', () => {
    expect(repairInput({ file_path: 'a', limit: '5', all: 'true', note: null, edits: '[{"n":"1"}]' }, schema)).toEqual({
      path: 'a', limit: 5, all: true, edits: [{ n: 1 }],
    });
    expect(repairInput({ path: 'a', edits: { n: 2 } }, schema).edits).toEqual([{ n: 2 }]);
  });
  test('are left for validation otherwise', () => {
    expect(repairInput({ path: 'a', limit: 'many' }, schema).limit).toBe('many');
  });
});
