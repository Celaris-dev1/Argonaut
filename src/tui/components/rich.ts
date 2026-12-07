// rich — the default message renderer for the chat timeline.
//
// Layout:
//   ❯ fix the add test                      (user: tinted bar)
//
//   ● The add() function multiplies…        (assistant text, markdown)
//
//   ● Edit src/math.ts                      (tool call, coloured by status)
//     ⎿  + return a + b;                    (result: diff, output or summary)
//        - return a * b;
//
// Reasoning is folded to one dim line, and dropped when the model repeats it as
// its reply (some free models stream the same sentence twice).

import type { Message, Part, ToolCallPart } from '../../core/types.ts';
import { parseMarkdown } from '../md/parser.ts';
import { renderBody } from './message.ts';
import type { MessageRenderer, RenderedLine, Span, Style, Theme } from './timeline.ts';

export interface ToolState {
  status: 'running' | 'success' | 'error';
  output?: string;
  durationMs?: number;
}

const MAX_DIFF = 8;
const MAX_OUTPUT = 5;

function c(theme: Theme, key: string): string {
  return theme.colors[key] ?? theme.colors.fg ?? '#e6e6e6';
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** True when the reasoning is just the reply said twice. */
export function isEcho(reasoning: string, text: string): boolean {
  const r = norm(reasoning);
  const t = norm(text);
  if (!r || !t) return false;
  if (r === t || t.includes(r) || r.includes(t)) return true;
  const head = Math.min(40, r.length, t.length);
  return r.slice(0, head) === t.slice(0, head);
}

/** Word-wrap with a hanging indent; never splits words shorter than the width. */
export function wrap(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  for (const raw of s.split('\n')) {
    if (raw.length <= w) {
      out.push(raw);
      continue;
    }
    let line = '';
    for (const word of raw.split(/(\s+)/)) {
      if (!word) continue;
      if (line.length + word.length <= w) {
        line += word;
        continue;
      }
      if (line.trim()) out.push(line.trimEnd());
      let rest = word.trimStart();
      while (rest.length > w) {
        out.push(rest.slice(0, w));
        rest = rest.slice(w);
      }
      line = rest;
    }
    out.push(line.trimEnd());
  }
  return out;
}

const TOOL_LABELS: Record<string, string> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'Edit',
  patch: 'Patch',
  shell: 'Run',
  bash: 'Run',
  glob: 'Find',
  grep: 'Search',
  webfetch: 'Fetch',
  websearch: 'Web search',
  todo: 'Plan',
  todowrite: 'Plan',
  subagent: 'Agent',
  task: 'Agent',
  question: 'Ask',
  skill: 'Skill',
};

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** "Edit src/math.ts", "Run bun test", "Search \"add\"". */
export function toolTitle(call: ToolCallPart): { verb: string; arg: string } {
  const name = call.name.toLowerCase();
  const verb = TOOL_LABELS[name] ?? call.name;
  const i = call.input;
  const arg =
    str(i.path) ||
    str(i.file_path) ||
    str(i.command) ||
    (str(i.pattern) && `"${str(i.pattern)}"`) ||
    str(i.url) ||
    str(i.query) ||
    str(i.description) ||
    str(i.prompt);
  return { verb, arg: arg.split('\n')[0] ?? '' };
}

function countLines(s: string): number {
  if (!s) return 0;
  return s.replace(/\n$/, '').split('\n').length;
}

export class RichRenderer implements MessageRenderer {
  constructor(private readonly tools: Map<string, ToolState> = new Map()) {}

  render(m: Message, width: number, theme: Theme): RenderedLine[] {
    const w = Math.max(10, width);
    const out: RenderedLine[] = [];
    if (m.role === 'user') this.user(m, w, theme, out);
    else if (m.role === 'system') this.system(m, w, theme, out);
    else if (m.role === 'tool') return [];
    else this.assistant(m, w, theme, out);
    if (out.length > 0) out.push({ text: '' });
    return out;
  }

  private user(m: Message, w: number, theme: Theme, out: RenderedLine[]): void {
    const text = m.parts.map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[image]' : '')).join('\n');
    const bar: Style = { bg: c(theme, 'codeBg'), fg: c(theme, 'fg') };
    const lines = wrap(text, w - 4);
    lines.forEach((line, i) => {
      const lead = i === 0 ? ' ❯ ' : '   ';
      out.push({
        text: '',
        fill: c(theme, 'codeBg'),
        spans: [
          { text: lead, style: { ...bar, fg: c(theme, 'accent'), bold: true } },
          { text: line, style: bar },
        ],
      });
    });
  }

