# Wave 1

# Argonaut — Wave 1 Contract (Core)

## Architecture

```
cli.ts (module: scaffold)
  └─► headless/run.ts ──► agent-loop ──► providers (registry)
       │                    │
       │                    ├─► tool-registry (tools/*)
       │                    ├─► permissions (check before every tool exec)
       │                    ├─► snapshot-store (before first edit per turn)
       │                    ├─► context-builder + compaction
       │                    └─► event-bus (all lifecycle events)
       └─► output-formats (text | json | stream-json)
session-store / sqlite-db / blob-store persist everything
config-loader merges 5 layers; managed config always wins
fake-provider replays transcripts for offline tests
```

## Conventions

- ESM, TypeScript strict, Bun. No runtime deps beyond: `better-sqlite3`-style binding via `bun:sqlite`, `zod`-free hand-rolled validators (keep deps zero).
- Every module exports only what this contract declares. Internal helpers stay unexported.
- All async APIs return `Promise`; cancellation via `AbortSignal` (never optional in loop/tool/provider paths).
- All errors extend `ArgoError` (module errors) with `.code` string.
- IDs: `ses_*`, `msg_*`, `prt_*`, `tool_*`, `snap_*`, `job_*` via `lib/id.ts`.
- Time is epoch ms (`number`). Money is USD `number`.
- Tests: `bun test test/<id>.test.ts`, offline, deterministic. Fake provider only.

## Module: core-types (src/core/types.ts)

```ts
export type Role = 'user' | 'assistant' | 'system' | 'tool';
export type PartType = 'text'|'reasoning'|'tool_call'|'tool_result'|'file'|'image'|'patch';
export interface TextPart { type:'text'; text:string }
export interface ReasoningPart { type:'reasoning'; text:string; effort?:EffortLevel }
export interface ToolCallPart { type:'tool_call'; id:string; name:string; input:Record<string,unknown> }
export interface ToolResultPart { type:'tool_result'; callId:string; output:ToolOutput; isError?:boolean }
export interface FilePart { type:'file'; path:string; mime:string; data?:Uint8Array; blobHash?:string }
export interface ImagePart { type:'image'; mime:string; data?:Uint8Array; blobHash?:string }
export interface PatchPart { type:'patch'; patchText:string }
export type Part = TextPart|ReasoningPart|ToolCallPart|ToolResultPart|FilePart|ImagePart|PatchPart;
export interface Message { id:string; sessionId:string; role:Role; parts:Part[]; createdAt:number; usage?:Usage; costUsd?:number; model?:string; agent?:string; parentMessageId?:string }
export interface Usage { input:number; output:number; cacheRead:number; cacheWrite:number; reasoning:number }
export type EffortLevel = 'low'|'medium'|'high'|'max';
export interface SessionMeta { id:string; projectDir:string; title:string; parentId?:string; agent:string; model:string; createdAt:number; updatedAt:number; archived:boolean; forkOf?:string }
export type PermissionMode = 'ask'|'accept-edits'|'plan'|'dont-ask'|'yolo';
export interface ToolOutput { text:string; spilledToFile?:string; truncated?:boolean; attachments?:Array<FilePart|ImagePart> }
export interface ModelInfo { id:string; provider:string; context:number; maxOutput:number; inputCost:number; outputCost:number; capabilities:{tools:boolean;vision:boolean;reasoning:boolean;attachments:boolean}; variants?:Record<string,Record<string,unknown>> }
```

## Module: errors (src/core/errors.ts)

```ts
export class ArgoError extends Error { constructor(public code:string, message:string, public cause?:unknown){super(message)} }
export const Codes = { ConfigInvalid:'config.invalid', ProviderHttp:'provider.http', ProviderStreamCut:'provider.stream_cut', ProviderAuth:'provider.auth', PermissionDenied:'permission.denied', BudgetExceeded:'budget.exceeded', TurnLimit:'turn_limit.exceeded', ToolFailed:'tool.failed', StaleFile:'tool.stale_file', Abort:'abort' } as const;
```

