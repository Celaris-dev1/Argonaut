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
- shell: `{command, workdir?, timeout?, background?}` bash/zsh/sh, PowerShell on win; >50KiB spill to file; returns `{text, spilledToFile?}`; permission checked via shell-parser. A command that prints nothing and uses no processor time for 60 s goes on as a background job (Linux, macOS), still up to its timeout.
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
  create(meta:Omit<SessionMeta,'createdAt'|'updatedAt'>):Promise<Sessi

# Wave 2

# Wave 2

# Argonaut — Wave 2 Contract (TUI)

Appended to the Wave 1 contract. All Wave 1 interfaces remain frozen except where a wave-2 module is explicitly assigned ownership of a wave-1 file (grep, walk, run, args, instructions, agents, commands, skills). New code lives under `src/tui/`. Everything is offline-testable via the virtual terminal + fake provider.

## Architecture

```
cli.ts (scaffold) ──► tui/main.ts (openTui)
  └─► tui/app.ts (App: screens, dialogs, focus, keybind dispatch)
       ├─► tui/client.ts (TuiClient: in-process wrapper over agent-loop, sessions, permissions, config)
       ├─► tui/runloop.ts (prompt → agent loop → events → UI; interrupt, steering)
       ├─► tui/term/* (raw mode, key/mouse/paste parsing, cell buffer, renderer, virtual terminal)
       ├─► tui/components/* (timeline, messages, toolcalls, statusbar, sidebar, tabs, editor)
       ├─► tui/dialogs/* (permission, question, model, sessions, rewind, palette, which-key)
       ├─► tui/input/* (editor, emacs, history, mentions, chips, shell mode, slash completion)
       ├─► tui/commands/* (all / commands, §6)
       ├─► tui/md/* + highlight.ts + diff.ts + layout.ts (rendering pipeline)
       └─► theme.ts / keybinds.ts / tuiconfig.ts (tui.jsonc)
```

Rendering pipeline per frame: Component.render(ctx) → CellBuffer → diff vs previous → ANSI to tty (or virtual terminal in tests). 60 fps cap, dirty-flag driven.

## Wave 1 fixes (owned by named modules)

- grep: `output_mode:'files'` must return file paths only (one per line), and both grep+glob must honor `.gitignore` via `lib/walk.ts` walker (walk skips ignored paths unless `hidden:true`/`noIgnore` option).
- `--help` / `--version` in args + cli wiring.
- Wave-1 exit test (`test/run.test.ts`) green: `argonaut run` fixes a bug in the fixture repo.

## Module: term-key-events (src/tui/term/keys.ts)

```ts
export type KeyMod = 'ctrl'|'alt'|'shift';
export interface KeyEvent { key:string;            // 'a','enter','esc','tab','up','f2','backspace','delete','home','end','pageup','pagedown','char'
  char?:string; mods:KeyMod[]; raw?:string }
export class KeyParser { push(data:Uint8Array):KeyEvent[] }   // incremental escape-sequence parser; Esc alone emits after 25ms flush() via idle timer owned by caller
export function keyId(e:KeyEvent):string          // 'ctrl+x','shift+tab','alt+t','esc esc' composed at dispatch layer
```

## Module: term-raw (src/tui/term/raw.ts)

```ts
export interface TermSize { cols:number; rows:number }
export class RawTerm {
  constructor(input?:NodeJS.ReadStream, output?:NodeJS.WriteStream)
  enter():Promise<void>          // raw mode, alt screen, bracketed paste, mouse on
  exit():Promise<void>           // restore; idempotent; auto-registered on process exit
  size():TermSize
  onResize(fn:(s:TermSize)=>void):()=>void
  onData(fn:(d:Uint8Array)=>void):()=>void
  write(s:string):void
  isTty():boolean
}
```

## Module: term-caps (src/tui/term/caps.ts)

