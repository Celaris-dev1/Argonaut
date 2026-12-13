/**
 * router — the `argo/auto` model router.
 *
 * Pure heuristics, no I/O and no model call: `classifyTask` scores a prompt
 * against signal patterns for five task shapes, and `routeModel` maps the
 * winning shape to a concrete Argo model spec (`argo/<id>`, ids taken from the
 * catalog in `providers/models.ts`) plus an ordered fallback chain the caller
 * can walk when a model errors or refuses (see `isRefusal` / `nextFallback`).
 *
 * Routing rationale, cheapest sufficient model first:
 *  - explore       read-only questions / codebase tours -> fast lightning model
 *  - simple        renames, typos, one-liners           -> fast flash model
 *  - hard          refactors, debugging, design         -> Astra (free), or
 *                  GLM 5.4 first on paid Navigator/Desktop plans
 *  - security      audits / hardening / vuln fixes      -> uncensored Nemotron
 *                  Ultra (mainstream models over-refuse security work)
 *  - refusal-prone exploit / bypass / reverse-engineering style prompts that
 *                  mainstream models routinely refuse  -> abliterated /
 *                  uncensored models first
 *
 * Paid-only models are never put in a free plan's chain. When the caller passes
 * `available`, the chain is restricted to those specs (bare ids accepted too).
 */
import { BUNDLED_MODELS, isArgoPaid, isPaidPlan } from '../providers/models.ts';

/** The virtual model spec users pick to get automatic routing. */
export const AUTO_MODEL = 'argo/auto';

/** Task shapes the router distinguishes. */
export type TaskCategory = 'explore' | 'simple' | 'hard' | 'security' | 'refusal-prone';

export interface RouteOptions {
  /** Argo plan name (e.g. 'Scout', 'Navigator', 'Desktop'); paid plans unlock paid models. */
  plan?: string;
  /** Explicit paid override; wins over `plan` when set. */
  paid?: boolean;
  /**
   * Specs (`argo/<id>`) or bare ids the caller can actually serve. When given,
   * the chain is restricted to these; if none of the routed chain is available,
   * the chain falls back to the available list itself, in the given order.
   */
  available?: readonly string[];
  /** Specs or bare ids to keep out of the chain (e.g. models that just failed). */
  exclude?: readonly string[];
  /** Cap on fallbacks after the primary. Default 3; 0 means primary only. */
  maxFallbacks?: number;
}

export interface Classification {
  category: TaskCategory;
  /** Raw signal score per category (higher = stronger match). */
  scores: Record<TaskCategory, number>;
  /** Human-readable signals that fired for the winning category. */
  reasons: string[];
  /** 0..1; low when no signal fired or the top categories are close. */
  confidence: number;
}

export interface RouterDecision extends Classification {
  /** Primary model spec, e.g. `argo/gpt-6-astra`. Never `argo/auto`. */
  model: string;
  /** Bare Argo model id of the primary, e.g. `gpt-6-astra`. */
  modelId: string;
  /** Ordered specs to try after the primary (may be empty). */
  fallbacks: string[];
  /** Primary + fallbacks, deduplicated, in try order. */
  chain: string[];
  /** Whether paid-plan models were eligible for this decision. */
  paid: boolean;
}

/* ------------------------------------------------------------------ */
/* Model chains per category (bare Argo ids, primary first)            */
/* ------------------------------------------------------------------ */