  private system(m: Message, w: number, theme: Theme, out: RenderedLine[]): void {
    const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    for (const line of wrap(text, w - 2)) {
      out.push({ text: '  ' + line, style: { fg: c(theme, 'muted') } });
    }
  }

  private assistant(m: Message, w: number, theme: Theme, out: RenderedLine[]): void {
    const replyText = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    const parts = m.parts;
    let first = true;
    const gap = () => {
      if (!first) out.push({ text: '' });
      first = false;
    };

    const onlyThinking = parts.length > 0 && parts.every((p) => p.type === 'reasoning');
    for (const p of parts) {
      switch (p.type) {
        case 'text': {
          if (!p.text.trim()) break;
          gap();
          this.markdown(p.text, w, theme, out);
          break;
        }
        case 'reasoning': {
          // Thinking only shows while it is all there is; once the model acts or replies it folds away.
          if (!p.text.trim() || !onlyThinking || isEcho(p.text, replyText)) break;
          gap();
          const firstLine = p.text.trim().split('\n')[0] ?? '';
          const room = w - 4;
          const shown = firstLine.length > room ? firstLine.slice(0, room - 1) + '…' : firstLine;
          out.push({
            text: '',
            spans: [
              { text: '✻ ', style: { fg: c(theme, 'thinking') } },
              { text: shown, style: { fg: c(theme, 'thinking'), italic: true, dim: true } },
            ],
          });
          break;
        }
        case 'tool_call': {
          gap();
          this.toolCall(p, w, theme, out);
          break;
        }
        case 'tool_result':
          break;
        default: {
          const label = labelFor(p);
          if (!label) break;
          gap();
          out.push({ text: '  ' + label, style: { fg: c(theme, 'muted') } });
        }
      }
    }
  }

  private markdown(text: string, w: number, theme: Theme, out: RenderedLine[]): void {
    const body = renderBody(parseMarkdown(text), w - 2, theme);
    body.forEach((line, i) => {
      const lead: Span =
        i === 0
          ? { text: '● ', style: { fg: c(theme, 'assistant') } }
          : { text: '  ', style: {} };
      out.push({ text: '', spans: [lead, ...inlineCode(line.text, line.style, theme)] });
    });
  }

