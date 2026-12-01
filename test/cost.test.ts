import { describe, expect, test } from 'bun:test';
import { CostTracker, costOf } from '../src/core/cost';
import { ArgoError, Codes } from '../src/core/errors';
import type { ModelInfo, Usage } from '../src/core/types';

function model(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: 'test-model',
    provider: 'test',
    context: 200_000,
    maxOutput: 8_192,
    inputCost: 3,
    outputCost: 15,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
    ...overrides,
  };
}

function usage(overrides: Partial<Usage> = {}): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, ...overrides };
}

describe('costOf', () => {
  test('prices input and output per million tokens', () => {
    expect(costOf(model(), usage({ input: 1_000_000, output: 1_000_000 }))).toBe(18);
  });

  test('prices a realistic small call', () => {
    // 1,000 input @ $3/M = $0.003 ; 500 output @ $15/M = $0.0075
    expect(costOf(model(), usage({ input: 1_000, output: 500 }))).toBe(0.0105);
  });

  test('bills cache reads at a discount of the input rate', () => {
    const full = costOf(model(), usage({ input: 1_000_000 }));
    const cached = costOf(model(), usage({ cacheRead: 1_000_000 }));
    expect(cached).toBeLessThan(full);
    expect(cached).toBeCloseTo(full * 0.1, 10);
  });

  test('bills cache writes at a premium over the input rate', () => {
    const full = costOf(model(), usage({ input: 1_000_000 }));
    const written = costOf(model(), usage({ cacheWrite: 1_000_000 }));
    expect(written).toBeGreaterThan(full);
    expect(written).toBeCloseTo(full * 1.25, 10);
  });

  test('sums all four token classes', () => {
    const expected =
      costOf(model(), usage({ input: 1_000_000 })) +
      costOf(model(), usage({ output: 1_000_000 })) +
      costOf(model(), usage({ cacheRead: 1_000_000 })) +
      costOf(model(), usage({ cacheWrite: 1_000_000 }));
    const combined = costOf(
      model(),
      usage({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 }),
    );
    expect(combined).toBeCloseTo(expected, 10);
  });

  test('does not double-bill reasoning tokens', () => {
    const withoutReasoning = costOf(model(), usage({ input: 100, output: 200 }));
    const withReasoning = costOf(model(), usage({ input: 100, output: 200, reasoning: 5_000 }));
    expect(withReasoning).toBe(withoutReasoning);
  });

  test('is zero for an empty usage', () => {
    expect(costOf(model(), usage())).toBe(0);
  });

  test('is zero for a free model', () => {
    expect(costOf(model({ inputCost: 0, outputCost: 0 }), usage({ input: 1e6, output: 1e6 }))).toBe(0);
  });

  test('tolerates negative and non-finite token counts', () => {
    const m = model();
    expect(costOf(m, usage({ input: -5 }))).toBe(0);
    expect(costOf(m, usage({ input: Number.NaN, output: 1_000_000 }))).toBe(15);
    expect(costOf(m, usage({ input: Number.POSITIVE_INFINITY }))).toBe(0);
  });

  test('avoids floating point dust', () => {
    const cost = costOf(model({ inputCost: 0.1, outputCost: 0.2 }), usage({ input: 1, output: 1 }));
    expect(cost).toBe(0.0000003);
    expect(String(cost)).toBe('3e-7');
  });
});

describe('CostTracker', () => {
  test('accumulates totals across calls', () => {
    const tracker = new CostTracker();
    tracker.add(usage({ input: 1_000_000 }), model());
    tracker.add(usage({ output: 1_000_000 }), model());
    expect(tracker.total()).toBe(18);
  });

  test('returns the cost of each call', () => {
    const tracker = new CostTracker();
    expect(tracker.add(usage({ input: 1_000_000 }), model())).toBe(3);
  });

  test('starts at zero with no limit', () => {
    const tracker = new CostTracker();
    expect(tracker.total()).toBe(0);
    expect(tracker.limit).toBeUndefined();
    expect(() => tracker.check()).not.toThrow();
  });

  test('accepts a limit and exposes it', () => {
    const tracker = new CostTracker(1.5);
    expect(tracker.limit).toBe(1.5);
  });

  test('does not throw while under the limit', () => {
    const tracker = new CostTracker(1);
    tracker.add(usage({ input: 1_000_000 }), model()); // $0.003
    expect(() => tracker.check()).not.toThrow();
    expect(tracker.total()).toBe(0.003);
  });

  test('throws BudgetExceeded once the limit is crossed', () => {
    const tracker = new CostTracker(1);
    let caught: unknown;
    try {
      tracker.add(usage({ input: 1_000_000, output: 1_000_000 }), model()); // $18
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArgoError);
    expect((caught as ArgoError).code).toBe(Codes.BudgetExceeded);
    expect((caught as ArgoError).message).toContain('budget exceeded');
  });

  test('records the spend even when it throws', () => {
    const tracker = new CostTracker(1);
    expect(() => tracker.add(usage({ input: 1_000_000, output: 1_000_000 }), model())).toThrow();
    expect(tracker.total()).toBe(18);
  });

  test('keeps throwing on subsequent checks after exceeding', () => {
    const tracker = new CostTracker(0.001);
    expect(() => tracker.add(usage({ input: 1_000_000 }), model())).toThrow();
    expect(() => tracker.check()).toThrow();
  });

  test('a zero limit rejects any spend', () => {
    const tracker = new CostTracker(0);
    expect(() => tracker.check()).not.toThrow();
    expect(() => tracker.add(usage({ input: 1 }), model())).toThrow();
  });

  test('rejects an invalid limit', () => {
    expect(() => new CostTracker(-1)).toThrow(ArgoError);
    expect(() => new CostTracker(Number.NaN)).toThrow(ArgoError);
    try {
      new CostTracker(-1);
    } catch (err) {
      expect((err as ArgoError).code).toBe(Codes.ConfigInvalid);
    }
  });

  test('tracks spend across different models independently', () => {
    const tracker = new CostTracker();
    tracker.add(usage({ input: 1_000_000 }), model({ inputCost: 1 }));
    tracker.add(usage({ input: 1_000_000 }), model({ inputCost: 10 }));
    expect(tracker.total()).toBe(11);
  });
});