## Module: id (src/lib/id.ts)
`export function newId(prefix:string):string` — crypto-random, sortable.

## Module: paths (src/lib/paths.ts)

```ts
export interface ArgoPaths { data:string; config:string; cache:string; log:string; db:string }
export function resolvePaths(env?:NodeJS.ProcessEnv):ArgoPaths            // XDG-aware
export function ensureDirs(p:ArgoPaths):Promise<void>
```
CLI: `argonaut debug paths [db|config|data|cache|log]` handled by scaffold wiring.

## Module: event-bus (src/core/event-bus.ts)

```ts
export interface EventMap {
  'session.start':{sessionId:string}; 'session.end':{sessionId:string; reason:string};
  'message.start':{sessionId:string; messageId:string; role:Role};
  'message.part':{sessionId:string; messageId:string; part:Part; delta?:string};
  'message.end':{sessionId:string; messageId:string; usage:Usage; costUsd:number};
  'tool.start':{sessionId:string; callId:string; name:string; input:Record<string,unknown>};
  'tool.end':{sessionId:string; callId:string; output:ToolOutput; isError:boolean; durationMs:number};
  'permission.request':{sessionId:string; req:PermissionRequest};
  'permission.reply':{sessionId:string; requestId:string; reply:PermissionReply};
  'loop.retry':{sessionId:string; attempt:number; error:string; nextDelayMs:number};
  'loop.compact':{sessionId:string; phase:'pre'|'post'; keptTokens:number};
  'loop.budget':{sessionId:string; spent:number; limit?:number};
  'snapshot.created':{sessionId:string; snapshotId:string};
}
export type EventName = keyof EventMap;
export class EventBus {
  emit<K extends EventName>(name:K, payload:EventMap[K]):void
  on<K extends EventName>(name:K, fn:(p:EventMap[K])=>void):()=>void
  subscribe():AsyncIterable<{name:EventName; payload:any; ts:number}>   // for SSE later
}
export const bus:EventBus
```

## Module: config-types/schema (src/config/schema.ts)

```ts
export interface PermissionRule { action:string; pattern:string; effect:'allow'|'ask'|'deny' }   // §3
export interface ProviderConfig { type?:string; baseURL?:string; apiKey?:string; headers?:Record<string,string>; body?:Record<string,unknown>; timeouts?:{headersMs?:number; chunkMs?:number}; models?:Record<string,Partial<ModelInfo>> }
export interface ArgoConfig {
  model?:string; small_model?:string; default_agent?:string;
  providers?:Record<string,ProviderConfig>;
  agents?:Record<string,AgentConfig>;
  permissions?:{ rules?:PermissionRule[]; managed_denies?:PermissionRule[]; mode?:PermissionMode; external_directory?:'ask'|'deny'|'allow' };
  mode?:PermissionMode;
  instructions?:Array<string>;                             // files/globs/URLs §9
  compaction?:{ bufferPct?:number; keepTokens?:number };
  snapshots?:{ keepPerSession?:number; retentionDays?:number };
  tool_output?:{ max_lines?:number; max_bytes?:number };
  shell?:{ defaultTimeoutMs?:number; maxTimeoutMs?:number };
  mcp?:{ servers?:Record<string,McpServerConfig> };        // minimal wave-1: stdio/http configs stored, not connected
  theme?:string; keybinds?:Record<string,string>;
  telemetry?:boolean; update?:{auto?:boolean}; debug?:string;
  experimental?:Record<string,unknown>;
}
export interface AgentConfig { description?:string; mode?:'primary'|'subagent'|'all'; model?:string; tools?:string[]; disallowed_tools?:string[]; permissions?:PermissionRule[]; steps?:number; color?:string; hidden?:boolean; background?:boolean }
export interface McpServerConfig { command?:string; args?:string[]; env?:Record<string,string>; url?:string; enabled?:boolean; timeoutMs?:number }
export function validateConfig(raw:unknown):ArgoConfig     // throws ArgoError Codes.ConfigInvalid, collects all errors
```

