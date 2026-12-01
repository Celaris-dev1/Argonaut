/**
 * provider-interface — the provider abstraction shared by every adapter.
 *
 * Owns: StreamDelta / PromptRequest / ToolSchema / Provider / ProviderFactory /
 * ProviderCtx / ProviderRegistry / ResolvedModel / registry.
 *
 * Spec parsing: `provider/model#variant`. The model id may itself contain
 * slashes (e.g. `openrouter/meta-llama/llama-3.1-70b`), so the split happens on
 * the FIRST slash only. A trailing `#variant` is stripped from the model id.
 */

import type {
  EffortLevel,
  Message,
  ModelInfo,
  Usage,
} from '../core/types.ts';
import type { ProviderConfig } from '../config/schema.ts';
import type { LoadedConfig } from '../config/loader.ts';
import type { HttpClient } from '../lib/http.ts';
import type { Keychain } from '../core/keychain.ts';
import { ArgoError, Codes } from '../core/errors.ts';
import { lookup } from './models.ts';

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
  http: HttpClient;
  keychain: Keychain;
  config: LoadedConfig;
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

function parseSpec(spec: string): ParsedSpec {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new ArgoError(Codes.ConfigInvalid, `invalid model spec: ${JSON.stringify(spec)}`);
  }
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

  const slash = body.indexOf('/');
  if (slash === -1) {
    // Bare model id: provider is inferred later from the catalog.
    return { providerId: '', modelId: body, variant };
  }

  const providerId = body.slice(0, slash);
  const modelId = body.slice(slash + 1);
  if (providerId === '' || modelId === '') {
    throw new ArgoError(Codes.ConfigInvalid, `invalid model spec: ${JSON.stringify(spec)}`);
  }
  return { providerId, modelId, variant };
}

function inferProvider(modelId: string): string | undefined {
  const hit = lookup('', modelId);
  return hit?.provider;
}

function makeModelInfo(providerId: string, modelId: string): ModelInfo {
  const found = lookup(providerId, modelId);
  if (found) return found;
  // Unknown model: synthesize a conservative descriptor so callers can still
  // stream; adapters may override via listModels().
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
    return this.factories.has(type) || this.instances.has(type);
  }

  types(): string[] {
    return [...new Set([...this.factories.keys(), ...this.instances.keys()])].sort();
  }

  private instantiate(providerId: string): Provider {
    const cached = this.instances.get(providerId);
    if (cached) return cached;

    const factory = this.factories.get(providerId);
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

    const providerCfg: ProviderConfig = this.ctx.config.config.providers?.[providerId] ?? {};
    const provider = factory.create(providerCfg, this.ctx);
    this.instances.set(providerId, provider);
    return provider;
  }

  /** Resolve `provider/model#variant` into a live provider + model descriptor. */
  resolve(spec: string): { provider: Provider; model: ModelInfo; variant?: string } {
    const parsed = parseSpec(spec);

    let providerId = parsed.providerId;
    if (providerId === '') {
      const inferred = inferProvider(parsed.modelId);
      if (!inferred) {
        throw new ArgoError(
          Codes.ConfigInvalid,
          `cannot infer provider for model: ${parsed.modelId}`,
        );
      }
      providerId = inferred;
    }

    const provider = this.instantiate(providerId);
    const model = makeModelInfo(providerId, parsed.modelId);
    const out: { provider: Provider; model: ModelInfo; variant?: string } = { provider, model };
    if (parsed.variant !== undefined) out.variant = parsed.variant;
    return out;
  }

  /**
   * Build a deduplicated fallback chain: primary first, then each fallback in
   * order. Unresolvable entries are skipped (the primary must resolve).
   */
  fallbackChain(primary: string, fallbacks: string[]): ResolvedModel[] {
    const chain: ResolvedModel[] = [];
    const seen = new Set<string>();

    const push = (spec: string): void => {
      const key = spec.trim();
      if (key === '' || seen.has(key)) return;
      seen.add(key);
      const r = this.resolve(key);
      const entry: ResolvedModel = { provider: r.provider, model: r.model, spec: key };
      if (r.variant !== undefined) entry.variant = r.variant;
      chain.push(entry);
    };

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
