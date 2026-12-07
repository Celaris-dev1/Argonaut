import { describe, expect, test } from 'bun:test';
import { BUNDLED_MODELS, lookup, mergeCustom } from '../src/providers/models.ts';
import type { ModelInfo } from '../src/core/types.ts';

const PROVIDERS = ['anthropic', 'openai', 'google', 'openrouter', 'ollama'];

describe('BUNDLED_MODELS', () => {
  test('has at least 20 entries', () => {
    expect(BUNDLED_MODELS.length).toBeGreaterThanOrEqual(20);
  });

  test('covers every wave-1 provider', () => {
    const present = new Set(BUNDLED_MODELS.map((m) => m.provider));
    for (const p of PROVIDERS) expect(present.has(p)).toBe(true);
  });

  test('every entry is well formed', () => {
    for (const model of BUNDLED_MODELS) {
      expect(typeof model.id).toBe('string');
      expect(model.id.length).toBeGreaterThan(0);
      expect(typeof model.provider).toBe('string');
      expect(model.context).toBeGreaterThan(0);
      expect(model.maxOutput).toBeGreaterThan(0);
      expect(model.maxOutput).toBeLessThanOrEqual(model.context);
      expect(model.inputCost).toBeGreaterThanOrEqual(0);
      expect(model.outputCost).toBeGreaterThanOrEqual(0);
      expect(typeof model.capabilities.tools).toBe('boolean');
      expect(typeof model.capabilities.vision).toBe('boolean');
      expect(typeof model.capabilities.reasoning).toBe('boolean');
      expect(typeof model.capabilities.attachments).toBe('boolean');
    }
  });

  test('provider/id pairs are unique', () => {
    const seen = new Set<string>();
    for (const model of BUNDLED_MODELS) {
      const key = `${model.provider}/${model.id}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  test('local ollama models are free', () => {
    for (const model of BUNDLED_MODELS.filter((m) => m.provider === 'ollama')) {
      expect(model.inputCost).toBe(0);
      expect(model.outputCost).toBe(0);
    }
  });

  test('catalog is frozen', () => {
    expect(Object.isFrozen(BUNDLED_MODELS)).toBe(true);
    expect(Object.isFrozen(BUNDLED_MODELS[0])).toBe(true);
    expect(Object.isFrozen(BUNDLED_MODELS[0]!.capabilities)).toBe(true);
  });
});

describe('lookup', () => {
  test('finds a known model', () => {
    const model = lookup('anthropic', 'claude-sonnet-4-5');
    expect(model).toBeDefined();
    expect(model!.provider).toBe('anthropic');
    expect(model!.context).toBe(200_000);
    expect(model!.capabilities.tools).toBe(true);
  });

  test('is case-insensitive and trims', () => {
    expect(lookup(' OpenAI ', 'GPT-5')?.id).toBe('gpt-5');
  });

  test('returns undefined for unknown model', () => {
    expect(lookup('anthropic', 'not-a-model')).toBeUndefined();
  });

  test('returns undefined for unknown provider', () => {
    expect(lookup('nope', 'gpt-5')).toBeUndefined();
  });

  test('does not cross providers', () => {
    expect(lookup('google', 'gpt-5')).toBeUndefined();
  });
});

describe('mergeCustom', () => {
  const base: ModelInfo[] = [
    {
      id: 'alpha',
      provider: 'acme',
      context: 1000,
      maxOutput: 100,
      inputCost: 1,
      outputCost: 2,
      capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
    },
    {
      id: 'beta',
      provider: 'acme',
      context: 2000,
      maxOutput: 200,
      inputCost: 3,
      outputCost: 4,
      capabilities: { tools: true, vision: true, reasoning: false, attachments: true },
      variants: { fast: { temperature: 0 } },
    },
  ];

  test('returns a copy when no custom given', () => {
    const merged = mergeCustom(base);
    expect(merged).toEqual(base);
    expect(merged).not.toBe(base);
    expect(merged[0]).not.toBe(base[0]);
  });

  test('overrides scalar fields', () => {
    const merged = mergeCustom(base, { alpha: { context: 5000, inputCost: 9 } });
    const alpha = merged.find((m) => m.id === 'alpha')!;
    expect(alpha.context).toBe(5000);
    expect(alpha.inputCost).toBe(9);
    expect(alpha.outputCost).toBe(2);
  });

  test('merges capabilities partially', () => {
    const merged = mergeCustom(base, { alpha: { capabilities: { vision: true } as any } });
    const alpha = merged.find((m) => m.id === 'alpha')!;
    expect(alpha.capabilities.vision).toBe(true);
    expect(alpha.capabilities.tools).toBe(true);
  });

  test('merges variants without dropping existing ones', () => {
    const merged = mergeCustom(base, { beta: { variants: { slow: { temperature: 1 } } } });
    const beta = merged.find((m) => m.id === 'beta')!;
    expect(beta.variants).toEqual({ fast: { temperature: 0 }, slow: { temperature: 1 } });
  });

  test('appends unknown models with defaults', () => {
    const merged = mergeCustom(base, { gamma: { provider: 'acme', context: 4000 } });
    expect(merged).toHaveLength(3);
    const gamma = merged.find((m) => m.id === 'gamma')!;
    expect(gamma.provider).toBe('acme');
    expect(gamma.context).toBe(4000);
    expect(gamma.maxOutput).toBe(0);
    expect(gamma.capabilities.tools).toBe(false);
  });

  test('unknown model without provider defaults to custom', () => {
    const merged = mergeCustom(base, { delta: { context: 10 } });
    expect(merged.find((m) => m.id === 'delta')!.provider).toBe('custom');
  });

  test('disambiguates by provider when ids collide', () => {
    const colliding: ModelInfo[] = [
      { ...base[0]! },
      { ...base[0]!, provider: 'other', context: 777 },
    ];
    const merged = mergeCustom(colliding, { alpha: { provider: 'other', context: 999 } });
    expect(merged[0]!.context).toBe(1000);
    expect(merged[1]!.context).toBe(999);
  });

  test('does not mutate the base array or its entries', () => {
    const snapshot = JSON.parse(JSON.stringify(base));
    mergeCustom(base, { alpha: { context: 12345 }, beta: { variants: { x: { y: 1 } } } });
    expect(base).toEqual(snapshot);
  });

  test('ignores malformed custom entries', () => {
    const merged = mergeCustom(base, { alpha: null as any, beta: 'nope' as any });
    expect(merged).toEqual(base);
  });

  test('works against the bundled catalog', () => {
    const merged = mergeCustom(BUNDLED_MODELS, {
      'gpt-5': { context: 500_000 },
      'my-local': { provider: 'ollama', context: 8192 },
    });
    expect(merged.find((m) => m.id === 'gpt-5')!.context).toBe(500_000);
    expect(merged.find((m) => m.id === 'my-local')!.provider).toBe('ollama');
    // original catalog untouched
    expect(lookup('openai', 'gpt-5')!.context).toBe(400_000);
  });
});