## Module: config-loader (src/config/loader.ts)

```ts
export interface LoadedConfig { config:ArgoConfig; layers:Array<{path:string; managed:boolean}>; invalidKeys:Array<{path:string; key:string; reason:string}> }
export function loadConfig(opts:{cwd:string; cliSettings?:string|object; env?:NodeJS.ProcessEnv}):Promise<LoadedConfig>
// precedence §15: user → project(upward) → .argonaut/settings.local.jsonc → --settings → managed /etc/argonaut (wins)
// arrays (permissions.rules) concat; scalars override; JSONC parsing (strip comments/trailing commas)
export function expandSecrets(s:string):string             // {env:X} / {file:path}
```

## Module: keychain (src/core/keychain.ts)

```ts
export interface Keychain { get(service:string, account:string):Promise<string|null>; set(service:string, account:string, secret:string):Promise<void>; delete(service:string, account:string):Promise<void> }
export function getKeychain():Keychain   // OS keychain via security/cmdkey/libsecret; fallback AES-encrypted file in data dir (key in env ARGO_KEYCHAIN_PASS or per-user random stored 0600)
```

## Module: provider-interface (src/providers/interface.ts)

```ts
export interface StreamDelta { type:'text'|'reasoning'|'tool_call_start'|'tool_call_delta'|'tool_call_end'|'usage'|'done'|'error'; text?:string; callId?:string; name?:string; inputDelta?:string; usage?:Usage; finishReason?:'stop'|'tool_calls'|'length'|'error'; error?:string }
export interface PromptRequest { model:string; variant?:string; messages:Message[]; system:string[]; tools:ToolSchema[]; effort?:EffortLevel; maxTokens?:number; signal:AbortSignal; cacheHints?:boolean }
export interface ToolSchema { name:string; description:string; parameters:Record<string,unknown> /* JSON schema */ }
export interface Provider {
  id:string;
  listModels():Promise<ModelInfo[]>
  stream(req:PromptRequest):AsyncIterable<StreamDelta>     // MUST emit 'done' or 'error' last
  countTokens?(messages:Message[]):Promise<number>
}
export interface ProviderFactory { type:string; create(cfg:ProviderConfig, ctx:ProviderCtx):Provider }
export interface ProviderCtx { http:HttpClient; keychain:Keychain; config:LoadedConfig }
export class ProviderRegistry {
  register(f:ProviderFactory):void
  resolve(spec:string):{provider:Provider; model:ModelInfo; variant?:string}   // 'provider/model#variant'
  fallbackChain(primary:string, fallbacks:string[]):ResolvedModel[]
}
export interface ResolvedModel { provider:Provider; model:ModelInfo; variant?:string; spec:string }
export const registry:ProviderRegistry
```

## Module: models-registry (src/providers/models.ts)

```ts
export const BUNDLED_MODELS:ModelInfo[]   // static catalog: anthropic, openai, google, openrouter bests, ollama common
export function lookup(provider:string, modelId:string):ModelInfo|undefined
export function mergeCustom(base:ModelInfo[], custom?:Record<string,Partial<ModelInfo>>):ModelInfo[]
```

## Module: http-client (src/lib/http.ts)

```ts
export interface HttpClientOptions { headersTimeoutMs?:number; chunkTimeoutMs?:number; retries?:number; backoffBaseMs?:number }
export class HttpClient {
  constructor(opts?:HttpClientOptions)
  postStream(url:string, init:{headers?:Record<string,string>; body?:unknown; signal:AbortSignal}):AsyncIterable<Uint8Array>  // SSE chunks; retries 429/5xx 3× w/ exp backoff; throws Codes.ProviderStreamCut when stream dies w/o terminal event
  postJson<T>(url:string, init:{headers?:Record<string,string>; body?:unknown; signal:AbortSignal}):Promise<T>
  get(url:string, init?:{headers?:Record<string,string>; signal:AbortSignal}):Promise<Response>
}
export function isRetryable(status:number):boolean
```