```ts
export interface TermCaps { trueColor:boolean; color256:boolean; images:'kitty'|'iterm'|'sixel'|'none'; osc8:boolean; mouse:boolean; screenReader:boolean }
export function detectCaps(env?:NodeJS.ProcessEnv, term?:string):TermCaps
```

## Module: term-buffer / renderer (src/tui/term/buffer.ts, src/tui/term/renderer.ts)

```ts
export interface Style { fg?:string; bg?:string; bold?:boolean; italic?:boolean; underline?:boolean; dim?:boolean; inverse?:boolean; link?:string }  // colors: hex or 'ansiN'
export interface Cell { ch:string; style:Style; wide?:boolean }
export class CellBuffer {
  constructor(cols:number, rows:number)
  set(x:number, y:number, ch:string, style?:Style):void
  fill(x:number, y:number, w:number, h:number, ch:string, style?:Style):void
  text(x:number, y:number, s:string, style?:Style):void   // wide-char aware
  clear(style?:Style):void
}
export class Renderer {
  constructor(term:RawTerm, caps:TermCaps)
  frame(buf:CellBuffer):void      // diffs vs previous, writes minimal ANSI; caps at 60fps
  toAnsi(buf:CellBuffer):string   // full frame (used by virtual terminal tests)
}
```

## Module: term-virtual (src/tui/term/virtual.ts)

```ts
export class VirtualTerm {                       // test double; same surface as RawTerm
  constructor(cols?:number, rows?:number)
  feedKey(id:string):void                        // 'ctrl+x','enter','a'... dispatches KeyEvents
  feedText(s:string):void
  paste(s:string):void                           // bracketed paste
  frames():string[]                              // rendered text snapshots
  text():string                                  // current screen as plain text
  resize(cols:number, rows:number):void
}
```

## Module: term-mouse / term-paste / term-title / term-images

```ts
// mouse.ts
export interface MouseEvent { kind:'down'|'up'|'scroll-up'|'scroll-down'|'drag'; x:number; y:number; button:number }
export function parseMouse(seq:string):MouseEvent|null
// paste.ts
export interface PasteEvent { text?:string; image?:{ mime:string; data:Uint8Array } }
export class PasteParser { push(d:Uint8Array):PasteEvent[] }   // bracketed paste; image data via OSC52/clipboard read is caps-gated
// title.ts
export function setTitle(t:string):void; export function bell():void; export function notify(title:string, body:string):Promise<void>  // OSC 9/777 where supported, else bell
// images.ts
export function encodeImage(img:{mime:string;data:Uint8Array}, caps:TermCaps, maxCells:{w:number;h:number}):string|null  // escape sequence or null
```

## Module: ui-core (src/tui/ui/component.ts)

```ts
export interface RenderCtx { buf:CellBuffer; theme:Theme; focused:boolean; now:number }
export interface Rect { x:number; y:number; w:number; h:number }
export abstract class Component {
  rect:Rect
  visible:boolean
  abstract render(ctx:RenderCtx):void
  onKey?(e:KeyEvent):boolean|'bubble'      // true = consumed
  onMouse?(e:MouseEvent):boolean
  onPaste?(p:PasteEvent):boolean
  invalidate():void
}
export interface Dialog extends Component { dismiss():void; result?:Promise<unknown> }
export type ScreenName = 'chat'
```

## Module: theme (src/tui/theme.ts)

```ts
export interface Theme { name:string; mode:'dark'|'light'|'high-contrast'; colors:Record<string,string> }  // keys: bg,fg,muted,accent,error,warn,success,diffAdd,diffDel,diffWord,codeBg,user,assistant,tool,thinking,perm,border,sel
export const BUILTIN_THEMES:Theme[]
export function loadTheme(nameOrPath:string, systemDark?:boolean):Theme    // custom JSON from file path
export function detectSystemMode():'dark'|'light'
```

## Module: keybinds (src/tui/keybinds.ts)

