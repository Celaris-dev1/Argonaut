// message: a single timeline entry — role styling, markdown body, attachment
// chips and a per-message cost/usage footer (§6).
//
// Structural typing note: the interfaces below mirror the wave-2 contract
// (ui-core Component/RenderCtx, term-buffer Style, theme Theme, core-types
// Message/Part) so this module compiles and tests in isolation while staying
// drop-in compatible with the real shared types. No I/O happens here: the
// component renders whatever Message it is handed.

import { parseMarkdown, type MdNode } from '../md/parser.ts';

/* ------------------------------------------------------------------ */
/* Structural contract types                                           */
/* ------------------------------------------------------------------ */

export type KeyMod = 'ctrl' | 'alt' | 'shift';

export interface KeyEvent {
  key: string;
  char?: string;
  mods: KeyMod[];
  raw?: string;
}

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

export interface BufferLike {
  set(x: number, y: number, ch: string, style?: Style): void;
  fill(x: number, y: number, w: number, h: number, ch: string, style?: Style): void;
  text(x: number, y: number, s: string, style?: Style): void;
  clear(style?: Style): void;
}

export interface RenderCtx {
  buf: BufferLike;
  theme: Theme;
  focused: boolean;
  now: number;
}

export interface ComponentLike {
  rect: Rect;
  visible: boolean;
  render(ctx: RenderCtx): void;
  onKey?(e: KeyEvent): boolean | 'bubble';
  invalidate(): void;
}

/* ------------------------------------------------------------------ */
/* Message data (subset of core-types)                                 */
/* ------------------------------------------------------------------ */

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ReasoningPart {
  type: 'reasoning';
  text: string;
  effort?: string;
}

export interface ToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  output: { text: string };
  isError?: boolean;
}

export interface FilePart {
  type: 'file';
  path: string;
  mime: string;
}

export interface ImagePart {
  type: 'image';
  mime: string;
}

export interface PatchPart {
  type: 'patch';
  patchText: string;
}

export type Part =
  | TextPart
  | ReasoningPart
  | ToolCallPart
  | ToolResultPart
  | FilePart
  | ImagePart
  | PatchPart;

export interface Message {
  id: string;
  sessionId: string;
  role: Role;
  parts: Part[];
  createdAt: number;
  usage?: Usage;
  costUsd?: number;
  model?: string;
  agent?: string;
  parentMessageId?: string;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Display width of a string, counting wide CJK/emoji as 2 columns. */
export function stringWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

/** Truncate to a display width, appending an ellipsis when clipped. */
export function truncate(s: string, max: number): string {
  if (max <= 0) return '';
  if (stringWidth(s) <= max) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = stringWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/** Word-wrap plain text to `width` columns, hard-breaking over-long words. */
export function wrapPlain(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const rawLine of s.split('\n')) {
    if (rawLine === '') {
      out.push('');
      continue;
    }
    let line = '';
    let lineW = 0;
    for (const word of rawLine.split(/(\s+)/)) {
      if (word === '') continue;
      const wordW = stringWidth(word);
      if (lineW > 0 && lineW + wordW > w) {
        out.push(line.trimEnd());
        line = '';
        lineW = 0;
        if (/^\s+$/.test(word)) continue;
      }
      if (wordW > w) {
        // hard break a very long token
        for (const ch of word) {
          const cw = stringWidth(ch);
          if (lineW + cw > w) {
            out.push(line);
            line = '';
            lineW = 0;
          }
          line += ch;
          lineW += cw;
        }
        continue;
      }
      line += word;
      lineW += wordW;
    }
    out.push(line.trimEnd());
  }
  return out.length ? out : [''];
}

/** Format a USD amount compactly, e.g. 0.0031 -> "$0.0031". */
export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.0000';
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

/** Compact token count: 1234 -> "1.2k". */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Role glyph + label. Glyph is always paired with a label (a11y). */
export function roleBadge(role: Role): { glyph: string; label: string } {
  switch (role) {
    case 'user':
      return { glyph: '❯', label: 'you' };
    case 'assistant':
      return { glyph: '●', label: 'assistant' };
    case 'tool':
      return { glyph: '⚙', label: 'tool' };
    case 'system':
    default:
      return { glyph: 'ℹ', label: 'system' };
  }
}

/** Theme color slot for a role. */
export function roleColor(role: Role): string {
  switch (role) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'tool':
      return 'tool';
    case 'system':
    default:
      return 'muted';
  }
}

