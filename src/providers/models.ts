/**
 * models-registry — static catalog of well-known models plus lookup/merge helpers.
 *
 * Costs are expressed in USD per 1,000,000 tokens (input/output) so that
 * `costOf(model, usage)` in core/cost.ts can do `usage.input / 1e6 * inputCost`.
 * Local providers (ollama) are free, hence zero costs.
 *
 * The catalog is frozen: consumers must treat entries as read-only and use
 * `mergeCustom` to derive modified copies.
 */
import type { ModelInfo } from '../core/types.ts';

/** Internal shorthand for building a catalog entry. */
function m(
  provider: string,
  id: string,
  context: number,
  maxOutput: number,
  inputCost: number,
  outputCost: number,
  caps: Partial<ModelInfo['capabilities']> = {},
  variants?: Record<string, Record<string, unknown>>,
): ModelInfo {
  const model: ModelInfo = {
    id,
    provider,
    context,
    maxOutput,
    inputCost,
    outputCost,
    capabilities: {
      tools: caps.tools ?? true,
      vision: caps.vision ?? false,
      reasoning: caps.reasoning ?? false,
      attachments: caps.attachments ?? caps.vision ?? false,
    },
  };
  if (variants) model.variants = variants;
  return model;
}

const ANTHROPIC: ModelInfo[] = [
  m('anthropic', 'claude-sonnet-4-5', 200_000, 64_000, 3, 15, { vision: true, reasoning: true }, {
    thinking: { thinking: { type: 'enabled', budget_tokens: 8_000 } },
    fast: { thinking: { type: 'disabled' } },
  }),
  m('anthropic', 'claude-opus-4-1', 200_000, 32_000, 15, 75, { vision: true, reasoning: true }, {
    thinking: { thinking: { type: 'enabled', budget_tokens: 16_000 } },
  }),
  m('anthropic', 'claude-haiku-4-5', 200_000, 32_000, 1, 5, { vision: true, reasoning: true }),
  m('anthropic', 'claude-3-5-haiku', 200_000, 8_192, 0.8, 4, { vision: true }),
];

const OPENAI: ModelInfo[] = [
  m('openai', 'gpt-5', 400_000, 128_000, 1.25, 10, { vision: true, reasoning: true }, {
    minimal: { reasoning: { effort: 'minimal' } },
    high: { reasoning: { effort: 'high' } },
  }),
  m('openai', 'gpt-5-mini', 400_000, 128_000, 0.25, 2, { vision: true, reasoning: true }),
  m('openai', 'gpt-4.1', 1_047_576, 32_768, 2, 8, { vision: true }),
  m('openai', 'gpt-4.1-mini', 1_047_576, 32_768, 0.4, 1.6, { vision: true }),
  m('openai', 'o3', 200_000, 100_000, 2, 8, { vision: true, reasoning: true }, {
    low: { reasoning: { effort: 'low' } },
    high: { reasoning: { effort: 'high' } },
  }),
  m('openai', 'o4-mini', 200_000, 100_000, 1.1, 4.4, { vision: true, reasoning: true }),
];

/**
 * Argo's hosted models, served through the signed-in Argo account. The server is
 * authoritative for limits; these placeholders only size the UI and context budget.
 */
