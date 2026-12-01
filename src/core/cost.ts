import type { ModelInfo, Usage } from './types';
import { ArgoError, Codes } from './errors';

/**
 * Cost accounting for Argonaut.
 *
 * `ModelInfo.inputCost` / `ModelInfo.outputCost` are expressed in USD per
 * 1,000,000 tokens (the convention used by every bundled provider catalog).
 * Cache reads are billed at a fraction of the input rate and cache writes at a
 * premium, mirroring how the major providers price prompt caching. Reasoning
 * tokens are reported for observability but are already included in the
 * provider's `output` count, so they are not billed twice.
 */

const TOKENS_PER_UNIT = 1_000_000;

/** Cache reads are ~10% of the input price. */
const CACHE_READ_MULTIPLIER = 0.1;

/** Cache writes are ~125% of the input price. */
const CACHE_WRITE_MULTIPLIER = 1.25;

/** Guard against float dust like 0.30000000000000004. */
const PRECISION = 1e10;

function round(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}

/** Coerce an arbitrary token count into a finite, non-negative number. */
function tokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** Coerce a per-million price into a finite, non-negative number. */
function price(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/**
 * Compute the USD cost of a single model call.
 *
 * `usage.input` is expected to exclude cached tokens (as reported by the
 * Anthropic and OpenAI APIs); cached tokens are priced separately.
 */
export function costOf(model: ModelInfo, usage: Usage): number {
  const inputTokens = tokens(usage?.input);
  const outputTokens = tokens(usage?.output);
  const cacheReadTokens = tokens(usage?.cacheRead);
  const cacheWriteTokens = tokens(usage?.cacheWrite);

  const inputPrice = price(model?.inputCost);
  const outputPrice = price(model?.outputCost);

  const inputCost = inputTokens * inputPrice;
  const outputCost = outputTokens * outputPrice;
  const cacheReadCost = cacheReadTokens * inputPrice * CACHE_READ_MULTIPLIER;
  const cacheWriteCost = cacheWriteTokens * inputPrice * CACHE_WRITE_MULTIPLIER;

  return round((inputCost + outputCost + cacheReadCost + cacheWriteCost) / TOKENS_PER_UNIT);
}

/**
 * Accumulates spend across a session and enforces an optional USD budget
 * (`--max-budget-usd`). `add` throws `Codes.BudgetExceeded` as soon as the
 * running total crosses the limit; `check` can be called independently.
 */
export class CostTracker {
  limit?: number;

  private spent = 0;

  constructor(limit?: number) {
    if (limit !== undefined) {
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
        throw new ArgoError(Codes.ConfigInvalid, `invalid budget limit: ${String(limit)}`);
      }
      this.limit = limit;
    }
  }

  /** Record one model call and return its cost. Throws when the budget is blown. */
  add(usage: Usage, model: ModelInfo): number {
    const cost = costOf(model, usage);
    this.spent = round(this.spent + cost);
    this.check();
    return cost;
  }

  /** Total USD spent so far. */
  total(): number {
    return this.spent;
  }

  /** Throw `Codes.BudgetExceeded` when the accumulated spend exceeds the limit. */
  check(): void {
    if (this.limit === undefined) return;
    if (this.spent > this.limit) {
      throw new ArgoError(
        Codes.BudgetExceeded,
        `budget exceeded: spent $${this.spent.toFixed(6)} of $${this.limit.toFixed(6)}`,
      );
    }
  }
}