```ts
export type Action = 'palette'|'interrupt'|'rewind'|'cycle_mode'|'cycle_agent'|'model_picker'|'model_cycle'|'new_session'|'session_list'|'undo'|'redo'|'compact'|'background_tool'|'todo_panel'|'transcript'|'sidebar'|'diff_viewer'|'find'|'toggle_thinking'|'which_key'|'quit'|'external_editor'|'stash'
export const DEFAULT_KEYBINDS:Record<Action,string[]>   // per §6 table; leader sequences 'ctrl+x u' supported
export class KeybindMap {
  constructor(overrides?:Record<string,string|string[]>)   // from tui.jsonc `keybinds`
  match(seq:KeyEvent[]):Action|null
}
```

## Module: tuiconfig (src/tui/tuiconfig.ts)

```ts
export interface TuiConfig { theme?:string; keybinds?:Record<string,string|string[]>; mouse?:boolean; scroll?:{speed:number}; diffs?:'unified'|'split'; notifications?:boolean; sidebar?:boolean }
export function loadTuiConfig(env?:NodeJS.ProcessEnv):Promise<TuiConfig>   // ~/.config/argonaut/tui.jsonc, hot reload via watcher
```

## Module: tui-client (src/tui/client.ts)

```ts
export interface TuiClient {
  createSession(opts:{agent?:string; model?:string; parentId?:string}):Promise<SessionMeta>
  resumeSession(id:string):Promise<{meta:SessionMeta; messages:Message[]}>
  listSessions():Promise<SessionMeta[]>; archiveSession(id:string):Promise<void>; renameSession(id:string,title:string):Promise<void>; deleteSession(id:string):Promise<void>
  forkSession(id:string):Promise<SessionMeta>; exportSession(id:string, fmt:'markdown'|'json'):Promise<string>
  prompt(sessionId:string, text:string, images?:ImagePart[]):Promise<void>   // async; events on bus
  interrupt(sessionId:string):void; steer(sessionId:string, text:string):void; queueMessage(sessionId:string, text:string):void; queued(sessionId:string):string[]
  undo():Promise<string[]|null>; redo():Promise<string[]|null>; rewind(messageId:string, mode:'both'|'conversation'|'code'):Promise<void>
  compact(focus?:string):Promise<void>
  setModel(spec:string):void; setAgent(name:string):void; setMode(m:PermissionMode):void; setEffort(e:EffortLevel):void
  state():{ model:string; agent:string; mode:PermissionMode; sessionCost:number; contextUsedPct:number; tokens:Usage; gitBranch:string }
  replyPermission(requestId:string, reply:PermissionReply):void
  answerQuestion(callId:string, answer:QuestionAnswer):void
  readFile(p:string):Promise<string>; listFiles(q:string, limit?:number):Promise<string[]>   // for @mentions
  bus:EventBus; config:LoadedConfig; registry:ProviderRegistry
}
export interface QuestionRequest { header:string; text:string; options?:string[]; multi?:boolean }
export interface QuestionAnswer { selected:string[]; freeText?:string }
export function createLocalClient(opts:{cwd:string; sessionId?:string; continueLast?:boolean}):Promise<TuiClient>   // wires wave-1 core in-process
```

## Module: app (src/tui/app.ts)

```ts
export class App {
  constructor(client:TuiClient, term:RawTerm, caps:TermCaps, tui:TuiConfig)
  run():Promise<number>                        // exit code; owns frame loop, key dispatch, dialogs
  openDialog(d:Dialog):void; closeDialog():void
  pushComponent(c:Component):void
  toast(msg:string, kind?:'info'|'error'):void
}
```
Dispatch order: focused dialog → focused component → global keybinds → input editor.

## Module: runloop / stream (src/tui/runloop.ts, src/tui/stream.ts)