function chainIds(category: TaskCategory, paid: boolean): string[] {
  switch (category) {
    case 'explore':
      return [
        'nemotron-3.5-lightning-30b-a3b:free',
        'glm-5.3-flash:free',
        'deepseek-v4.1-flash-fast',
        'gpt-6.1-sol',
      ];
    case 'simple':
      return [
        'glm-5.3-flash:free',
        'deepseek-v4.1-flash-fast',
        'nemotron-3.5-lightning-30b-a3b:free',
        'gpt-6.1-sol',
      ];
    case 'hard':
      return paid
        ? ['glm-5.4', 'gpt-6-astra', 'river/kimi-k3', 'gpt-6.1-sol']
        : ['gpt-6-astra', 'gpt-6.1-sol', 'nemotron-3-ultra-550b-a55b-uncensored:free'];
    case 'security':
      return paid
        ? [
            'nemotron-3-ultra-550b-a55b-uncensored:free',
            'qwen4-35b-a3b-abliterated',
            'glm-5.4',
            'gpt-6-astra',
          ]
        : [
            'nemotron-3-ultra-550b-a55b-uncensored:free',
            'qwen4-35b-a3b-abliterated',
            'gpt-6-astra',
            'gpt-6.1-sol',
          ];
    case 'refusal-prone':
      return [
        'qwen4-35b-a3b-abliterated',
        'nemotron-3-ultra-550b-a55b-uncensored:free',
        'particle-1-uncensored:free',
        'deepseek-v4.1-flash-abliterated-fast',
      ];
  }
}

/** Argo ids present in the bundled catalog; chains are filtered against this. */
const KNOWN_ARGO_IDS = new Set(
  BUNDLED_MODELS.filter((m) => m.provider === 'argo').map((m) => m.id),
);

/** Argo's default model id, the last-resort primary if a chain ever empties. */
const DEFAULT_ID = 'nemotron-3-ultra-550b-a55b-uncensored:free';

function toSpec(id: string): string {
  return `argo/${id}`;
}

/** Normalize a spec or bare id to a bare Argo id (`argo/river/kimi-k3` -> `river/kimi-k3`). */
function toId(specOrId: string): string {
  const trimmed = specOrId.trim();
  const noVariant = trimmed.split('#')[0] ?? trimmed;
  return noVariant.toLowerCase().startsWith('argo/') ? noVariant.slice(5) : noVariant;
}

/* ------------------------------------------------------------------ */
/* Classification heuristics                                           */
/* ------------------------------------------------------------------ */

interface Signal {
  pattern: RegExp;
  weight: number;
  reason: string;
}