const ARGO: ModelInfo[] = [
  m('argo', 'nemotron-3-ultra-550b-a55b-uncensored:free', 131_072, 16_384, 0, 0),
  m('argo', 'nemotron-3.5-lightning-30b-a3b:free', 131_072, 16_384, 0, 0),
  m('argo', 'laguna-xs-2.1:free', 131_072, 16_384, 0, 0),
  m('argo', 'mistral-large-4-1t-a52b:free', 131_072, 16_384, 0, 0),
  m('argo', 'glm-5.3-flash:free', 131_072, 16_384, 0, 0),
  m('argo', 'particle-1-uncensored:free', 131_072, 16_384, 0, 0),
  m('argo', 'nim/nemotron-3-ultra', 131_072, 16_384, 0, 0),
  m('argo', 'nim/nemotron-3.5-lightning', 131_072, 16_384, 0, 0),
  m('argo', 'nim/inkling-2-small', 131_072, 16_384, 0, 0),
  m('argo', 'nim/minimax-m3.1-flash', 131_072, 16_384, 0, 0),
  m('argo', 'nim/step-5-preview', 131_072, 16_384, 0, 0),
  m('argo', 'river/deepseek-v4.1-flash', 131_072, 16_384, 0, 0),
  m('argo', 'river/glm-5.3-flash', 131_072, 16_384, 0, 0),
  m('argo', 'river/kimi-k3.1-pro', 131_072, 16_384, 0, 0),
  m('argo', 'river/kimi-k3', 131_072, 16_384, 0, 0),
  m('argo', 'river/glm-5.3', 131_072, 16_384, 0, 0),
  m('argo', 'river/qwen3.8-27b', 131_072, 16_384, 0, 0),
  m('argo', 'qwen4-35b-a3b-abliterated', 131_072, 16_384, 0, 0),
  m('argo', 'mistral-5-nano-abliterated', 131_072, 16_384, 0, 0),
  // GPT-6.1 Sol free for all plans; GPT-6.3 Astra free incl. anon (5M/day no login, 10M/day Scout).
  // v0.2 auto router: picks per task (explore/simple/hard/security), refusal fallback.
  m('argo', 'auto', 131_072, 16_384, 0, 0, { reasoning: true }),
  m('argo', 'gpt-6.1-sol', 131_072, 16_384, 0, 0, { reasoning: true }),
  m('argo', 'gpt-6-astra', 131_072, 16_384, 0, 0, { reasoning: true }),
  // Paid plans only (Navigator/Desktop); the gateway substitutes free accounts.
  m('argo', 'glm-5.4', 131_072, 16_384, 0, 0, { reasoning: true }),
  // Symbiosis v2 / Palamedes / Cerberus, free incl. anon, 10M/day anon, 20M/day Scout (may be slow).
  m('argo', 'aethos-symbiosis-v2', 131_072, 16_384, 0, 0, { reasoning: true }),
  m('argo', 'aethos-palamedes', 131_072, 16_384, 0, 0, { reasoning: true }),
  m('argo', 'aethos-cerberus', 131_072, 16_384, 0, 0, { reasoning: true }),
  m('argo', 'deepseek-v4.1-flash-fast', 131_072, 16_384, 0, 0),
  m('argo', 'deepseek-v4.1-flash-abliterated-fast', 131_072, 16_384, 0, 0),
];

/* ------------------------------------------------------------------ */
/* Argo plan tiers + picker ordering                                   */
/* ------------------------------------------------------------------ */

/** Argo models only Navigator/Desktop plans can use; the gateway substitutes free accounts. */
const ARGO_PAID_IDS = new Set([
  'glm-5.4',
  'river/kimi-k3.1-pro',
  'river/kimi-k3',
  'river/glm-5.3',
  'river/qwen3.8-27b',
]);

/** True when an Argo model id (or `argo/<id>` spec) needs a paid plan. */
export function isArgoPaid(idOrSpec: string): boolean {
  const id = idOrSpec.startsWith('argo/') ? idOrSpec.slice(5) : idOrSpec;
  return ARGO_PAID_IDS.has(id);
}

/** Plan tag shown next to an Argo model in the picker. */
export function argoTierTag(idOrSpec: string): 'free' | 'Navigator \u00b7 Desktop' {
  return isArgoPaid(idOrSpec) ? 'Navigator \u00b7 Desktop' : 'free';
}

/** True for Navigator/Desktop (paid) plan names; false for Scout/free/unknown. */
export function isPaidPlan(plan: string | undefined): boolean {
  return !!plan && /navigator|desktop|paid|pro/i.test(plan);
}

/** Recommended Argo models, shown first in the picker in this order. */
export const ARGO_RECOMMENDED: readonly string[] = [
  'auto',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'glm-5.4',
  'qwen4-35b-a3b-abliterated',
];