## Modules: provider adapters (one file each)
- openai-compat (src/providers/openai.ts): chat completions + responses API switch; reasoning effort map; prompt-cache hints.
- anthropic (src/providers/anthropic.ts): messages API; thinking blocks; cache_control; OAuth device-flow token support.
- google (src/providers/google.ts): Gemini generateContent streaming.
- bedrock-vertex-azure (src/providers/cloud.ts): AWS sigv4 fetch, Vertex auth, Azure api-version; each exposed as pseudo-provider ids `bedrock`,`vertex`,`azure`.
- openrouter (src/providers/openrouter.ts): OpenAI-compatible + model listing.
- local-discovery (src/providers/local.ts): probes `http://localhost:11434` (Ollama), 1234 (LM Studio), 8000 (vLLM) with 500 ms timeout; registers found models.

Each exports `export const factory:ProviderFactory` and registers itself in its own test.

## Module: provider-fallback (src/providers/fallback.ts)

```ts
export async function* streamWithFallback(chain:ResolvedModel[], req:PromptRequest, onRetry:(attempt:number, err:unknown)=>void):AsyncIterable<StreamDelta>
// retry same provider 3× (exp backoff 1s/2s/4s) on 429/5xx/stream-cut, then next in chain; abort honored
```

## Module: cost (src/core/cost.ts)

```ts
export function costOf(model:ModelInfo, usage:Usage):number
export class CostTracker { add(usage:Usage, model:ModelInfo):number; total():number; limit?:number; check():void /* throws BudgetExceeded */ }
```

## Module: media (src/lib/media.ts)

```ts
export async function resizeImage(data:Uint8Array, maxDim?:number):Promise<Uint8Array>  // no-op if small; pure-TS PNG/JPEG header resize via canvas-less resampler is out of scope: cap 20MiB, emit warning instead
export function detectMime(path:string, data:Uint8Array):string
```

## Module: tool-interface (src/tools/interface.ts)

```ts
export interface ToolCtx {
  sessionId:string; cwd:string; signal:AbortSignal;
  permissions:PermissionEngine; config:LoadedConfig; bus:EventBus;
  askUser?(q:QuestionRequest):Promise<QuestionAnswer>;       // headless: auto-free-text default
  snapshot:SnapshotStore; sessions:SessionStore;
  emitProgress?(text:string):void
}
export interface Tool<In=any> {
  name:string; description:string; schema:Record<string,unknown>;
  isReadOnly?:boolean; concurrencySafe?:boolean;
  execute(input:In, ctx:ToolCtx):Promise<ToolOutput>
}
export class ToolRegistry {
  add(t:Tool):void; get(name:string):Tool|undefined; list():Tool[]
  schemas(allowed?:string[], disallowed?:string[]):ToolSchema[]
}
export const builtinTools:ToolRegistry
```

## Tools (each: src/tools/<n>.ts + test)
- read: `{path, offset?, limit?, pages?}` — 2000 lines/50KiB page; dir→listing; images/PDF≤20MiB→attachment parts; must resolve no shell expansion of model paths (§21).
- write: `{path, content}` — creates parents; refuses if existing file not read in session (sessions store read set).
- edit: `{path, old, new, replace_all?}` — unique match unless replace_all; stale-file detection via hash recorded on read (throws Codes.StaleFile).
- multiedit: `{path, edits:[{old,new,replace_all?}]}` — atomic (tmp+rename).
- patch: apply Add/Update/Delete File format; atomic.
- glob: `{pattern, path?, hidden?, limit=100}` mtime sort, 30s timeout, gitignore-aware walker (src/lib/walk.ts shared, owned by glob module).
- grep: wraps bundled ripgrep binary per-platform in `vendor/` (scaffold module places binaries); params per §2.
- shell: `{command, workdir?, timeout?, background?, description?}` bash/zsh/sh, PowerShell on win; >50KiB spill to file; returns `{text, spilledToFile?}`; permission checked via shell-parser.
- background-jobs: `task_output{id}`, `task_stop{id}`; registry `export class JobRegistry { start(cmd):jobId; output(id); stop(id); list() }`; 30 min cap headless.
- webfetch: `{url, format:md|text|html, prompt?, timeout≤120s}` SSRF guard (block RFC1918/link-local unless config), size cap 10MiB.
- websearch: `{query, allowed_domains?, blocked_domains?}` pluggable provider via config `websearch.provider`; default returns error offline.
- todo: live-rendered list; `export class TodoState` per session stored in session-store.
- question: `{questions:[{header,text,options,multi}]}`; headless answers first option; free-text always allowed.
- subagent: `{agent, description, prompt, model?, background?, isolation?}` → runs child session via agent-loop (depth limit 3, concurrency 20); `send_message{id,text}` resumes.
- skill-tool: `{id, args}` loads SKILL.md body from skills-loader.
- plan-mode: `plan_enter{plan}`, `plan_exit{plan}` gate; sets session permission mode.
- mcp-stub: `mcp_resources_list/read` and `tool_search` return `Codes.ToolFailed` "mcp not enabled in wave 1" (stub for API stability).
- truncator (src/tools/truncate.ts): `export function truncate(text:string, cfg:{max_lines:number; max_bytes:number}, spillDir:string):ToolOutput`.

