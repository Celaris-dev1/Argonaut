import { describe, expect, test } from 'bun:test';
import { add, sub } from '../src/math.ts';

describe('math', () => {
  test('add adds', () => {
    expect(add(2, 3)).toBe(5);
  });
  test('sub subtracts', () => {
    expect(sub(5, 3)).toBe(2);
  });
});