/** Short, known-fact descriptors for headline models (picker subtitle). */
export const ARGO_DESCRIPTORS: Record<string, string> = {
  'auto': 'free \u00b7 picks the right model per task',
  'gpt-6.1-sol': 'free for everyone',
  'gpt-6-astra': 'free \u00b7 5M/day no login \u00b7 10M/day Scout',
  'glm-5.4': 'paid plans',
  'qwen4-35b-a3b-abliterated': 'free \u00b7 10M/day no login \u00b7 20M/day Scout',
  'aethos-symbiosis-v2': 'free \u00b7 10M/day no login \u00b7 20M/day Scout',
  'aethos-palamedes': 'free \u00b7 10M/day no login \u00b7 20M/day Scout',
  'aethos-cerberus': 'free \u00b7 10M/day no login \u00b7 20M/day Scout',
};

/** Known free substitute the gateway serves free accounts, by paid model id. */
export const ARGO_FREE_SUBSTITUTE: Record<string, string> = {};

/** Picker section a model belongs to. */
export function modelSection(model: ModelInfo): string {
  if (model.provider !== 'argo') return 'Your own keys';
  if (ARGO_RECOMMENDED.includes(model.id)) return 'Recommended';
  return isArgoPaid(model.id) ? 'Argo \u00b7 Navigator/Desktop' : 'Argo \u00b7 free';
}

const SECTION_ORDER = ['Recommended', 'Argo \u00b7 free', 'Argo \u00b7 Navigator/Desktop', 'Your own keys'];

/**
 * Picker order: recommended Argo models first (Sol, Astra, GLM 5.4, Qwen),
 * then the rest of Argo free, Argo paid, then other providers. Stable within
 * a section, so catalog order is preserved there.
 */
export function sortModelsForPicker(models: ModelInfo[]): ModelInfo[] {
  return models
    .map((model, i) => ({ model, i }))
    .sort((a, b) => {
      const sa = SECTION_ORDER.indexOf(modelSection(a.model));
      const sb = SECTION_ORDER.indexOf(modelSection(b.model));
      if (sa !== sb) return sa - sb;
      if (sa === 0) {
        return ARGO_RECOMMENDED.indexOf(a.model.id) - ARGO_RECOMMENDED.indexOf(b.model.id);
      }
      return a.i - b.i;
    })
    .map((x) => x.model);
}

const GOOGLE: ModelInfo[] = [
  m('google', 'gemini-2.5-pro', 1_048_576, 65_536, 1.25, 10, { vision: true, reasoning: true }),
  m('google', 'gemini-2.5-flash', 1_048_576, 65_536, 0.3, 2.5, { vision: true, reasoning: true }),
  m('google', 'gemini-2.0-flash', 1_048_576, 8_192, 0.1, 0.4, { vision: true }),
];

const OPENROUTER: ModelInfo[] = [
  m('openrouter', 'anthropic/claude-sonnet-4.5', 200_000, 64_000, 3, 15, { vision: true, reasoning: true }),
  m('openrouter', 'openai/gpt-5', 400_000, 128_000, 1.25, 10, { vision: true, reasoning: true }),
  m('openrouter', 'google/gemini-2.5-flash', 1_048_576, 65_536, 0.3, 2.5, { vision: true, reasoning: true }),
  m('openrouter', 'meta-llama/llama-3.3-70b-instruct', 131_072, 16_384, 0.12, 0.3),
  m('openrouter', 'deepseek/deepseek-r1', 163_840, 32_768, 0.55, 2.19, { reasoning: true }),
];

const OLLAMA: ModelInfo[] = [
  m('ollama', 'llama3.2', 131_072, 8_192, 0, 0),
  m('ollama', 'qwen2.5-coder', 32_768, 8_192, 0, 0),
  m('ollama', 'deepseek-r1', 131_072, 32_768, 0, 0, { reasoning: true }),
  m('ollama', 'mistral', 32_768, 8_192, 0, 0),
  m('ollama', 'phi4', 16_384, 4_096, 0, 0),
  m('ollama', 'gemma3', 131_072, 8_192, 0, 0, { vision: true }),
  m('ollama', 'llava', 4_096, 4_096, 0, 0, { vision: true }),
];

/** Static catalog of bundled models across the wave-1 providers. */
export const BUNDLED_MODELS: ModelInfo[] = [
  ...ARGO,
  ...ANTHROPIC,
  ...OPENAI,
  ...GOOGLE,
  ...OPENROUTER,
  ...OLLAMA,
];