  private toolCall(call: ToolCallPart, w: number, theme: Theme, out: RenderedLine[]): void {
    const st = this.tools.get(call.id);
    const status = st?.status ?? 'running';
    const dot =
      status === 'running'
        ? { text: '○ ', style: { fg: c(theme, 'tool') } }
        : status === 'error'
          ? { text: '● ', style: { fg: c(theme, 'error') } }
          : { text: '● ', style: { fg: c(theme, 'success') } };
    const { verb, arg } = toolTitle(call);
    const room = Math.max(4, w - verb.length - 4);
    const shownArg = arg.length > room ? arg.slice(0, room - 1) + '…' : arg;
    out.push({
      text: '',
      spans: [
        dot,
        { text: verb, style: { fg: c(theme, 'fg'), bold: true } },
        { text: shownArg ? ' ' + shownArg : '', style: { fg: c(theme, 'muted') } },
      ],
    });

    const hook = (s: Span[], i: number): RenderedLine => ({
      text: '',
      spans: [{ text: i === 0 ? '  ⎿  ' : '     ', style: { fg: c(theme, 'muted') } }, ...s],
    });
    const inner = w - 5;
    const lines: Span[][] = [];

    if (status === 'running') {
      lines.push([{ text: 'Running…', style: { fg: c(theme, 'muted'), italic: true } }]);
    } else if (status === 'error') {
      const msg = (st?.output ?? 'failed').trim().split('\n').slice(0, 3);
      for (const l of msg) lines.push([{ text: clip(l, inner), style: { fg: c(theme, 'error') } }]);
    } else {
      const name = call.name.toLowerCase();
      const outText = st?.output ?? '';
      if (name === 'edit' || name === 'multiedit') {
        const edits: Array<{ old: string; new: string }> = Array.isArray(call.input.edits)
          ? (call.input.edits as Array<Record<string, unknown>>).map((e) => ({ old: str(e.old ?? e.old_string), new: str(e.new ?? e.new_string) }))
          : [{ old: str(call.input.old ?? call.input.old_string), new: str(call.input.new ?? call.input.new_string) }];
        const diff = diffLines(edits);
        const adds = diff.filter((d) => d.kind === '+').length;
        const dels = diff.filter((d) => d.kind === '-').length;
        lines.push([
          { text: `Updated with `, style: { fg: c(theme, 'muted') } },
          { text: `${adds} addition${adds === 1 ? '' : 's'}`, style: { fg: c(theme, 'success') } },
          { text: ' and ', style: { fg: c(theme, 'muted') } },
          { text: `${dels} removal${dels === 1 ? '' : 's'}`, style: { fg: c(theme, 'error') } },
        ]);
        for (const d of diff.slice(0, MAX_DIFF)) {
          const bg = d.kind === '+' ? c(theme, 'diffAdd') : c(theme, 'diffDel');
          lines.push([{ text: clip(`${d.kind} ${d.text}`, inner), style: { fg: '#ffffff', bg } }]);
        }
        if (diff.length > MAX_DIFF) lines.push([{ text: `… ${diff.length - MAX_DIFF} more lines`, style: { fg: c(theme, 'muted') } }]);
      } else if (name === 'write') {
        const n = countLines(str(call.input.content));
        lines.push([{ text: `Wrote ${n} line${n === 1 ? '' : 's'}`, style: { fg: c(theme, 'muted') } }]);
      } else if (name === 'read') {
        const n = countLines(outText);
        lines.push([{ text: `Read ${n} line${n === 1 ? '' : 's'}`, style: { fg: c(theme, 'muted') } }]);
      } else if (name === 'glob' || name === 'grep') {
        const n = outText.trim() ? countLines(outText.trim()) : 0;
        lines.push([{ text: `${n} result${n === 1 ? '' : 's'}`, style: { fg: c(theme, 'muted') } }]);
      } else {
        // The end of the output is where results land (test summaries, errors), so show the tail.
        const all = outText.split('\n').filter((l) => l.trim() && !/^\[(stdout|stderr)\]$/.test(l.trim()));
        if (all.length === 0) {
          lines.push([{ text: 'Done', style: { fg: c(theme, 'muted') } }]);
        } else {
          if (all.length > MAX_OUTPUT) lines.push([{ text: `… ${all.length - MAX_OUTPUT} earlier lines`, style: { fg: c(theme, 'muted') } }]);
          for (const l of all.slice(-MAX_OUTPUT)) lines.push([{ text: clip(l.trim(), inner), style: { fg: c(theme, 'fg'), dim: true } }]);
        }
      }
    }
    lines.forEach((s, i) => out.push(hook(s, i)));
  }
}

function clip(s: string, w: number): string {
  const t = s.replace(/\t/g, '  ');
  return t.length > w ? t.slice(0, Math.max(1, w - 1)) + '…' : t;
}

function labelFor(p: Part): string {
  if (p.type === 'file') return `[file ${p.path}]`;
  if (p.type === 'image') return '[image]';
  if (p.type === 'patch') return '[patch]';
  return '';
}

/** Minimal line diff for edit previews: common prefix/suffix trimmed. */
export function diffLines(edits: Array<{ old: string; new: string }>): Array<{ kind: '+' | '-'; text: string }> {
  const out: Array<{ kind: '+' | '-'; text: string }> = [];
  for (const e of edits) {
    const a = e.old ? e.old.split('\n') : [];
    const b = e.new ? e.new.split('\n') : [];
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length;
    let eb = b.length;
    while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
      ea--;
      eb--;
    }
    for (const l of a.slice(s, ea)) out.push({ kind: '-', text: l });
    for (const l of b.slice(s, eb)) out.push({ kind: '+', text: l });
  }
  return out;
}

/** Split `code` spans out of a line and colour them. */
function inlineCode(text: string, base: Style, theme: Theme): Span[] {
  if (!text.includes('`')) return [{ text, style: base }];
  const spans: Span[] = [];
  const re = /`([^`]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) spans.push({ text: text.slice(last, m.index), style: base });
    spans.push({ text: m[1]!, style: { ...base, fg: c(theme, 'accent') } });
    last = m.index + m[0].length;
  }
  if (last < text.length) spans.push({ text: text.slice(last), style: base });
  return spans;
}
