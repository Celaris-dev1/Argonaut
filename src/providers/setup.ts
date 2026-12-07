/**
 * Provider composition root. Registers every bundled adapter on the shared
 * registry and binds the context they need (HTTP client, keychain, config).
 *
 * Called once per process by the headless runner and the TUI client, after the
 * layered config has loaded. Adapters are only instantiated when a model spec
 * resolves to them, so an unconfigured provider costs nothing.
 */
import type { LoadedConfig } from '../config/loader.ts';
import { getKeychain } from '../core/keychain.ts';
import { HttpClient } from '../lib/http.ts';
import { factory as anthropic } from './anthropic.ts';
import { factory as openai } from './openai.ts';
import { factory as google } from './google.ts';
import { factory as openrouter } from './openrouter.ts';
import { factory as local } from './local.ts';
import { factory as argo } from './argo.ts';
import { factories as cloud } from './cloud.ts';
import { registry } from './interface.ts';

export function configureProviders(cfg: LoadedConfig, env: NodeJS.ProcessEnv = process.env): void {
  registry.setContext({ http: new HttpClient(), keychain: getKeychain(env), config: cfg, env });
  for (const f of [argo, anthropic, openai, google, openrouter, local, ...cloud]) {
    registry.register(f);
  }
}
