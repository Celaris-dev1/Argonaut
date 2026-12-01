import type { EffortLevel } from './types';

/**
 * Provider-specific request-body extras for a given reasoning effort level.
 *
 * The returned object is meant to be shallow-merged into the provider request
 * body by the adapter (e.g. `{ ...body, ...mapEffort(provider, effort) }`).
 * Unknown providers yield an empty object so callers can always spread the
 * result unconditionally.
 *
 * Mapping rationale:
 *  - anthropic: extended thinking is enabled via a token budget. Budgets grow
 *    with effort; `max_tokens` must be larger than the budget (adapter's job).
 *  - openai: `reasoning_effort` accepts low|medium|high. `max` collapses to
 *    `high` because the API exposes no higher tier.
 *  - google: Gemini `thinking_level` is a coarse low|high switch; `medium`
 *    maps down to `low` and `max` maps up to `high`.
 */

const ANTHROPIC_THINKING_BUDGET: Record<EffortLevel, number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
  max: 16384,
};

const OPENAI_REASONING_EFFORT: Record<EffortLevel, 'low' | 'medium' | 'high'> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'high',
};

const GOOGLE_THINKING_LEVEL: Record<EffortLevel, 'low' | 'high'> = {
  low: 'low',
  medium: 'low',
  high: 'high',
  max: 'high',
};

const ANTHROPIC_ALIASES = new Set(['anthropic', 'claude']);
const OPENAI_ALIASES = new Set(['openai', 'openai-compat', 'azure', 'azure-openai']);
const GOOGLE_ALIASES = new Set(['google', 'gemini', 'vertex', 'vertexai']);

/** Normalize `provider/model#variant` style specs down to a bare provider id. */
function normalizeProvider(provider: string): string {
  const trimmed = provider.trim().toLowerCase();
  const cut = trimmed.search(/[/:#]/);
  return cut === -1 ? trimmed : trimmed.slice(0, cut);
}

/** Resolve a level, tolerating unexpected runtime values by falling back to medium. */
function resolveLevel(level: EffortLevel): EffortLevel {
  return level === 'low' || level === 'medium' || level === 'high' || level === 'max'
    ? level
    : 'medium';
}

export function mapEffort(provider: string, level: EffortLevel): Record<string, unknown> {
  const id = normalizeProvider(provider);
  const lvl = resolveLevel(level);

  if (ANTHROPIC_ALIASES.has(id)) {
    return {
      thinking: {
        type: 'enabled',
        budget_tokens: ANTHROPIC_THINKING_BUDGET[lvl],
      },
    };
  }

  if (OPENAI_ALIASES.has(id)) {
    return { reasoning_effort: OPENAI_REASONING_EFFORT[lvl] };
  }

  if (GOOGLE_ALIASES.has(id)) {
    return {
      generationConfig: {
        thinkingConfig: {
          thinkingLevel: GOOGLE_THINKING_LEVEL[lvl],
        },
      },
    };
  }

  return {};
}
