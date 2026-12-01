import { beforeEach, describe, expect, mock, test } from 'bun:test';

// `src/core/errors.ts` is owned by another module and may not exist yet; stub it
// so this suite runs in isolation while keeping the real error shape.
mock.module('../src/core/errors', () => {
  class ArgoError extends Error {
    constructor(
      public code: string,
      message: string,
      public cause?: unknown,
    ) {
      super(message);
      this.name = 'ArgoError';
    }
  }
  return { ArgoError, Codes: {} };
});

const { newId } = await import('../src/lib/id');

const ID_SHAPE = /^[a-z][a-z0-9]{0,31}_[0-9a-f]{32}$/;

function stampOf(id: string): number {
  const payload = id.slice(id.indexOf('_') + 1);
  return parseInt(payload.slice(0, 12), 16);
}

describe('newId', () => {
  beforeEach(() => {
    // Keep the clock deterministic-ish across cases without freezing it.
    mock.restore();
  });

  test('produces prefix + 32 hex payload', () => {
    for (const prefix of ['ses', 'msg', 'prt', 'tool', 'snap', 'job']) {
      const id = newId(prefix);
      expect(id.startsWith(`${prefix}_`)).toBe(true);
      expect(id).toMatch(ID_SHAPE);
      expect(id.slice(prefix.length + 1)).toHaveLength(32);
    }
  });

  test('embeds the current epoch ms in the leading 48 bits', () => {
    const before = Date.now();
    const id = newId('msg');
    const after = Date.now();
    const stamp = stampOf(id);
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);
  });

  test('sets the uuid version nibble to 7 and the RFC 4122 variant', () => {
    for (let i = 0; i < 200; i++) {
      const payload = newId('prt').split('_')[1];
      expect(payload[12]).toBe('7');
      expect(['8', '9', 'a', 'b']).toContain(payload[16]);
    }
  });

  test('is lexicographically sortable in creation order', () => {
    const ids = Array.from({ length: 500 }, () => newId('tool'));
    const sorted = [...ids].sort();
    expect(sorted).toEqual(ids);
  });

  test('stays strictly increasing within a single millisecond', () => {
    const realNow = Date.now;
    const frozen = 1_700_000_000_000;
    Date.now = () => frozen;
    try {
      const ids = Array.from({ length: 1000 }, () => newId('snap'));
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(ids);
      for (const id of ids) expect(stampOf(id)).toBe(frozen);
    } finally {
      Date.now = realNow;
    }
  });

  test('does not invert ordering when the clock jumps backwards', () => {
    const realNow = Date.now;
    let now = 1_700_000_000_500;
    Date.now = () => now;
    try {
      const first = newId('msg');
      now -= 5_000;
      const second = newId('msg');
      expect(second > first).toBe(true);
      expect(stampOf(second)).toBeGreaterThanOrEqual(stampOf(first));
    } finally {
      Date.now = realNow;
    }
  });

  test('survives counter exhaustion inside one millisecond', () => {
    const realNow = Date.now;
    const frozen = 1_700_000_123_000;
    Date.now = () => frozen;
    try {
      const ids = Array.from({ length: 5000 }, () => newId('job'));
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(ids);
    } finally {
      Date.now = realNow;
    }
  });

  test('is crypto-random: no collisions across many ids', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20_000; i++) ids.add(newId('msg'));
    expect(ids.size).toBe(20_000);
  });

  test('random tail differs for ids sharing a timestamp', () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const a = newId('msg').split('_')[1].slice(17);
      const b = newId('msg').split('_')[1].slice(17);
      expect(a).not.toBe(b);
    } finally {
      Date.now = realNow;
    }
  });

  test('accepts a trailing underscore in the prefix', () => {
    expect(newId('ses_')).toMatch(/^ses_[0-9a-f]{32}$/);
  });

  test('accepts digits after the first character', () => {
    expect(newId('a1b2')).toMatch(/^a1b2_[0-9a-f]{32}$/);
  });

  test('rejects malformed prefixes with an ArgoError', () => {
    const bad = ['', '_', 'Ses', '1ses', 'se s', 'se-s', 'a'.repeat(33), 'ses!'];
    for (const prefix of bad) {
      let caught: any;
      try {
        newId(prefix);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.code).toBe('id.invalid_prefix');
    }
  });

  test('rejects non-string prefixes', () => {
    for (const value of [undefined, null, 42, {}, []]) {
      let caught: any;
      try {
        newId(value as any);
      } catch (err) {
        caught = err;
      }
      expect(caught?.code).toBe('id.invalid_prefix');
    }
  });

  test('accepts a 32-character prefix at the boundary', () => {
    const prefix = 'a' + 'b'.repeat(31);
    expect(newId(prefix)).toMatch(/^[a-z][a-z0-9]{31}_[0-9a-f]{32}$/);
  });
});