```ts
export class TuiRunLoop {                      // drives client.prompt; maps bus events to component updates
  constructor(client:TuiClient, app:App)
  submit(text:string, images?:ImagePart[]):Promise<void>
  cancel():void                                // Esc
}
export class StreamAccumulator {               // folds StreamDelta/message.part events into render-ready Message objects
  push(delta:StreamDelta|{part:Part; delta?:string}):void
  current():Message|null
}
```

## Module: markdown / highlight / diff / layout

```ts
// md/parser.ts
export type MdNode = {type:'paragraph'|'code'|'heading'|'list'|'quote'|'hr'|'table'; text?:string; lang?:string; children?:MdNode[]; depth?:number}
export class StreamingMdParser { push(chunk:string):MdNode[]; flush():MdNode[] }
// md/render.ts
export function renderMarkdown(nodes:MdNode[], width:number, theme:Theme):Array<Array<{text:string; style:Style}>>
// highlight.ts
export function highlight(code:string, lang:string, theme:Theme):Array<Array<{text:string; style:Style}>>   // pure-TS tokenizer for ~20 common langs, graceful fallback
// diff.ts
export interface DiffLine { kind:'add'|'del'|'ctx'|'hunk'; text:string; oldNo?:number; newNo?:number; words?:Array<{text:string;changed:boolean}> }
export function computeDiff(oldText:string, newText:string, opts:{split:boolean; width:number}):DiffLine[]
// layout.ts
export function wrapText(s:string, width:number):string[]                     // wide-char + ANSI-safe
export function stringWidth(s:string):number
```

## Components (src/tui/components/*.ts)

```ts
export class Timeline extends Component {      // virtualized; messages + toolcalls; 60fps scroll, scrollbars, mouse
  append(m:Message):void; update(m:Message):void; scrollToBottom():void; messages():Message[]
}
export class ThinkingBlock extends Component { toggle():void; visible:boolean }    // Alt+T
export class ToolCallView extends Component { collapsed:boolean; toggle():void }
export class StatusBar extends Component {     // model, agent, mode, tokens, context %, cost, git branch — from client.state()
}
export class Sidebar extends Component { setTodos(t:TodoItem[]):void; setFilesChanged(f:string[]):void; toggle():void }
export interface TodoItem { content:string; status:'pending'|'in_progress'|'completed'; activeForm?:string }
export class TabBar extends Component { add(t:{id:string;title:string}):void; activate(id:string):void }
export class ScrollBar extends Component {}
```

## Input editor (src/tui/input/*.ts)

```ts
export class Editor extends Component {        // multiline buffer; Shift/Ctrl/Alt+Enter, Ctrl+J, \-Enter insert newline
  value():string; setValue(s:string):void; clear():void
  onSubmit?:(text:string, images:ImagePart[])=>void
}
export class EmacsBindings { handle(e:KeyEvent, ed:Editor):boolean }   // Ctrl+A/E/K/U/W/Y
export class InputHistory { add(s:string):void; prev(cur:string):string|null; search(q:string):string[] /*Ctrl+R*/; stash(s:string):void; popStash():string|null /*Ctrl+S*/ }
export class MentionPopup extends Component { open(trigger:'@'|'/'|'!'):void; setItems(i:Array<{label:string;insert:string}>):void }
export function fuzzyFilter(q:string, items:string[], limit:number):string[]
export class ChipTray { addImage(img:ImagePart):number /*[Image #N]*/; collapsePaste(text:string):string /*[Pasted text #N +X lines] when >10 lines*/ }
```

## Dialogs (src/tui/dialogs/*.ts)

