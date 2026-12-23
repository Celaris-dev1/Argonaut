/**
 * statusbar — the single-line status bar (§6).
 *
 * Shows: model, agent, permission mode, token usage, context-window
 * percentage, session cost and git branch, all read from `client.state()`.
 *
 * Accessibility (§21): every segment is a *labelled* value — `model: …`,
 * `mode: …`, `ctx: …` — so the bar is fully readable without colour. Glyphs
 * (mode badge, context bar) are always paired with a text label and never
 * carry meaning on their own. The component emits no ANSI: it only writes
 * cells, so the renderer stays the single source of escape sequences.
 *
 * Structural typing note: the interfaces below mirror the wave-2 contract
 * (ui-core Component/RenderCtx, term-buffer Style, theme Theme, TuiClient
 * state) so this module compiles and tests in isolation while remaining
 * drop-in compatible with the real shared types.
 */

/* ------------------------------------------------------------------ */
/* Structural types (contract-compatible)                              */
/* ------------------------------------------------------------------ */

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  inverse?: boolean;
  link?: string;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Theme {
  name: string;
  mode: 'dark' | 'light' | 'high-contrast';
  colors: Record<string, string>;
}

/** Minimal surface of CellBuffer used by the status bar. */
export interface StatusBuffer {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface RenderCtx {
  buf: StatusBuffer;
  theme: Theme;
  focused: boolean;
  now: number;
}

/** Minimal Component surface this bar satisfies (see ui-core contract). */
export interface ComponentLike {
  rect: Rect;
  visible: boolean;
  render(ctx: RenderCtx): void;
  onKey?(e: { key: string; mods?: string[] }): boolean | 'bubble';
  onMouse?(e: { kind: string; x: number; y: number; button: number }): boolean;
  invalidate(): void;
}

export type PermissionMode = 'ask' | 'accept-edits' | 'plan' | 'dont-ask' | 'yolo';

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** The slice of `TuiClient.state()` the status bar renders. */
export interface StatusState {
  model: string;
  agent: string;
  mode: PermissionMode;
  sessionCost: number;
  contextUsedPct: number;
  tokens: Usage;
  gitBranch: string;
}

export interface StatusClient {
  state(): StatusState;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** Segment separator. A box-drawing bar, padded, so segments stay legible. */
const SEP = ' \u2502 ';

const ELLIPSIS = '\u2026';

/** Context bar width in cells (excluding the brackets). */
const CTX_BAR_WIDTH = 8;

/**
 * Segment identifiers, in display order. Priority is implicit in the order of
 * `SEGMENT_PRIORITY` below: lower numbers survive narrowing longer.
 */
export type SegmentId = 'model' | 'agent' | 'mode' | 'ctx' | 'tokens' | 'cost' | 'branch';

const SEGMENT_PRIORITY: Record<SegmentId, number> = {
  model: 0,
  agent: 1,
  mode: 2,
  ctx: 3,
  tokens: 4,
  cost: 5,
  branch: 6,
};

export type Tone = 'normal' | 'muted' | 'accent' | 'warn' | 'error' | 'success';

export interface StatusSegment {
  id: SegmentId;
  /** Human-readable label, always present (a11y: never colour-only). */
  label: string;
  /** Raw value, unformatted. */
  value: string;
  /** Rendered `label: value` text. */
  text: string;
  priority: number;
  tone: Tone;
}

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */

function groupThousands(n: number): string {
  const s = String(Math.round(Math.abs(n)));
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ',';
    out += s[i];
  }
  return (n < 0 ? '-' : '') + out;
}

function trimFixed(x: number): string {
  const s = x.toFixed(1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

/**
 * Compact token count: `999`, `1.2k`, `3.4M`, `1.1B`.
 * Non-finite or negative input renders as `0`.
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  const v = Math.round(n);
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const x = v / 1000;
    if (x >= 999.95) return '1M';
    return `${trimFixed(x)}k`;
  }
  if (v < 1_000_000_000) {
    const x = v / 1_000_000;
    if (x >= 999.95) return '1B';
    return `${trimFixed(x)}M`;
  }
  return `${trimFixed(v / 1_000_000_000)}B`;
}

/** USD amount: `$0.00`, `$0.0042`, `$1.23`, `$1,234`. */
export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1000) return `$${usd.toFixed(2)}`;
  return `$${groupThousands(usd)}`;
}

/** Clamp a percentage into 0..100; non-finite becomes 0. */
export function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}

/** `[####----]` — a text bar, readable without colour. */
export function contextBar(pct: number, width = CTX_BAR_WIDTH): string {
  const w = Math.max(0, Math.floor(width));
  const clamped = clampPct(pct);
  const filled = Math.round((clamped / 100) * w);
  return `[${'#'.repeat(filled)}${'-'.repeat(Math.max(0, w - filled))}]`;
}

/** Rounded integer percentage, clamped to 0..100. */
export function formatPct(pct: number): string {
  return `${Math.round(clampPct(pct))}%`;
}