## Permissions

### permission-engine (src/permissions/engine.ts)

```ts
export interface PermissionRequest { id:string; action:string; pattern:string; detail:Record<string,unknown>; sessionId:string }
export type PermissionReply = 'once'|'always'|'reject' ;
export interface PermissionDecision { effect:'allow'|'ask'|'deny'; matchedRule?:PermissionRule; managed?:boolean }
export class PermissionEngine {
  constructor(cfg:LoadedConfig, cwd:string)
  check(action:string, target:string, ctx:{mode:PermissionMode; toolName:string}):PermissionDecision   // deny>ask>allow; managed_denies override; .env* ask default; protected paths never allow for write
  recordAlways(rule:PermissionRule):Promise<void>   // persist proposed pattern to project config file
}
export function buildPattern(action:string, target:unknown):string   // e.g. shell(git push *) proposal
```

### shell-parser (src/permissions/shell-parser.ts)

```ts
export interface ParsedCommand { argv:string[]; env?:Record<string,string> }
export function parseShell(cmd:string):ParsedCommand[]   // splits && || ; |, $(), subshells; strips timeout/nice/nohup/env X=
export function evaluable(cmd:string):boolean            // false if eval/source present → any deny applies
```

### permission-modes (src/permissions/modes.ts)

```ts
export const MODE_ORDER:PermissionMode[] = ['ask','accept-edits','plan','dont-ask','yolo']
export class ModeState { current:PermissionMode; cycle():PermissionMode; set(m:PermissionMode):void }
export function modeEffect(mode:PermissionMode, tool:Tool):'allow'|'ask'|'deny'|null  // plan: read-only allow, writes deny; accept-edits: write tools allow; yolo: allow except protected
```

### protected-paths (src/permissions/protected.ts)

```ts
export function isProtectedPath(absPath:string):boolean   // .git/, .argonaut/settings*, hooks, shell rc, .gitconfig
export function isExternalPath(absPath:string, projectDir:string, addDirs:string[]):boolean
```

### permission-prompt (src/permissions/prompt.ts)

```ts
export interface Prompter { ask(req:PermissionRequest):Promise<PermissionReply> }
export class HeadlessPrompter implements Prompter { constructor(mode:PermissionMode); ask() → 'reject' in dont-ask/plan, 'once' otherwise per mode }
```

## Snapshots

### snapshot-store (src/core/snapshot.ts)

```ts
export interface SnapshotMeta { id:string; sessionId:string; createdAt:number; messageId:string }
export class SnapshotStore {
  constructor(dataDir:string, workdir:string)
  create(sessionId:string, messageId:string):Promise<SnapshotMeta>   // shadow git repo (data/snapshots/<sessionId>/.git), never touches user .git
  restore(snapshotId:string, opts:{code:boolean}):Promise<string[]>   // returns changed files; warns on external shell changes
  list(sessionId:string):Promise<SnapshotMeta[]>
  prune(keepPerSession:number, retentionDays:number):Promise<void>
}
```