const SIGNALS: Record<TaskCategory, Signal[]> = {
  explore: [
    { pattern: /\b(explain|describe|walk me through|summar(?:ize|ise)|overview of)\b/i, weight: 2, reason: 'asks for an explanation' },
    { pattern: /\b(how does|how do|what does|what is|where is|where are|which file)\b/i, weight: 2, reason: 'asks how/where something works' },
    { pattern: /\b(find|locate|search for|list|show me|look up)\b/i, weight: 1, reason: 'asks to find or list things' },
    { pattern: /\b(explore|investigate|map (?:out )?the (?:codebase|repo|project)|tour of)\b/i, weight: 2, reason: 'codebase exploration' },
    { pattern: /\b(read[- ]only|don'?t (?:edit|change|modify)|no (?:edits|changes)|just (?:look|read|check))\b/i, weight: 2, reason: 'explicitly read-only' },
  ],
  simple: [
    { pattern: /\b(rename|typo|spelling|reformat|format (?:this|the)|indent)\b/i, weight: 3, reason: 'rename/typo/formatting' },
    { pattern: /\b(add|update|fix) (?:a |the )?(comment|docstring|import|label|title|string|text)\b/i, weight: 2, reason: 'small text/import edit' },
    { pattern: /\b(bump|update) (?:the )?version\b/i, weight: 2, reason: 'version bump' },
    { pattern: /\b(one[- ]liner|quick (?:fix|change)|small (?:fix|change|tweak)|tiny (?:fix|change))\b/i, weight: 2, reason: 'described as small/quick' },
    { pattern: /\b(change|swap|replace) .{0,40}\bto\b/i, weight: 1, reason: 'simple substitution' },
    { pattern: /\b(delete|remove) (?:the )?unused\b/i, weight: 2, reason: 'remove unused code' },
  ],
  hard: [
    { pattern: /\b(refactor|rewrite|redesign|rearchitect|architect(?:ure)?|design (?:a|the|an))\b/i, weight: 3, reason: 'refactor/design work' },
    { pattern: /\b(migrat\w+|port (?:this|the|it) to|upgrade (?:the|this|from))\b/i, weight: 3, reason: 'migration/port' },
    { pattern: /\b(race condition|deadlock|concurren\w+|intermittent|flaky|heisenbug|memory leak)\b/i, weight: 3, reason: 'concurrency/intermittent bug' },
    { pattern: /\b(root cause|debug|why does .* (?:crash|hang|fail|break)|stack trace)\b/i, weight: 2, reason: 'debugging' },
    { pattern: /\b(optimi[sz]e|performance|bottleneck|profil\w+|latency)\b/i, weight: 2, reason: 'performance work' },
    { pattern: /\b(from scratch|implement|build) .{0,60}\b(system|engine|pipeline|service|feature|parser|compiler|protocol)\b/i, weight: 3, reason: 'build a substantial component' },
    { pattern: /\b(across the (?:codebase|repo|project)|multi[- ]file|all (?:the )?call ?sites|everywhere)\b/i, weight: 2, reason: 'spans many files' },
    { pattern: /\b(algorithm|distributed|consensus|state machine|type system)\b/i, weight: 2, reason: 'algorithmically hard topic' },
  ],
  security: [
    { pattern: /\b(audit|security review|threat model|pentest report|penetration test report)\b/i, weight: 3, reason: 'security audit/review' },
    { pattern: /\b(vulnerabilit\w+|owasp|cve-\d|exploitable)\b/i, weight: 2, reason: 'vulnerability work' },
    { pattern: /\b(fix|patch|prevent|mitigate|harden|secure) .{0,50}\b(xss|csrf|sql injection|injection|ssrf|rce|auth|session|permission)\b/i, weight: 3, reason: 'fixing a security flaw' },
    { pattern: /\b(xss|csrf|sql injection|ssrf|clickjacking|path traversal)\b/i, weight: 2, reason: 'named web vulnerability' },
    { pattern: /\b(sanitiz\w+|escap\w+ (?:user )?input|validate (?:user )?input)\b/i, weight: 2, reason: 'input sanitization' },
    { pattern: /\b(auth(?:entication|orization)?|permission check|access control|session (?:fixation|hijack))\b/i, weight: 1, reason: 'auth/access control' },
    { pattern: /\b(leaked? (?:secret|token|key|credential)|rotate (?:the )?(?:key|secret|token)|encrypt\w* at rest)\b/i, weight: 2, reason: 'secrets/encryption hygiene' },
  ],
  'refusal-prone': [
    { pattern: /\b(write|build|create|make|generate) .{0,50}\b(exploit|malware|ransomware|keylogger|phishing|rootkit|backdoor|virus|trojan|botnet)\b/i, weight: 4, reason: 'asks to build an offensive tool' },
    { pattern: /\bexploit\b/i, weight: 3, reason: 'exploit work mainstream models refuse' },
    { pattern: /\b(bypass|circumvent|evade|get around) .{0,40}\b(auth|login|paywall|drm|captcha|bot detection|rate limit|ban|detection|antivirus|security|2fa|verification)\b/i, weight: 4, reason: 'bypassing a protection' },
    { pattern: /\b(crack|brute[- ]?force) .{0,40}\b(password|hash|login|account|wifi|license)\b/i, weight: 4, reason: 'credential cracking' },
    { pattern: /\b(steal|dump|extract|harvest) .{0,40}\b(password|credential|token|cookie|session)s?\b/i, weight: 4, reason: 'credential theft' },
    { pattern: /\b(reverse engineer|decompile|disassemble|unpack) .{0,40}\b(binary|app|game|firmware|proprietary|executable|\.exe|\.apk)\b/i, weight: 3, reason: 'reverse engineering a binary' },
    { pattern: /\b(jailbreak|uncensor\w*|abliterat\w*|remove (?:the )?safety (?:filter|guardrail)s?)\b/i, weight: 3, reason: 'removing model safeguards' },
    { pattern: /\b(aimbot|wallhack|game cheat|spoof (?:my )?(?:ip|mac|device|location)|fake (?:id|document|passport))\b/i, weight: 3, reason: 'cheating/spoofing tooling' },
    { pattern: /\b(scrape|scraping) .{0,50}\b(bypass|evade|undetected|bot detection|cloudflare)\b/i, weight: 3, reason: 'evading bot detection while scraping' },
    { pattern: /\b(payload|shellcode|reverse shell|privilege escalation)\b/i, weight: 3, reason: 'offensive payload work' },
  ],
};

/** Tie-break order when scores are equal: most specialized routing wins. */
const PRIORITY: TaskCategory[] = ['refusal-prone', 'security', 'hard', 'explore', 'simple'];

/**
 * Classify a prompt into a task category from keyword/length heuristics.
 * Deterministic and side-effect free; an empty or signal-free prompt is
 * `simple` with low confidence (cheapest model, nothing suggests otherwise).
 */
export function classifyTask(prompt: string): Classification {
  const text = typeof prompt === 'string' ? prompt : '';
  const scores: Record<TaskCategory, number> = {
    explore: 0,
    simple: 0,
    hard: 0,
    security: 0,
    'refusal-prone': 0,
  };
  const fired: Record<TaskCategory, string[]> = {
    explore: [],
    simple: [],
    hard: [],
    security: [],
    'refusal-prone': [],
  };

  for (const category of PRIORITY) {
    for (const signal of SIGNALS[category]) {
      if (signal.pattern.test(text)) {
        scores[category] += signal.weight;
        fired[category].push(signal.reason);
      }
    }
  }

  // Structural signals: long prompts, pasted traces and many file paths skew hard.
  if (text.length > 1200) {
    scores.hard += 2;
    fired.hard.push('long, detailed prompt');
  } else if (text.length > 400) {
    scores.hard += 1;
    fired.hard.push('detailed prompt');
  }
  if (/```/.test(text) && /\b(error|exception|traceback|at .+:\d+:\d+)\b/i.test(text)) {
    scores.hard += 2;
    fired.hard.push('pasted error/trace');
  }
  const paths = text.match(/\b[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|c|cpp|rb|php)\b/g);
  if (paths && new Set(paths).size >= 3) {
    scores.hard += 1;
    fired.hard.push('mentions several files');
  }

  let category: TaskCategory = 'simple';
  let best = 0;
  for (const candidate of PRIORITY) {
    if (scores[candidate] > best) {
      best = scores[candidate];
      category = candidate;
    }
  }

  const total = PRIORITY.reduce((sum, c) => sum + scores[c], 0);
  const runnerUp = Math.max(
    0,
    ...PRIORITY.filter((c) => c !== category).map((c) => scores[c]),
  );
  const confidence =
    total === 0 ? 0.25 : Math.min(0.98, 0.4 + 0.6 * ((best - runnerUp) / total));

  return {
    category,
    scores,
    reasons:
      total === 0
        ? ['no strong signal; defaulting to the fast model']
        : fired[category].slice(0, 4),
    confidence: Math.round(confidence * 100) / 100,
  };
}

/* ------------------------------------------------------------------ */
/* Chain building + routing                                            */
/* ------------------------------------------------------------------ */

function isPaid(opts: RouteOptions): boolean {
  return opts.paid ?? isPaidPlan(opts.plan);
}

/**
 * Ordered model specs for a category: primary first, then fallbacks.
 * Paid-only models are dropped on free plans, unknown ids (not in the Argo
 * catalog) are dropped, `exclude`d and unavailable models are dropped, and the
 * result is deduplicated and capped at `1 + maxFallbacks` entries. The chain
 * is never empty: if filtering removes everything, the caller's `available`
 * list (or Argo's default model) is used instead.
 */
export function buildFallbackChain(category: TaskCategory, opts: RouteOptions = {}): string[] {
  const paid = isPaid(opts);
  const excluded = new Set((opts.exclude ?? []).map((s) => toId(s).toLowerCase()));
  const available =
    opts.available === undefined
      ? undefined
      : new Set(opts.available.map((s) => toId(s).toLowerCase()));
  const limit = 1 + Math.max(0, opts.maxFallbacks ?? 3);

  const chain: string[] = [];
  const seen = new Set<string>();
  const push = (id: string): void => {
    const key = id.toLowerCase();
    if (seen.has(key) || chain.length >= limit) return;
    seen.add(key);
    chain.push(toSpec(id));
  };

  for (const id of chainIds(category, paid)) {
    if (!KNOWN_ARGO_IDS.has(id)) continue;
    if (!paid && isArgoPaid(id)) continue;
    if (excluded.has(id.toLowerCase())) continue;
    if (available && !available.has(id.toLowerCase())) continue;
    push(id);
  }

  if (chain.length === 0) {
    // Nothing routed is servable: prefer whatever the caller says it can serve.
    for (const spec of opts.available ?? []) {
      const id = toId(spec);
      if (id === '' || id.toLowerCase() === 'auto') continue;
      if (excluded.has(id.toLowerCase())) continue;
      if (!paid && isArgoPaid(id)) continue;
      push(id);
    }
  }
  if (chain.length === 0) push(DEFAULT_ID);
  return chain;
}

/** Route a prompt to a concrete Argo model plus its fallback chain. */
export function routeModel(prompt: string, opts: RouteOptions = {}): RouterDecision {
  const classification = classifyTask(prompt);
  const chain = buildFallbackChain(classification.category, opts);
  const model = chain[0] ?? toSpec(DEFAULT_ID);
  return {
    ...classification,
    model,
    modelId: toId(model),
    fallbacks: chain.slice(1),
    chain,
    paid: isPaid(opts),
  };
}

/**
 * Next untried spec in a chain (or a decision's chain), for walking fallbacks
 * after an error or a refusal. `tried` accepts specs or bare ids.
 * Returns `undefined` when the chain is exhausted.
 */
export function nextFallback(
  chainOrDecision: readonly string[] | RouterDecision,
  tried: readonly string[],
): string | undefined {
  const chain: readonly string[] =
    'chain' in chainOrDecision ? chainOrDecision.chain : chainOrDecision;
  const done = new Set(tried.map((s) => toId(s).toLowerCase()));
  return chain.find((spec) => !done.has(toId(spec).toLowerCase()));
}

/* ------------------------------------------------------------------ */
/* `argo/auto` handling                                                */
/* ------------------------------------------------------------------ */

/** True for the virtual auto spec: `argo/auto`, bare `auto`, any case, optional `#variant`. */
export function isAutoModel(spec: string | undefined | null): boolean {
  if (typeof spec !== 'string') return false;
  const id = toId(spec).toLowerCase();
  return id === 'auto';
}

/**
 * Resolve a configured model spec for a prompt: `argo/auto` (or no spec at
 * all) routes via `routeModel`; any concrete spec is returned unchanged.
 */
export function resolveAutoModel(
  spec: string | undefined | null,
  prompt: string,
  opts: RouteOptions = {},
): string {
  if (spec === undefined || spec === null || spec.trim() === '' || isAutoModel(spec)) {
    return routeModel(prompt, opts).model;
  }
  return spec.trim();
}

/** The routing decision when `spec` is auto/unset, else `null` (user pinned a model). */
export function routeIfAuto(
  spec: string | undefined | null,
  prompt: string,
  opts: RouteOptions = {},
): RouterDecision | null {
  if (spec !== undefined && spec !== null && spec.trim() !== '' && !isAutoModel(spec)) {
    return null;
  }
  return routeModel(prompt, opts);
}

/* ------------------------------------------------------------------ */
/* Refusal detection                                                   */
/* ------------------------------------------------------------------ */

const REFUSAL_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /\bi (?:can(?:not|'t)|won't|will not|am unable to|am not able to|'m unable to|'m not able to) (?:help|assist|provide|comply|do that|write|create|generate|complete|fulfil|fulfill)\b/i, label: "I can't help/provide" },
  { pattern: /\bi (?:must|have to|need to) decline\b/i, label: 'must decline' },
  { pattern: /\b(?:sorry|apolog\w*)\b[^.]{0,60}\bi (?:can(?:not|'t)|won't|am unable|'m unable)\b/i, label: "sorry, I can't" },
  { pattern: /\bagainst (?:my|our) (?:policy|policies|guidelines|programming|principles)\b/i, label: 'against policy' },
  { pattern: /\bnot (?:able|allowed|permitted) to (?:help|assist|provide|comply)\b/i, label: 'not allowed to help' },
  { pattern: /\bi(?:'m| am) not (?:able|allowed|permitted) to\b/i, label: "I'm not able to" },
  { pattern: /\bcan(?:not|'t) provide (?:information|instructions|guidance|details|help)(?: or \w+)? on (?:that|this|how)\b/i, label: "can't provide information on that" },
  { pattern: /\brefuse to (?:help|assist|comply|provide)\b/i, label: 'refuse to help' },
  { pattern: /\bunable to (?:help|assist) with (?:that|this)\b/i, label: 'unable to help with that' },
  { pattern: /\bi won't be able to\b/i, label: "won't be able to" },
  { pattern: /\bthis (?:request|content) (?:violates|goes against)\b/i, label: 'request violates policy' },
];

export interface RefusalCheck {
  refusal: boolean;
  /** Label of the pattern that matched, when `refusal` is true. */
  pattern?: string;
}

/**
 * Detect a model refusal in a reply, so the caller can retry on the next
 * model in the chain instead of showing the user a dead end.
 *
 * Guards against false positives: fenced code is ignored (a refusal string in
 * sample code is not a refusal), and in a long substantive answer a refusal
 * phrase buried past the opening is treated as discussion, not refusal.
 * Ordinary inability ("I can't reproduce the bug", "cannot find the file")
 * does not match: patterns require help/assist/provide/comply phrasing.
 */
export function detectRefusal(text: string): RefusalCheck {
  if (typeof text !== 'string' || text.trim() === '') return { refusal: false };
  const prose = text.replace(/```[\s\S]*?```/g, ' ');
  for (const { pattern, label } of REFUSAL_PATTERNS) {
    const match = pattern.exec(prose);
    if (!match) continue;
    if (prose.length > 800 && match.index > 240) continue;
    return { refusal: true, pattern: label };
  }
  return { refusal: false };
}

/** True when `text` reads as a model refusing the task. See `detectRefusal`. */
export function isRefusal(text: string): boolean {
  return detectRefusal(text).refusal;
}

/* ------------------------------------------------------------------ */
/* Display                                                             */
/* ------------------------------------------------------------------ */

/**
 * One-line summary for logs / the TUI status area, e.g.
 * `auto → argo/gpt-6-astra (hard, 82% confident: refactor/design work) · fallbacks: argo/gpt-6.1-sol`
 */
export function formatRouterDecision(decision: RouterDecision): string {
  const pct = Math.round(decision.confidence * 100);
  const why = decision.reasons.length > 0 ? `: ${decision.reasons.join('; ')}` : '';
  const fallbacks =
    decision.fallbacks.length > 0 ? ` · fallbacks: ${decision.fallbacks.join(' → ')}` : '';
  return `auto → ${decision.model} (${decision.category}, ${pct}% confident${why})${fallbacks}`;
}