/** Human label for an attachment chip. */
export function attachmentLabel(part: FilePart | ImagePart, index: number): string {
  if (part.type === 'image') return `[Image #${index}]`;
  const name = part.path.split(/[\\/]/).pop() ?? part.path;
  return `[File ${name}]`;
}

/* ------------------------------------------------------------------ */
/* Markdown -> styled lines                                            */
/* ------------------------------------------------------------------ */

export interface StyledLine {
  text: string;
  style: Style;
}

function inlineStyle(theme: Theme, base: Style): Style {
  return base;
}

/**
 * Render markdown nodes to wrapped, styled lines. Deliberately small: the
 * full md/render pipeline is owned elsewhere; this keeps the component
 * self-contained and deterministic while honouring the same MdNode shape.
 */
export function renderBody(nodes: MdNode[], width: number, theme: Theme): StyledLine[] {
  const out: StyledLine[] = [];
  const w = Math.max(1, width);
  const fg = theme.colors['fg'] ?? '#ffffff';
  const muted = theme.colors['muted'] ?? fg;
  const accent = theme.colors['accent'] ?? fg;
  const codeBg = theme.colors['codeBg'] ?? theme.colors['bg'];

  const pushWrapped = (text: string, style: Style) => {
    for (const line of wrapPlain(text, w)) out.push({ text: line, style });
  };

  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        const depth = node.depth ?? 1;
        const style: Style = { fg: accent, bold: true };
        const prefix = '#'.repeat(Math.min(6, Math.max(1, depth))) + ' ';
        pushWrapped(prefix + (node.text ?? ''), style);
        break;
      }
      case 'code': {
        const style: Style = { fg, bg: codeBg };
        if (node.lang) out.push({ text: `\`\`\`${node.lang}`, style: { fg: muted, bg: codeBg } });
        for (const line of (node.text ?? '').split('\n')) {
          out.push({ text: truncate(line, w), style });
        }
        out.push({ text: '```', style: { fg: muted, bg: codeBg } });
        break;
      }
      case 'list': {
        const depth = node.depth ?? 0;
        const indent = '  '.repeat(depth);
        for (const child of node.children ?? []) {
          pushWrapped(`${indent}• ${child.text ?? ''}`, { fg });
        }
        break;
      }
      case 'quote': {
        const body = (node.children ?? []).map((c) => c.text ?? '').join(' ');
        for (const line of wrapPlain(body, Math.max(1, w - 2))) {
          out.push({ text: `│ ${line}`, style: { fg: muted, italic: true } });
        }
        break;
      }
      case 'hr': {
        out.push({ text: '─'.repeat(w), style: { fg: muted, dim: true } });
        break;
      }
      case 'table': {
        for (const row of node.children ?? []) {
          pushWrapped(row.text ?? '', { fg });
        }
        break;
      }
      case 'paragraph':
      default: {
        pushWrapped(node.text ?? '', inlineStyle(theme, { fg }));
        break;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Message component                                                   */
/* ------------------------------------------------------------------ */

/**
 * A single message in the timeline.
 *
 * Layout:
 *   ❯ you: <body…>            (role header, colored by role)
 *     [Image #1] [File a.ts]  (attachment chips)
 *   └ 1.2k tok · $0.0031 · fake-mini   (footer, only when usage/cost present)
 *
 * The component never mutates its Message; `setMessage` swaps it and marks
 * the component dirty.
 */
export class MessageView implements ComponentLike {
  rect: Rect = { x: 0, y: 0, w: 80, h: 10 };
  visible = true;

  private msg: Message;
  private dirty = true;
  private cachedWidth = -1;
  private cachedLines: StyledLine[] = [];

  constructor(msg: Message) {
    this.msg = msg;
  }

  /** Replace the underlying message (streaming updates). */
  setMessage(msg: Message): void {
    this.msg = msg;
    this.dirty = true;
    this.cachedWidth = -1;
  }

  message(): Message {
    return this.msg;
  }

  invalidate(): void {
    this.dirty = true;
    this.cachedWidth = -1;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  /** Body text of the message (text parts joined). */
  bodyText(): string {
    return this.msg.parts
      .filter((p): p is TextPart => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
  }

  /** Attachment parts, in order. */
  attachments(): Array<FilePart | ImagePart> {
    return this.msg.parts.filter(
      (p): p is FilePart | ImagePart => p.type === 'file' || p.type === 'image',
    );
  }

  /** Footer string, or null when there is nothing to show. */
  footer(): string | null {
    const bits: string[] = [];
    const u = this.msg.usage;
    if (u) {
      const total = u.input + u.output + u.cacheRead + u.cacheWrite + u.reasoning;
      if (total > 0) bits.push(`${formatTokens(total)} tok`);
    }
    if (this.msg.costUsd !== undefined) bits.push(formatCost(this.msg.costUsd));
    if (this.msg.model) bits.push(this.msg.model);
    if (this.msg.agent) bits.push(`@${this.msg.agent}`);
    return bits.length ? bits.join(' · ') : null;
  }

  /** Total rendered height for the current width (header + body + chips + footer). */
  heightFor(width: number): number {
    const lines = this.layout(width);
    return lines.length;
  }

  private layout(width: number): StyledLine[] {
    if (width === this.cachedWidth && !this.dirty) return this.cachedLines;
    const theme = this.themeForLayout;
    const w = Math.max(1, width);
    const lines: StyledLine[] = [];

    const badge = roleBadge(this.msg.role);
    const colorKey = roleColor(this.msg.role);
    const color = theme.colors[colorKey] ?? theme.colors['fg'] ?? '#ffffff';
    const headerStyle: Style = { fg: color, bold: true };

    const body = this.bodyText();
    const nodes = body ? parseMarkdown(body) : [];
    const bodyLines = renderBody(nodes, Math.max(1, w - 2), theme);

    // Header + first body line share a row when the body is short.
    const header = `${badge.glyph} ${badge.label}:`;
    if (bodyLines.length === 0) {
      lines.push({ text: header, style: headerStyle });
    } else {
      const first = bodyLines[0]!;
      const combined = `${header} ${first.text}`;
      if (stringWidth(combined) <= w) {
        lines.push({ text: combined, style: headerStyle });
        for (let i = 1; i < bodyLines.length; i++) {
          lines.push({ text: '  ' + bodyLines[i]!.text, style: bodyLines[i]!.style });
        }
      } else {
        lines.push({ text: header, style: headerStyle });
        for (const bl of bodyLines) lines.push({ text: '  ' + bl.text, style: bl.style });
      }
    }

    // Attachment chips.
    const chips = this.attachments();
    if (chips.length) {
      const chipStyle: Style = { fg: theme.colors['accent'] ?? color, underline: true };
      const labels = chips.map((c, i) => attachmentLabel(c, i + 1));
      const joined = labels.join(' ');
      lines.push({ text: '  ' + truncate(joined, Math.max(1, w - 2)), style: chipStyle });
    }

    // Footer.
    const footer = this.footer();
    if (footer) {
      lines.push({
        text: '  ' + truncate(footer, Math.max(1, w - 2)),
        style: { fg: theme.colors['muted'] ?? color, dim: true },
      });
    }

    this.cachedLines = lines;
    this.cachedWidth = width;
    this.dirty = false;
    return lines;
  }

  /** Theme captured during the last render, used by layout(). */
  private themeForLayout: Theme = {
    name: 'fallback',
    mode: 'dark',
    colors: { fg: '#ffffff', muted: '#888888', accent: '#7aa2f7' },
  };

  render(ctx: RenderCtx): void {
    this.themeForLayout = ctx.theme;
    const { buf } = ctx;
    const { x, y, w, h } = this.rect;
    if (!this.visible || w <= 0 || h <= 0) return;

    const lines = this.layout(w);
    const max = Math.min(lines.length, h);
    for (let i = 0; i < max; i++) {
      const line = lines[i]!;
      buf.text(x, y + i, truncate(line.text, w), line.style);
    }
    // Clear any leftover rows inside the rect so stale glyphs never linger.
    if (lines.length < h) {
      buf.fill(x, y + lines.length, w, h - lines.length, ' ', {});
    }
  }
}