### undo-redo (src/core/undo.ts)

```ts
export class UndoStack {
  push(userMessageId:string, snapshotId:string):void
  undo():{messageId:string; snapshotId:string}|null     // /undo, Ctrl+X U
  redo():{messageId:string; snapshotId:string}|null
  rewind(targetMessageId:string, mode:'both'|'conversation'|'code'|'summarize-from'|'summarize-to'):Promise<void>
}
```

## Sessions & storage

### sqlite-db (src/storage/db.ts)

```ts
export class Db {
  constructor(path:string)                                // WAL, migrations table
  exec(sql:string, params?:unknown[]):void; query<T>(sql:string, params?:unknown[]):T[]; get<T>(...):T|undefined
  migrate():void                                          // applies src/storage/migrations.ts (this module owns both)
}
export const SCHEMA_VERSION:number
```
Tables: sessions, messages, parts, permissions, todos, snapshots_index.

### session-store (src/storage/sessions.ts)

```ts
export class SessionStore {
  constructor(db:Db)
  create(meta:Omit<SessionMeta,'createdAt'|'updatedAt'>):Promise<SessionMeta>
  appendMessage(m:Message):Promise<void>; appendPart(messageId:string, part:Part):Promise<void>
  getMessages(sessionId:string):Promise<Message[]>
  list(projectDir:string, opts?:{archived?:boolean}):Promise<SessionMeta[]>
  rename(id:string,title:string):Promise<void>; archive(id:string):Promise<void>; delete(id:string):Promise<void>
  fork(id:string):Promise<SessionMeta>; children(parentId:string):Promise<SessionMeta[]>
  markRead(sessionId:string, path:string, hash:string):Promise<void>; readHash(sessionId:string, path:string):Promise<string|null>
}
```

### session-ops (src/storage/session-ops.ts)

```ts
export async function exportSession(store:SessionStore, id:string, format:'markdown'|'json'):Promise<string>
export async function importSession(store:SessionStore, data:string):Promise<SessionMeta>
export function resolveSession(store:SessionStore, arg?:string):Promise<SessionMeta|null>  // -c latest / -r id|name
```

### blob-store (src/storage/blobs.ts)

```ts
export class BlobStore { constructor(dir:string); put(data:Uint8Array):Promise<string /* sha256 */>; get(hash:string):Promise<Uint8Array> }
```

## Instructions & agents

### instructions-loader (src/core/instructions.ts)

```ts
export async function loadInstructions(cwd:string, cfg:LoadedConfig):Promise<string[]>  // AGENTS.md fallback CLAUDE.md: user dir then ancestors root→cwd; @path imports ≤4 hops; strip HTML comments; config instructions (files/globs/URLs 5s timeout); AGENTS.local.md overrides
```

### agents-registry (src/core/agents.ts)

```ts
export interface ResolvedAgent extends AgentConfig { name:string; builtin?:boolean }
export class AgentRegistry {
  constructor(cfg:LoadedConfig, cwd:string)
  resolve(name:string):ResolvedAgent                       // built-ins build/plan/general/explore + hidden compaction/title/summary; custom from .argonaut/agents/*.md frontmatter or JSON, nested → team/reviewer
  list():ResolvedAgent[]
}
```

### commands-loader (src/core/commands.ts)

```ts
export interface CustomCommand { name:string; description?:string; agent?:string; model?:string; subagent?:boolean; argumentHint?:string; allowedTools?:string[]; body:string }
export async function loadCommands(cwd:string):Promise<CustomCommand[]>  // .argonaut/commands/**/*.md + user level; nested → /team/review; placeholders $ARGUMENTS $1 $2 $name; !`cmd` shell expansion; @file inclusion
export function expandCommand(cmd:CustomCommand, args:string[], cwd:string):Promise<string>
```

### skills-loader (src/core/skills.ts)