/** Deep-freeze the catalog so accidental mutation cannot corrupt lookups. */
function deepFreeze(model: ModelInfo): ModelInfo {
  if (model.capabilities) Object.freeze(model.capabilities);
  if (model.variants) {
    for (const v of Object.values(model.variants)) Object.freeze(v);
    Object.freeze(model.variants);
  }
  return Object.freeze(model);
}
for (const model of BUNDLED_MODELS) deepFreeze(model);
Object.freeze(BUNDLED_MODELS);

/**
 * Find a bundled model by provider + id. Matching is case-insensitive on both
 * fields so `lookup('OpenAI', 'GPT-5')` resolves. Returns the frozen catalog
 * entry (treat as read-only) or `undefined`.
 */
export function lookup(provider: string, modelId: string): ModelInfo | undefined {
  const p = provider.trim().toLowerCase();
  const id = modelId.trim().toLowerCase();
  return BUNDLED_MODELS.find(
    (model) => model.provider.toLowerCase() === p && model.id.toLowerCase() === id,
  );
}

function cloneModel(model: ModelInfo): ModelInfo {
  const copy: ModelInfo = {
    ...model,
    capabilities: { ...model.capabilities },
  };
  if (model.variants) {
    const variants: Record<string, Record<string, unknown>> = {};
    for (const [name, body] of Object.entries(model.variants)) {
      variants[name] = { ...body };
    }
    copy.variants = variants;
  }
  return copy;
}

function applyPatch(base: ModelInfo, patch: Partial<ModelInfo>): ModelInfo {
  const out = cloneModel(base);
  if (typeof patch.id === 'string') out.id = patch.id;
  if (typeof patch.provider === 'string') out.provider = patch.provider;
  if (typeof patch.context === 'number') out.context = patch.context;
  if (typeof patch.maxOutput === 'number') out.maxOutput = patch.maxOutput;
  if (typeof patch.inputCost === 'number') out.inputCost = patch.inputCost;
  if (typeof patch.outputCost === 'number') out.outputCost = patch.outputCost;
  if (patch.capabilities && typeof patch.capabilities === 'object') {
    out.capabilities = { ...out.capabilities, ...patch.capabilities };
  }
  if (patch.variants && typeof patch.variants === 'object') {
    const variants: Record<string, Record<string, unknown>> = { ...(out.variants ?? {}) };
    for (const [name, body] of Object.entries(patch.variants)) {
      variants[name] = { ...(variants[name] ?? {}), ...body };
    }
    out.variants = variants;
  }
  return out;
}

/**
 * Merge user-supplied model overrides onto a base catalog.
 *
 * `custom` is keyed by model id (matching `ProviderConfig.models`). When a
 * patch carries a `provider`, only that provider's entry is targeted;
 * otherwise the first entry with a matching id wins. Unknown ids are appended
 * as new models (provider defaults to `'custom'`, numeric fields to 0).
 *
 * The base array and its entries are never mutated.
 */
export function mergeCustom(
  base: ModelInfo[],
  custom?: Record<string, Partial<ModelInfo>>,
): ModelInfo[] {
  const out = base.map(cloneModel);
  if (!custom || typeof custom !== 'object') return out;

  for (const [key, patch] of Object.entries(custom)) {
    if (!patch || typeof patch !== 'object') continue;
    const provider = typeof patch.provider === 'string' ? patch.provider : undefined;

    let index = -1;
    if (provider) {
      index = out.findIndex((model) => model.id === key && model.provider === provider);
    }
    if (index === -1) {
      index = out.findIndex((model) => model.id === key);
    }

    if (index === -1) {
      const seed: ModelInfo = {
        id: key,
        provider: provider ?? 'custom',
        context: 0,
        maxOutput: 0,
        inputCost: 0,
        outputCost: 0,
        capabilities: { tools: false, vision: false, reasoning: false, attachments: false },
      };
      out.push(applyPatch(seed, patch));
    } else {
      const current = out[index];
      if (current) out[index] = applyPatch(current, patch);
    }
  }

  return out;
}
