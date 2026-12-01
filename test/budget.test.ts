import { describe, expect, test } from 'bun:test';
import { TurnBudget } from '../src/core/budget';
import { ArgoError, Codes } from '../src/core/errors';
import type { ModelInfo, Usage } from '../src/core/types';

const model: ModelInfo = {
  id: 'test/model',
  provider: 'test',
  context: 200_000,
  maxOutput: 8_000,
  inputCost: 3, // USD per 1M tokens
  outputCost: 15, // USD per 1M tokens
  capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
};

function usage(input: number, output: number): Usage {
  return { input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

function codeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ArgoError);
    return (err as ArgoError).code;
  }
  return undefined;
}

describe('TurnBudget — construction', () => {
  test('accepts no limits and never throws', () => {
    const b = new TurnBudget();
    expect(b.turns).toBe(0);
    expect(b.spentUsd).toBe(0);
    expect(b.turnLimit).toBeUndefined();
    expect(b.budgetLimit).toBeUndefined();
    for (let i = 0; i < 100; i++) {
      b.beforeTurn();
      b.afterTurn(1_000);
    }
    expect(b.turns).toBe(100);
    expect(b.spentUsd).toBe(100_000);
  });

  test('exposes the configured limits', () => {
    const b = new TurnBudget({ maxTurns: 5, maxBudgetUsd: 2.5 });
    expect(b.turnLimit).toBe(5);
    expect(b.budgetLimit).toBe(2.5);
    expect(b.cost.limit).toBe(2.5);
  });

  test('floors fractional maxTurns', () => {
    const b = new TurnBudget({ maxTurns: 2.9 });
    expect(b.turnLimit).toBe(2);
  });

  test('rejects invalid maxTurns', () => {
    expect(codeOf(() => new TurnBudget({ maxTurns: -1 }))).toBe(Codes.ConfigInvalid);
    expect(codeOf(() => new TurnBudget({ maxTurns: Number.NaN }))).toBe(Codes.ConfigInvalid);
    expect(
      codeOf(() => new TurnBudget({ maxTurns: '3' as unknown as number })),
    ).toBe(Codes.ConfigInvalid);
  });

  test('rejects invalid budget limits', () => {
    expect(codeOf(() => new TurnBudget({ maxBudgetUsd: -0.01 }))).toBe(Codes.ConfigInvalid);
    expect(
      codeOf(() => new TurnBudget({ maxBudgetUsd: Infinity })),
    ).toBe(Codes.ConfigInvalid);
  });
});

describe('TurnBudget — turn counting', () => {
  test('counts turns and allows exactly maxTurns', () => {
    const b = new TurnBudget({ maxTurns: 3 });
    b.beforeTurn();
    b.afterTurn(0);
    b.beforeTurn();
    b.afterTurn(0);
    b.beforeTurn();
    b.afterTurn(0);
    expect(b.turns).toBe(3);
  });

  test('throws TurnLimit on the turn after the ceiling', () => {
    const b = new TurnBudget({ maxTurns: 2 });
    b.beforeTurn();
    b.afterTurn(0);
    b.beforeTurn();
    b.afterTurn(0);
    expect(codeOf(() => b.beforeTurn())).toBe(Codes.TurnLimit);
    expect(b.turns).toBe(3);
  });

  test('maxTurns: 0 forbids any turn', () => {
    const b = new TurnBudget({ maxTurns: 0 });
    expect(codeOf(() => b.beforeTurn())).toBe(Codes.TurnLimit);
  });

  test('TurnLimit error message reports the counts', () => {
    const b = new TurnBudget({ maxTurns: 1 });
    b.beforeTurn();
    try {
      b.beforeTurn();
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArgoError);
      expect((err as ArgoError).message).toContain('1');
    }
  });
});