```ts
export interface Skill { name:string; description?:string; whenToUse?:string; allowedTools?:string[]; model?:string; contextFork?:boolean; userInvocable?:boolean; body:string; dir:string }
export async function loadSkills(cwd:string):Promise<Skill[]>   // .argonaut/skills/<name>/SKILL.md; compat readers for .claude/skills and .opencode/skills
```

## Agent loop

### context-builder (src/core/context.ts)

```ts
export interface BuiltContext { system:string[]; messages:Message[]; tools:ToolSchema[]; approxTokens:number }
export async function buildContext(args:{session:SessionMeta; agent:ResolvedAgent; store:SessionStore; cfg:LoadedConfig; instructions:string[]; skills:Skill[]; cwd:string}):Promise<BuiltContext>
```

### compaction (src/core/compaction.ts)

```ts
export async function maybeCompact(args:{sessionId:string; store:SessionStore; chain:ResolvedModel[]; cfg:LoadedConfig; bus:EventBus}):Promise<boolean>
// triggers when free context < compaction.bufferPct(15%); keeps last keepTokens(15k) verbatim; hidden 'compaction' agent summarizes older messages; re-injects project rules after compaction
export async function compactNow(args:{sessionId:string; focus?:string; ...same}):Promise<void>   // /compact
```

### title-summary (src/core/title.ts)

```ts
export async function generateTitle(sessionId:string, smallChain:ResolvedModel[], store:SessionStore):Promise<string>
export async function generateSummary(sessionId:string, smallChain:ResolvedModel[], store:SessionStore):Promise<string>
```

### effort (src/core/effort.ts)
`export function mapEffort(provider:string, level:EffortLevel):Record<string,unknown>` — provider-specific body extras.

### budget (src/core/budget.ts)

```ts
export interface Limits { maxTurns?:number; maxBudgetUsd?:number }
export class TurnBudget { constructor(limits:Limits); turns:number; cost:CostTracker; beforeTurn():void; afterTurn(c:number):void /* throws TurnLimit / BudgetExceeded */ }
```

### steering (src/core/steering.ts)

```ts
export class SteeringQueue {
  inject(text:string):void           // Enter during turn: delivered after current tool batch
  queue(text:string):void            // Ctrl+X Enter: end of turn
  pop():string|null; peek():string[]; retrieve(index:number):string|null  // Up retrieves queued
  interrupt():void                   // cancels via AbortController, keeps partial output
  signal:AbortSignal
}
```

### agent-loop (src/core/loop.ts)

```ts
export interface LoopOptions {
  session:SessionMeta; agent:ResolvedAgent; chain:ResolvedModel[];
  store:SessionStore; tools:ToolRegistry; permissions:PermissionEngine; prompter:Prompter;
  snapshot:SnapshotStore; cfg:LoadedConfig; bus:EventBus; steering:SteeringQueue; budget:TurnBudget; effort?:EffortLevel
}
export interface LoopResult { lastMessageId:string; usage:Usage; costUsd:number; permissionDenials:PermissionRequest[]; stopReason:'end'|'step_cap'|'interrupt'|'budget'|'turn_limit'|'error' }
export async function runLoop(opts:LoopOptions):Promise<LoopResult>
// §1: build context → stream (parallel independent tool calls) → results → repeat; step cap strips tools on last step; retries via provider-fallback; compaction each turn; emits all bus events
```

## Headless

### cli-args (src/cli/args.ts)

```ts
export interface CliArgs { command?:string; prompt?:string; flags:{ model?:string; agent?:string; mode?:PermissionMode; allowedTools?:string[]; disallowedTools?:string[]; tools?:string[]; addDir?:string[]; settings?:string; mcpConfig?:string; strictMcpConfig?:boolean; maxTurns?:number; maxBudgetUsd?:number; systemPrompt?:string; systemPromptFile?:string; appendSystemPrompt?:string; appendSystemPromptFile?:string; bare?:boolean; verbose?:boolean; debug?:string; outputFormat?:'text'|'json'|'stream-json'; inputFormat?:'stream-json'; includePartialMessages?:boolean; jsonSchema?:string; continueSession?:boolean; resume?:string; forkSession?:string; sessionId?:string; name?:string; noSessionPersistence?:boolean; fallbackModel?:string; print?:boolean } }
export function parseArgs(argv:string[]):CliArgs   // supports run, -p, -c, -r, auth, mcp, debug, doctor, update, uninstall subcommands (stubbed where out of wave)
```