/** Tone for the context segment: warn near the limit, error when full. */
export function contextTone(pct: number): Tone {
  const p = clampPct(pct);
  if (p >= 95) return 'error';
  if (p >= 80) return 'warn';
  return 'normal';
}

const MODE_GLYPHS: Record<PermissionMode, string> = {
  ask: '?',
  'accept-edits': '\u270E', // ✎
  plan: '\u25A4', // ▤
  'dont-ask': '!',
  yolo: '\u26A1', // ⚡
};

/** Mode badge glyph. Always rendered next to the literal mode name. */
export function modeGlyph(mode: PermissionMode): string {
  return MODE_GLYPHS[mode] ?? '?';
}

function truncate(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max === 1) return ELLIPSIS;
  return s.slice(0, max - 1) + ELLIPSIS;
}

function orNone(v: string | undefined): string {
  const s = (v ?? '').trim();
  return s === '' ? '(none)' : s;
}

/* ------------------------------------------------------------------ */
/* Segment construction                                                */
/* ------------------------------------------------------------------ */

function seg(id: SegmentId, label: string, value: string, tone: Tone = 'normal'): StatusSegment {
  return {
    id,
    label,
    value,
    text: `${label}: ${value}`,
    priority: SEGMENT_PRIORITY[id],
    tone,
  };
}

/**
 * Build the ordered segment list for a state snapshot.
 *
 * Order is stable (model, agent, mode, ctx, tokens, cost, branch) so the bar
 * does not jump around as values change.
 */
export function buildSegments(state: StatusState): StatusSegment[] {
  const tokens = state.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const pct = clampPct(state.contextUsedPct);
  return [
    seg('model', 'model', orNone(prettyModel(state.model))),
    seg('agent', 'agent', orNone(state.agent)),
    seg('mode', 'mode', `${modeGlyph(state.mode)} ${state.mode}`, 'accent'),
    seg('ctx', 'ctx', `${contextBar(pct)} ${formatPct(pct)}`, contextTone(pct)),
    seg('tokens', 'tokens', `in ${formatTokens(tokens.input)} out ${formatTokens(tokens.output)}`, 'muted'),
    seg('cost', 'cost', formatCost(state.sessionCost), 'muted'),
    seg('branch', 'branch', orNone(state.gitBranch), 'muted'),
  ];
}

/**
 * Friendly names for Argo's hosted models, so the bar reads "Nemotron 3 Ultra (free)" rather than
 * "argo/nemotron-3-ultra-550b-a55b-uncensored:free". Other providers show their id unchanged.
 */
const ARGO_NAMES: Record<string, string> = {
  'nemotron-3-ultra-550b-a55b-uncensored': 'Nemotron 3 Ultra Uncensored',
  'nemotron-3.5-lightning-30b-a3b': 'Nemotron 3.5 Lightning',
  'laguna-xs-2.1': 'Laguna XS 2.1',
  'mistral-large-4-1t-a52b': 'Mistral Large 4',
  'glm-5.3-flash': 'GLM 5.3 Flash',
  'glm-5.3': 'GLM 5.3',
  'particle-1-uncensored': 'Particle 1 Uncensored',
  'nemotron-3-ultra': 'Nemotron 3 Ultra',
  'nemotron-3.5-lightning': 'Nemotron 3.5 Lightning',
  'inkling-2-small': 'Inkling 2 Small',
  'minimax-m3.1-flash': 'MiniMax M3.1 Flash',
  'step-5-preview': 'Step 5 Preview',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'kimi-k3.1-pro': 'Kimi K3.1 Pro',
  'kimi-k3': 'Kimi K3',
  'qwen3.8-27b': 'Qwen 3.8 27B',
  'qwen4-35b-a3b-abliterated': 'Qwen4 35B Abliterated',
  'mistral-5-nano-abliterated': 'Mistral 5 Nano Abliterated',
  'deepseek-v4.1-flash-fast': 'DeepSeek V4.1 Flash Fast',
  'deepseek-v4.1-flash-abliterated-fast': 'DeepSeek V4.1 Flash Abliterated',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
  'gpt-6-astra': 'GPT-6.3 Astra',
  'glm-5.4': 'GLM 5.4',
  'aethos-symbiosis-v2': 'Symbiosis v2',
  'aethos-palamedes': 'Palamedes',
  'aethos-cerberus': 'Cerberus',
  'daisanome-v1': 'Daisanome v1',
};