```ts
export class PermissionDialog implements Dialog {   // §3: once / always / reject-with-feedback
  constructor(req:PermissionRequest, onReply:(r:PermissionReply, feedback?:string)=>void)
}
export class QuestionDialog implements Dialog { constructor(req:QuestionRequest, cb:(a:QuestionAnswer)=>void) }   // free-text always allowed
export class ModelPickerDialog implements Dialog { constructor(models:ModelInfo[], recent:string[], cb:(spec:string)=>void) }
export class SessionListDialog implements Dialog { constructor(sessions:SessionMeta[], cb:(id:string|null)=>void) }  // search, archive, delete, rename, children indented
export class RewindDialog implements Dialog { constructor(messages:Message[], cb:(messageId:string, mode:'both'|'conversation'|'code'|'summarize-from'|'summarize-to')=>void) }
export class PaletteDialog implements Dialog {}    // Ctrl+P: all slash commands + actions, fuzzy
export class WhichKeyDialog implements Dialog {}   // '?' on empty input
```

## Slash commands (src/tui/commands/*.ts)

```ts
export interface SlashCommand { name:string; description:string; args?:string; run(args:string, ctx:SlashCtx):Promise<void>|void }
export interface SlashCtx { app:App; client:TuiClient; print(text:string):void }
export class SlashRegistry { register(c:SlashCommand):void; get(name:string):SlashCommand|undefined; list():SlashCommand[] }
```
Each commands module registers its set per §6 list; wave-3+ commands (`/mcp /plugins /hooks /share /loop`) register as stubs printing "available in wave 3".

## Instructions / agents / commands / skills upgrades (§9–11)

```ts
// instructions.ts (owned by instructions-v2) — adds:
export interface InstructionBundle { text:string; files:string[] }
export async function loadInstructions(opts:{cwd:string; config:LoadedConfig}):Promise<InstructionBundle>   // AGENTS.md→CLAUDE.md fallback, user→ancestors root→cwd, AGENTS.local.md, @path imports (4 hops), HTML comments stripped, config `instructions` incl. URLs (5s timeout)
// rules.ts
export interface ScopedRule { paths:string[]; body:string; file:string }
export async function loadRules(cwd:string):Promise<ScopedRule[]>          // .argonaut/rules/*.md with paths: frontmatter
export function rulesForPath(rules:ScopedRule[], relPath:string):string[]
// init.ts
export async function generateAgentsMd(cwd:string, client:Pick<TuiClient,'prompt'>):Promise<string>  // /init
// agents.ts (agents-v2) — adds markdown frontmatter loading:
export interface LoadedAgent extends AgentConfig { name:string; body?:string; source:'builtin'|'project'|'user' }
export async function loadAgents(cwd:string, config:LoadedConfig):Promise<LoadedAgent[]>  // nested → team/reviewer; builtins: build/plan/general/explore + hidden compaction/title/summary
// tools/subagent.ts
export const subagentTool:Tool; export const sendMessageTool:Tool    // §2/§10: child session via agent loop, depth 3, concurrency 20, background default, fork mode shares messages
// commands.ts (commands-v2) — adds $ARGUMENTS/$1/$name, !`cmd` expansion, @file inclusion; skills.ts (skills-v2) — adds when_to_use auto-invocation metadata, context:fork, .claude/skills + .opencode/skills compat readers
```

## Entry (src/tui/main.ts)

```ts
export async function openTui(opts:{cwd:string; sessionId?:string; continueLast?:boolean; model?:string; agent?:string; mode?:PermissionMode}):Promise<number>
```

## Exit test (owned by tui-exit-test)

`test/tui-exit.test.ts`: boots `openTui` on a VirtualTerm with the fake provider; asserts (1) TUI renders prompt within budget, (2) submitting a prompt streams a fake-provider reply into the timeline, (3) a scripted `edit` tool call triggers the PermissionDialog and approving it (choose `once`) applies the edit.

## Conventions for wave 2

- No runtime deps; ANSI emitted by renderer only. All colors through Theme. No color-only status (a11y): status glyphs paired with labels.
- Components never do I/O; they read from TuiClient/bus subscriptions.
- Every module: one source file (or its declared extra) + exactly one test file; tests offline via VirtualTerm + fake provider.
- Failing wave-1 test fixes must land in module 01/02 before dependent UI work merges.