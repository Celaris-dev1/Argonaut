/**
 * provider-interface — the provider abstraction shared by every adapter.
 *
 * Owns: StreamDelta / PromptRequest / ToolSchema / Provider / ProviderFactory /
 * ProviderCtx / ProviderRegistry / ResolvedModel / registry.
 *
 * Spec parsing: `provider/model#variant`. The model id may itself contain
 * slashes (e.g. `openrouter/meta-llama/llama-3.1-70b`), so the split happens on
 * the FIRST slash only. A trailing `#variant` is stripped from the model id.
 *
 * A provider id is not necessarily a factory type: `providers.<id>.type` lets a
 * user alias an adapter (e.g. `providers.proxy.type = 'openai'`). Model
 * descriptors are derived from the bundled catalog and then patched with
 * `providers.<id>.models.<model>` overrides from the loaded config.
 */

import type {
  ReasoningPart,
  EffortLevel,
  Message,
  ModelInfo,
  Usage,
} from '../core/types.ts';
import type { ProviderConfig } from '../config/schema.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { HttpTransport } from '../lib/http.ts';
import type { Keychain } from '../core/keychain.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { BUNDLED_MODELS, lookup, mergeCustom } from './models.ts';

// ---------------------------------------------------------------------------
// Streaming protocol
// ---------------------------------------------------------------------------

export interface StreamDelta {
  type:
    | 'text'
    | 'reasoning'
    | 'tool_call_start'
    | 'tool_call_delta'
    | 'tool_call_end'
    | 'usage'
    | 'done'
    | 'error';
  text?: string;
  /** For `reasoning`: how it arrived, when it can be sent back the same way. */
  field?: ReasoningPart['field'];
  callId?: string;
  name?: string;
  inputDelta?: string;
  usage?: Usage;
  finishReason?: 'stop' | 'tool_calls' | 'length' | 'error';
  error?: string;
}