export function prettyModel(spec: string): string {
  if (!spec || !spec.startsWith('argo/')) return spec;
  let id = spec.slice(5);
  const free = id.endsWith(':free');
  id = id.replace(/:free$/, '');
  const via = id.startsWith('nim/') ? ' · NVIDIA' : id.startsWith('river/') ? ' · River' : '';
  id = id.replace(/^(nim|river)\//, '');
  return (ARGO_NAMES[id] ?? id) + via + (free ? ' (free)' : '');
}

/** Total rendered width of a segment list, separators included. */
export function segmentsWidth(segs: StatusSegment[]): number {
  if (segs.length === 0) return 0;
  return segs.reduce((a, s) => a + s.text.length, 0) + (segs.length - 1) * SEP.length;
}

/**
 * Fit segments into `width` cells.
 *
 * Lowest-priority segments are dropped first (branch, cost, tokens, ctx, mode,
 * agent) so the model name — the most important datum — survives longest. If a
 * single segment still overflows it is truncated with an ellipsis.
 */
export function fitSegments(segs: StatusSegment[], width: number): StatusSegment[] {
  const list = segs.slice();
  if (width <= 0) return [];
  while (list.length > 1 && segmentsWidth(list) > width) {
    let drop = 0;
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.priority > list[drop]!.priority) drop = i;
    }
    list.splice(drop, 1);
  }
  if (list.length === 1 && segmentsWidth(list) > width) {
    const only = list[0]!;
    return [{ ...only, text: truncate(only.text, width) }];
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* StatusBar                                                           */
/* ------------------------------------------------------------------ */

function colorFor(tone: Tone, theme: Theme): string | undefined {
  const c = theme.colors;
  switch (tone) {
    case 'muted':
      return c['muted'] ?? c['fg'];
    case 'accent':
      return c['accent'] ?? c['fg'];
    case 'warn':
      return c['warn'] ?? c['fg'];
    case 'error':
      return c['error'] ?? c['fg'];
    case 'success':
      return c['success'] ?? c['fg'];
    default:
      return c['fg'];
  }
}

/**
 * The status bar.
 *
 * Reads `client.state()` on every render (it is a cheap in-memory snapshot, no
 * I/O). Rendering is clipped to `rect`; the bar is one row tall.
 */
export class StatusBar implements ComponentLike {
  rect: Rect = { x: 0, y: 0, w: 80, h: 1 };
  visible = true;

  /** Optional click handler: fires with the segment id under the cursor. */
  onSegmentClick?: (id: SegmentId) => void;

  private client: StatusClient;
  private dirty = true;
  /** Hit map from the last render: [startX, endX, id]. */
  private hits: Array<[number, number, SegmentId]> = [];
  /** Last rendered segments, exposed for tests and tooltips. */
  private lastSegments: StatusSegment[] = [];

  constructor(client: StatusClient) {
    this.client = client;
  }

  /** Swap the state source (e.g. after switching sessions). */
  setClient(client: StatusClient): void {
    this.client = client;
    this.invalidate();
  }

  invalidate(): void {
    this.dirty = true;
  }

  needsRender(): boolean {
    return this.dirty;
  }

  /** Segments as rendered last frame (empty before the first render). */
  segments(): StatusSegment[] {
    return this.lastSegments.map((s) => ({ ...s }));
  }

  /** The plain text of the bar as rendered last frame. */
  text(): string {
    return this.lastSegments.map((s) => s.text).join(SEP);
  }

  private readState(): StatusState | null {
    try {
      const s = this.client.state();
      if (!s || typeof s !== 'object') return null;
      return s;
    } catch {
      return null;
    }
  }

  render(ctx: RenderCtx): void {
    this.dirty = false;
    this.hits = [];
    this.lastSegments = [];

    const { buf, theme } = ctx;
    const { x, y, w, h } = this.rect;
    if (!this.visible || w <= 0 || h <= 0) return;

    const bg: string | undefined = undefined;
    const base: Style = bg === undefined ? {} : { bg };
    buf.fill(x, y, w, 1, ' ', base);

    const state = this.readState();
    const segs: StatusSegment[] = state
      ? buildSegments(state)
      : [
          {
            id: 'model',
            label: 'status',
            value: 'unavailable',
            text: 'status: unavailable',
            priority: 0,
            tone: 'error',
          },
        ];

    const fitted = fitSegments(segs, w);
    this.lastSegments = fitted;

    const sepStyle: Style = { fg: theme.colors['border'] ?? theme.colors['muted'], bg };
    let cx = x;
    for (let i = 0; i < fitted.length; i++) {
      const s = fitted[i]!;
      if (i > 0) {
        if (cx + SEP.length > x + w) break;
        buf.text(cx, y, SEP, sepStyle);
        cx += SEP.length;
      }
      const room = x + w - cx;
      if (room <= 0) break;
      const text = s.text.length > room ? truncate(s.text, room) : s.text;
      const style: Style = { fg: colorFor(s.tone, theme), bg };
      buf.text(cx, y, text, style);
      this.hits.push([cx, cx + text.length - 1, s.id]);
      cx += text.length;
    }
  }

  onMouse(e: { kind: string; x: number; y: number; button: number }): boolean {
    if (e.kind !== 'down') return false;
    if (e.y !== this.rect.y) return false;
    for (const [x0, x1, id] of this.hits) {
      if (e.x >= x0 && e.x <= x1) {
        this.onSegmentClick?.(id);
        return true;
      }
    }
    return false;
  }
}
