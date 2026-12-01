import { describe, expect, test } from 'bun:test';
import { mapEffort } from '../src/core/effort';
import type { EffortLevel } from '../src/core/types';

const LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'max'];

describe('mapEffort', () => {
  describe('anthropic', () => {
    test('enables extended thinking with a growing token budget', () => {
      const budgets = LEVELS.map(
        (lvl) => (mapEffort('anthropic', lvl).thinking as { budget_tokens: number }).budget_tokens,
      );
      expect(budgets).toEqual([1024, 4096, 8192, 16384]);
      // strictly increasing
      for (let i = 1; i < budgets.length; i++) {
        expect(budgets[i]).toBeGreaterThan(budgets[i - 1]!);
      }
    });

    test('emits the expected shape', () => {
      expect(mapEffort('anthropic', 'high')).toEqual({
        thinking: { type: 'enabled', budget_tokens: 8192 },
      });
    });

    test('accepts the claude alias', () => {
      expect(mapEffort('claude', 'low')).toEqual({
        thinking: { type: 'enabled', budget_tokens: 1024 },
      });
    });
  });

  describe('openai', () => {
    test('maps levels to reasoning_effort, collapsing max to high', () => {
      expect(mapEffort('openai', 'low')).toEqual({ reasoning_effort: 'low' });
      expect(mapEffort('openai', 'medium')).toEqual({ reasoning_effort: 'medium' });
      expect(mapEffort('openai', 'high')).toEqual({ reasoning_effort: 'high' });
      expect(mapEffort('openai', 'max')).toEqual({ reasoning_effort: 'high' });
    });

    test('treats openai-compatible and azure as openai', () => {
      expect(mapEffort('openai-compat', 'high')).toEqual({ reasoning_effort: 'high' });
      expect(mapEffort('azure', 'medium')).toEqual({ reasoning_effort: 'medium' });
    });
  });

  describe('google', () => {
    test('maps levels to a coarse thinking_level', () => {
      expect(mapEffort('google', 'low')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
      });
      expect(mapEffort('google', 'medium')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
      });
      expect(mapEffort('google', 'high')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
      });
      expect(mapEffort('google', 'max')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
      });
    });

    test('accepts gemini and vertex aliases', () => {
      expect(mapEffort('gemini', 'high')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
      });
      expect(mapEffort('vertex', 'low')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
      });
    });
  });

  describe('normalization', () => {
    test('strips model and variant suffixes from the provider spec', () => {
      expect(mapEffort('anthropic/claude-sonnet-4#fast', 'medium')).toEqual({
        thinking: { type: 'enabled', budget_tokens: 4096 },
      });
      expect(mapEffort('  OpenAI  ', 'low')).toEqual({ reasoning_effort: 'low' });
      expect(mapEffort('google:gemini-3', 'high')).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
      });
    });
  });

  describe('unknown providers', () => {
    test('returns an empty object so callers can always spread it', () => {
      expect(mapEffort('ollama', 'high')).toEqual({});
      expect(mapEffort('lmstudio', 'max')).toEqual({});
      expect(mapEffort('', 'low')).toEqual({});
    });
  });

  describe('robustness', () => {
    test('falls back to medium for unexpected runtime levels', () => {
      expect(mapEffort('anthropic', 'bogus' as EffortLevel)).toEqual({
        thinking: { type: 'enabled', budget_tokens: 4096 },
      });
      expect(mapEffort('openai', 'bogus' as EffortLevel)).toEqual({ reasoning_effort: 'medium' });
    });

    test('returns a fresh object each call (safe to mutate)', () => {
      const a = mapEffort('anthropic', 'high') as { thinking: { budget_tokens: number } };
      const b = mapEffort('anthropic', 'high') as { thinking: { budget_tokens: number } };
      expect(a).not.toBe(b);
      a.thinking.budget_tokens = 1;
      expect(b.thinking.budget_tokens).toBe(8192);
    });
  });
});