### headless-run (src/cli/run.ts)

```ts
export async function headlessMain(args:CliArgs):Promise<number>   // exit codes §8: 0/1/2/3/143; stdin piping ≤10MB; --bare skips instructions/skills/commands; wires everything from scaffold
```

### output-formats (src/cli/output.ts)

```ts
export interface StreamJsonEvent { type:'system'|'assistant'|'user'|'tool_use'|'tool_result'|'stream_event'|'api_retry'|'permission_denied'|'result'; subtype?:string; [k:string]:unknown }
export class OutputWriter {
  constructor(format:'text'|'json'|'stream-json', includePartial:boolean)
  attach(bus:EventBus, sessionId:string):void
  final(r:{result:string; session_id:string; cost:number; usage:Usage; permission_denials:PermissionRequest[]}):void
}
```

### stream-json-input (src/cli/stream-input.ts)

```ts
export async function* readStreamJsonInput(readable:NodeJS.ReadableStream):AsyncIterable<{type:'user'; text:string}|{type:'interrupt'}|{type:'permission_reply'; requestId:string; reply:PermissionReply}>
```

### structured-output (src/cli/structured.ts)

```ts
export function applyJsonSchema(schema:Record<string,unknown>, tools:ToolRegistry):Tool   // injects a `structured_output` tool; model must call it; loop validates output vs schema (hand-rolled validator, subset of JSON schema: object/typed props/required/enum/array)
```

### doctor (src/cli/doctor.ts)

```ts
export async function doctor(cfg:LoadedConfig):Promise<Array<{check:string; ok:boolean; detail?:string}>>  // rejected config keys, missing provider creds, broken MCP config (wave-1: validate only), missing ripgrep
```

### auth-cmd (src/cli/auth.ts)

```ts
export async function authMain(sub:'login'|'logout'|'list', provider?:string):Promise<number>  // device-flow OAuth where supported; stores via keychain
```

## Fake provider & fixtures

### fake-provider (src/providers/fake.ts)

```ts
export interface TranscriptStep { type:'text'|'reasoning'|'tool_calls'|'cut'|'http_error'; text?:string; calls?:Array<{name:string; input:Record<string,unknown>}>; status?:number }
export class FakeProvider implements Provider {
  constructor(public id:string, private script:TranscriptStep[][] /* one array per call, cycles */)
  listModels():Promise<ModelInfo[]>; stream(req:PromptRequest):AsyncIterable<StreamDelta>
  recordedRequests:PromptRequest[]   // assertions
}
export function fakeFromFile(path:string):FakeProvider
```

### fixture harness (src/testkit/fixture.ts)

```ts
export async function makeFixtureRepo(name:string, files:Record<string,string>):Promise<{dir:string; cleanup():Promise<void>}>
export async function runHeadless(args:string[], opts:{cwd:string; env?:Record<string,string>}):Promise<{code:number; stdout:string; stderr:string}>
```

## Scaffold module (owns package.json, tsconfig.json, src/cli.ts, fixtures/, vendor/ripgrep binaries, test/fixture.test.ts)

`src/cli.ts`: parse args → dispatch: `run|-p`→headless-run; `auth`→auth-cmd; `debug paths`→paths; `doctor`→doctor; others → exit code 1 with 'not in wave 1'. Wires Db, SessionStore, registries, loads config.

## Wave-1 exit test
`test/e2e.test.ts` (owned by e2e module): fixture repo contains `src/math.ts` with a deliberate bug (add returns a*b) + failing test file; fake provider scripted to read→edit→run `bun test`→done; assert headless exit code 0 and the file is fixed.