describe('TurnBudget — budget accounting', () => {
  test('accumulates spend across turns', () => {
    const b = new TurnBudget();
    b.beforeTurn();
    b.afterTurn(0.25);
    b.beforeTurn();
    b.afterTurn(0.5);
    expect(b.spentUsd).toBe(0.75);
  });

  test('rounds away float dust', () => {
    const b = new TurnBudget();
    b.beforeTurn();
    b.afterTurn(0.1);
    b.beforeTurn();
    b.afterTurn(0.2);
    expect(b.spentUsd).toBe(0.3);
  });

  test('throws BudgetExceeded once spend passes the ceiling', () => {
    const b = new TurnBudget({ maxBudgetUsd: 1 });
    b.beforeTurn();
    b.afterTurn(0.6);
    b.beforeTurn();
    expect(codeOf(() => b.afterTurn(0.6))).toBe(Codes.BudgetExceeded);
    expect(b.spentUsd).toBe(1.2);
  });

  test('spending exactly the ceiling is allowed', () => {
    const b = new TurnBudget({ maxBudgetUsd: 1 });
    b.beforeTurn();
    b.afterTurn(1);
    expect(b.spentUsd).toBe(1);
  });

  test('beforeTurn re-checks the budget when usage was fed to the tracker directly', () => {
    const b = new TurnBudget({ maxBudgetUsd: 0.001 });
    b.beforeTurn();
    // 1M input tokens at $3/1M = $3, well past the limit. The tracker throws on add.
    expect(codeOf(() => b.cost.add(usage(1_000_000, 0), model))).toBe(Codes.BudgetExceeded);
    // The spend is still recorded, so the next turn boundary also trips.
    expect(codeOf(() => b.beforeTurn())).toBe(Codes.BudgetExceeded);
  });

  test('afterTurn rejects negative or non-finite costs', () => {
    const b = new TurnBudget();
    b.beforeTurn();
    expect(codeOf(() => b.afterTurn(-1))).toBe(Codes.ConfigInvalid);
    expect(codeOf(() => b.afterTurn(Number.NaN))).toBe(Codes.ConfigInvalid);
    expect(b.spentUsd).toBe(0);
  });

  test('BudgetExceeded message includes both amounts', () => {
    const b = new TurnBudget({ maxBudgetUsd: 0.5 });
    b.beforeTurn();
    try {
      b.afterTurn(1);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArgoError);
      const e = err as ArgoError;
      expect(e.code).toBe(Codes.BudgetExceeded);
      expect(e.message).toContain('1.000000');
      expect(e.message).toContain('0.500000');
    }
  });
});

describe('TurnBudget — CostTracker integration', () => {
  test('cost tracker prices calls and the loop can forward them to afterTurn', () => {
    const b = new TurnBudget({ maxBudgetUsd: 10 });
    b.beforeTurn();
    // 1000 input @ $3/1M + 1000 output @ $15/1M = 0.003 + 0.015 = 0.018
    const c = b.cost.add(usage(1_000, 1_000), model);
    expect(c).toBeCloseTo(0.018, 10);
    b.afterTurn(c);
    expect(b.spentUsd).toBeCloseTo(0.018, 10);
    expect(b.cost.total()).toBeCloseTo(0.018, 10);
  });

  test('cost tracker throws BudgetExceeded before afterTurn is reached', () => {
    const b = new TurnBudget({ maxBudgetUsd: 0.001 });
    b.beforeTurn();
    expect(() => b.cost.add(usage(1_000_000, 0), model)).toThrow(ArgoError);
    try {
      b.cost.add(usage(1_000_000, 0), model);
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.BudgetExceeded);
    }
  });

  test('both limits can be active; turn limit wins when hit first', () => {
    const b = new TurnBudget({ maxTurns: 1, maxBudgetUsd: 100 });
    b.beforeTurn();
    b.afterTurn(0.5);
    expect(codeOf(() => b.beforeTurn())).toBe(Codes.TurnLimit);
  });

  test('both limits can be active; budget limit wins when hit first', () => {
    const b = new TurnBudget({ maxTurns: 10, maxBudgetUsd: 0.1 });
    b.beforeTurn();
    expect(codeOf(() => b.afterTurn(0.2))).toBe(Codes.BudgetExceeded);
  });
});