export interface PromptRequest {
  model: string;
  variant?: string;
  messages: Message[];
  system: string[];
  tools: ToolSchema[];
  effort?: EffortLevel;
  maxTokens?: number;
  signal: AbortSignal;
  cacheHints?: boolean;
  /** The Argonaut session making the request; some providers sign or attribute by it. */
  sessionId?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  /** JSON schema for the tool input object. */
  parameters: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface Provider {
  id: string;
  listModels(): Promise<ModelInfo[]>;
  /** MUST emit exactly one terminal `done` or `error` delta, last. */
  stream(req: PromptRequest): AsyncIterable<StreamDelta>;
  countTokens?(messages: Message[]): Promise<number>;
}

export interface ProviderFactory {
  type: string;
  create(cfg: ProviderConfig, ctx: ProviderCtx): Provider;
}

export interface ProviderCtx {
  http: HttpTransport;
  keychain: Keychain;
  config: LoadedConfig;
  /** Process environment the provider reads paths and overrides from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedModel {
  provider: Provider;
  model: ModelInfo;
  variant?: string;
  spec: string;
}

// ---------------------------------------------------------------------------
// Spec parsing helpers (internal)
// ---------------------------------------------------------------------------

interface ParsedSpec {
  providerId: string;
  modelId: string;
  variant?: string;
}

function invalidSpec(spec: unknown): ArgoError {
  return new ArgoError(Codes.ConfigInvalid, `invalid model spec: ${JSON.stringify(spec)}`);
}

function parseSpec(spec: string): ParsedSpec {
  if (typeof spec !== 'string' || spec.trim() === '') throw invalidSpec(spec);
  const trimmed = spec.trim();

  // Split off the variant first: `provider/model#variant`.
  let body = trimmed;
  let variant: string | undefined;
  const hash = body.indexOf('#');
  if (hash !== -1) {
    variant = body.slice(hash + 1);
    body = body.slice(0, hash);
    if (variant === '') variant = undefined;
  }

  if (body === '') throw invalidSpec(spec);

  const slash = body.indexOf('/');
  if (slash === -1) {
    // Bare model id: provider is inferred later from the catalog/config.
    return { providerId: '', modelId: body, variant };
  }

  const providerId = body.slice(0, slash);
  const modelId = body.slice(slash + 1);
  if (providerId === '' || modelId === '') throw invalidSpec(spec);
  return { providerId, modelId, variant };
}

/** Case-insensitive lookup of a custom model patch by id. */
function pickPatch(
  custom: Record<string, Partial<ModelInfo>> | undefined,
  modelId: string,
): Partial<ModelInfo> | undefined {
  if (!custom) return undefined;
  if (Object.prototype.hasOwnProperty.call(custom, modelId)) return custom[modelId];
  const lower = modelId.toLowerCase();
  for (const [key, patch] of Object.entries(custom)) {
    if (key.toLowerCase() === lower) return patch;
  }
  return undefined;
}

/** Conservative descriptor for a model absent from the catalog. */
function synthesizeModel(providerId: string, modelId: string): ModelInfo {
  return {
    id: modelId,
    provider: providerId,
    context: 0,
    maxOutput: 0,
    inputCost: 0,
    outputCost: 0,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
  };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export class ProviderRegistry {
  private factories = new Map<string, ProviderFactory>();
  private instances = new Map<string, Provider>();
  private ctx?: ProviderCtx;

  /**
   * Bind the shared context used to lazily instantiate providers. Optional:
   * `resolve` can also be given a pre-built provider via `registerInstance`.
   */
  setContext(ctx: ProviderCtx): void {
    this.ctx = ctx;
  }

  register(f: ProviderFactory): void {
    if (!f || typeof f.type !== 'string' || f.type === '') {
      throw new ArgoError(Codes.ConfigInvalid, 'provider factory requires a non-empty type');
    }
    this.factories.set(f.type, f);
    // A newly registered factory invalidates any cached instance for that type.
    this.instances.delete(f.type);
  }

  /** Register an already-constructed provider (used by tests and local discovery). */
  registerInstance(p: Provider): void {
    if (!p || typeof p.id !== 'string' || p.id === '') {
      throw new ArgoError(Codes.ConfigInvalid, 'provider instance requires a non-empty id');
    }
    this.instances.set(p.id, p);
  }

  has(type: string): boolean {
    if (this.factories.has(type) || this.instances.has(type)) return true;
    // A configured alias resolves when its factory type is registered.
    const cfg = this.providerConfig(type);
    return cfg?.type !== undefined && this.factories.has(cfg.type);
  }

  types(): string[] {
    return [...new Set([...this.factories.keys(), ...this.instances.keys()])].sort();
  }

  private providerConfig(providerId: string): ProviderConfig | undefined {
    return this.ctx?.config.config.providers?.[providerId];
  }

  /** The factory type for a provider id: `providers.<id>.type` wins, else the id. */
  private factoryTypeFor(providerId: string): string {
    const declared = this.providerConfig(providerId)?.type;
    return typeof declared === 'string' && declared !== '' ? declared : providerId;
  }

  private instantiate(providerId: string): Provider {
    const cached = this.instances.get(providerId);
    if (cached) return cached;

    const factoryType = this.factoryTypeFor(providerId);
    const factory = this.factories.get(factoryType);
    if (!factory) {
      throw new ArgoError(
        Codes.ConfigInvalid,
        `unknown provider: ${providerId} (registered: ${this.types().join(', ') || 'none'})`,
      );
    }
    if (!this.ctx) {
      throw new ArgoError(
        Codes.ConfigInvalid,
        `provider ${providerId} cannot be instantiated: registry context not set`,
      );
    }

    const providerCfg: ProviderConfig = this.providerConfig(providerId) ?? {};
    const provider = factory.create(providerCfg, this.ctx);
    this.instances.set(providerId, provider);
    return provider;
  }

  /** Infer a provider id for a bare model id from the catalog, then config. */
  private inferProvider(modelId: string): string | undefined {
    const id = modelId.trim().toLowerCase();
    const hit = BUNDLED_MODELS.find((m) => m.id.toLowerCase() === id);
    if (hit) return hit.provider;

    const providers = this.ctx?.config.config.providers;
    if (providers) {
      for (const [providerId, cfg] of Object.entries(providers)) {
        const models = cfg?.models;
        if (!models) continue;
        if (Object.keys(models).some((key) => key.toLowerCase() === id)) return providerId;
      }
    }
    return undefined;
  }

  /** Build a model descriptor, applying `providers.<id>.models` overrides. */
  private modelFor(providerId: string, modelId: string): ModelInfo {
    const patch = pickPatch(this.providerConfig(providerId)?.models, modelId);
    const base = lookup(providerId, modelId);
    const seed = base ?? synthesizeModel(providerId, modelId);
    // `mergeCustom` clones the base and applies the patch without mutating it.
    return patch ? mergeCustom([seed], { [modelId]: patch })[0]! : mergeCustom([seed])[0]!;
  }

  /** Resolve `provider/model#variant` into a live provider + model descriptor. */
  resolve(spec: string): { provider: Provider; model: ModelInfo; variant?: string } {
    const parsed = parseSpec(spec);

    let providerId = parsed.providerId;
    if (providerId === '') {
      const inferred = this.inferProvider(parsed.modelId);
      if (!inferred) {
        throw new ArgoError(
          Codes.ConfigInvalid,
          `cannot infer provider for model: ${parsed.modelId}`,
        );
      }
      providerId = inferred;
    }

    const provider = this.instantiate(providerId);
    const model = this.modelFor(providerId, parsed.modelId);
    const out: { provider: Provider; model: ModelInfo; variant?: string } = { provider, model };
    if (parsed.variant !== undefined) out.variant = parsed.variant;
    return out;
  }

  /**
   * Build a deduplicated fallback chain: primary first, then each fallback in
   * order. Entries that resolve to the same provider/model/variant collapse.
   * Unresolvable fallbacks are skipped; the primary must resolve.
   */
  fallbackChain(primary: string, fallbacks: string[]): ResolvedModel[] {
    const chain: ResolvedModel[] = [];
    const seen = new Set<string>();

    const identity = (r: { model: ModelInfo; variant?: string }): string =>
      `${r.model.provider}\u0000${r.model.id}\u0000${r.variant ?? ''}`;

    const push = (spec: string): void => {
      const key = spec.trim();
      if (key === '') return;
      const r = this.resolve(key);
      const id = identity(r);
      if (seen.has(id)) return;
      seen.add(id);
      const entry: ResolvedModel = { provider: r.provider, model: r.model, spec: key };
      if (r.variant !== undefined) entry.variant = r.variant;
      chain.push(entry);
    };

    if (typeof primary !== 'string' || primary.trim() === '') throw invalidSpec(primary);
    push(primary);
    for (const f of fallbacks ?? []) {
      try {
        push(f);
      } catch {
        // A bad fallback must not break the primary path.
      }
    }
    return chain;
  }
}

export const registry: ProviderRegistry = new ProviderRegistry();
