import { describe, expect, test } from 'bun:test';

import {
  StatusBar,
  buildSegments,
  clampPct,
  contextBar,
  contextTone,
  fitSegments,
  formatCost,
  formatPct,
  formatTokens,
  modeGlyph,
  prettyModel,
  segmentsWidth,
} from '../src/tui/components/statusbar';
import type {
  RenderCtx,
  StatusBuffer,
  StatusClient,
  StatusState,
  Style,
  Theme,
} from '../src/tui/components/statusbar';

/* ------------------------------------------------------------------ */
/* Test doubles                                                        */
/* ------------------------------------------------------------------ */

/** A tiny in-memory cell buffer that records what was written. */
class FakeBuffer implements StatusBuffer {
  readonly cols: number;
  readonly rows: number;
  readonly cells: Array<Array<{ ch: string; style: Style }>>;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: ' ', style: {} as Style })),
    );
  }

  private put(x: number, y: number, ch: string, style: Style): void {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return;
    this.cells[y]![x] = { ch, style };
  }

  set(x: number, y: number, ch: string, style: Style = {}): void {
    this.put(x, y, ch, style);
  }

  fill(x: number, y: number, w: number, h: number, ch: string, style: Style = {}): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.put(x + dx, y + dy, ch, style);
    }
  }

  text(x: number, y: number, s: string, style: Style = {}): void {
    let cx = x;
    for (const ch of s) {
      this.put(cx, y, ch, style);
      cx++;
    }
  }

  clear(style: Style = {}): void {
    this.fill(0, 0, this.cols, this.rows, ' ', style);
  }

  /** Row `y` as a plain string, trailing blanks trimmed. */
  line(y: number): string {
    return this.cells[y]!.map((c) => c.ch).join('').replace(/\s+$/, '');
  }

  /** Style at a cell. */
  styleAt(x: number, y: number): Style {
    return this.cells[y]![x]!.style;
  }
}

const THEME: Theme = {
  name: 'test-dark',
  mode: 'dark',
  colors: {
    bg: '#000000',
    fg: '#ffffff',
    muted: '#777777',
    accent: '#00aaff',
    error: '#ff0000',
    warn: '#ffaa00',
    success: '#00ff00',
    border: '#333333',
  },
};

function makeState(overrides: Partial<StatusState> = {}): StatusState {
  return {
    model: 'anthropic/claude-sonnet-4',
    agent: 'build',
    mode: 'ask',
    sessionCost: 0.0421,
    contextUsedPct: 37,
    tokens: { input: 12_345, output: 678, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    gitBranch: 'main',
    ...overrides,
  };
}

class FakeClient implements StatusClient {
  stateValue: StatusState;
  calls = 0;
  constructor(state: StatusState) {
    this.stateValue = state;
  }
  state(): StatusState {
    this.calls++;
    return this.stateValue;
  }
}

function makeCtx(buf: FakeBuffer, theme: Theme = THEME): RenderCtx {
  return { buf, theme, focused: false, now: 0 };
}

function renderBar(
  state: StatusState,
  width = 120,
  theme: Theme = THEME,
): { bar: StatusBar; buf: FakeBuffer; client: FakeClient } {
  const client = new FakeClient(state);
  const bar = new StatusBar(client);
  bar.rect = { x: 0, y: 0, w: width, h: 1 };
  const buf = new FakeBuffer(width, 1);
  bar.render(makeCtx(buf, theme));
  return { bar, buf, client };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

describe('formatTokens', () => {
  test('small counts are plain integers', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(1)).toBe('1');
    expect(formatTokens(999)).toBe('999');
  });

  test('thousands use a k suffix', () => {
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(12_345)).toBe('12.3k');
    expect(formatTokens(999_499)).toBe('999.5k');
  });

  test('millions and billions', () => {
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(2_500_000)).toBe('2.5M');
    expect(formatTokens(1_000_000_000)).toBe('1B');
  });

  test('rounding up to the next unit does not produce "1000k"', () => {
    expect(formatTokens(999_999)).toBe('1M');
    expect(formatTokens(999_999_999)).toBe('1B');
  });

  test('negative and non-finite input degrade to 0', () => {
    expect(formatTokens(-5)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe('0');
  });
});

describe('formatCost', () => {
  test('zero and negatives render as $0.00', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(-1)).toBe('$0.00');
    expect(formatCost(Number.NaN)).toBe('$0.00');
  });

  test('sub-cent amounts keep four decimals', () => {
    expect(formatCost(0.0042)).toBe('$0.0042');
    expect(formatCost(0.009)).toBe('$0.0090');
  });

  test('normal amounts use two decimals', () => {
    expect(formatCost(0.0421)).toBe('$0.04');
    expect(formatCost(1.5)).toBe('$1.50');
    expect(formatCost(999.99)).toBe('$999.99');
  });

  test('large amounts are grouped', () => {
    expect(formatCost(1234.5)).toBe('$1,235');
  });
});

describe('context percentage helpers', () => {
  test('clampPct bounds and sanitises', () => {
    expect(clampPct(-10)).toBe(0);
    expect(clampPct(150)).toBe(100);
    expect(clampPct(42.6)).toBe(42.6);
    expect(clampPct(Number.NaN)).toBe(0);
  });

  test('formatPct rounds and clamps', () => {
    expect(formatPct(37.4)).toBe('37%');
    expect(formatPct(37.6)).toBe('38%');
    expect(formatPct(120)).toBe('100%');
    expect(formatPct(-3)).toBe('0%');
  });

  test('contextBar is a text bar of fixed width', () => {
    expect(contextBar(0, 8)).toBe('[--------]');
    expect(contextBar(100, 8)).toBe('[########]');
    expect(contextBar(50, 8)).toBe('[####----]');
    // Width is honoured and the bar is always bracketed.
    const bar = contextBar(37, 10);
    expect(bar.startsWith('[')).toBe(true);
    expect(bar.endsWith(']')).toBe(true);
    expect(bar.length).toBe(12);
  });

  test('contextTone escalates near the limit', () => {
    expect(contextTone(10)).toBe('normal');
    expect(contextTone(79)).toBe('normal');
    expect(contextTone(80)).toBe('warn');
    expect(contextTone(94)).toBe('warn');
    expect(contextTone(95)).toBe('error');
    expect(contextTone(100)).toBe('error');
  });
});

describe('modeGlyph', () => {
  test('every mode has a distinct glyph', () => {
    const modes = ['ask', 'accept-edits', 'plan', 'dont-ask', 'yolo'] as const;
    const glyphs = modes.map((m) => modeGlyph(m));
    expect(new Set(glyphs).size).toBe(modes.length);
    for (const g of glyphs) expect(g.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* Segment construction                                                */
/* ------------------------------------------------------------------ */

describe('buildSegments', () => {
  test('produces every segment in a stable order', () => {
    const segs = buildSegments(makeState());
    expect(segs.map((s) => s.id)).toEqual([
      'model',
      'agent',
      'mode',
      'ctx',
      'tokens',
      'cost',
      'branch',
    ]);
  });

  test('each segment carries a label and a labelled text form (a11y)', () => {
    for (const s of buildSegments(makeState())) {
      expect(s.label.length).toBeGreaterThan(0);
      expect(s.text.startsWith(`${s.label}: `)).toBe(true);
    }
  });

  test('values are formatted', () => {
    const segs = buildSegments(makeState());
    const byId = Object.fromEntries(segs.map((s) => [s.id, s]));
    expect(byId['model']!.text).toBe('model: anthropic/claude-sonnet-4');
    expect(byId['agent']!.text).toBe('agent: build');
    expect(byId['mode']!.text).toContain('ask');
    expect(byId['ctx']!.text).toContain('37%');
    expect(byId['tokens']!.text).toBe('tokens: in 12.3k out 678');
    expect(byId['cost']!.text).toBe('cost: $0.04');
    expect(byId['branch']!.text).toBe('branch: main');
  });

  test('empty model/agent/branch render as (none) rather than blank', () => {
    const segs = buildSegments(makeState({ model: '', agent: '  ', gitBranch: '' }));
    const byId = Object.fromEntries(segs.map((s) => [s.id, s]));
    expect(byId['model']!.text).toBe('model: (none)');
    expect(byId['agent']!.text).toBe('agent: (none)');
    expect(byId['branch']!.text).toBe('branch: (none)');
  });

  test('context tone follows usage', () => {
    const low = buildSegments(makeState({ contextUsedPct: 10 }));
    const high = buildSegments(makeState({ contextUsedPct: 99 }));
    expect(low.find((s) => s.id === 'ctx')!.tone).toBe('normal');
    expect(high.find((s) => s.id === 'ctx')!.tone).toBe('error');
  });

  test('missing token usage does not throw', () => {
    const state = makeState();
    // Simulate a partially-populated state object.
    (state as unknown as { tokens: undefined }).tokens = undefined;
    const segs = buildSegments(state);
    expect(segs.find((s) => s.id === 'tokens')!.text).toBe('tokens: in 0 out 0');
  });
});

/* ------------------------------------------------------------------ */
/* Width fitting                                                       */
/* ------------------------------------------------------------------ */

describe('segmentsWidth / fitSegments', () => {
  test('width counts separators', () => {
    const segs = buildSegments(makeState());
    const textLen = segs.reduce((a, s) => a + s.text.length, 0);
    expect(segmentsWidth(segs)).toBe(textLen + (segs.length - 1) * 3);
    expect(segmentsWidth([])).toBe(0);
  });

  test('everything fits in a wide bar', () => {
    const segs = buildSegments(makeState());
    const fitted = fitSegments(segs, 200);
    expect(fitted.length).toBe(segs.length);
  });

  test('narrowing drops lowest-priority segments first', () => {
    const segs = buildSegments(makeState());
    const fitted = fitSegments(segs, 40);
    const ids = fitted.map((s) => s.id);
    // Model survives; branch (lowest priority) goes first.
    expect(ids).toContain('model');
    expect(ids).not.toContain('branch');
    expect(segmentsWidth(fitted)).toBeLessThanOrEqual(40);
  });

  test('model is the last segment standing', () => {
    const segs = buildSegments(makeState());
    const fitted = fitSegments(segs, 10);
    expect(fitted.length).toBe(1);
    expect(fitted[0]!.id).toBe('model');
    expect(fitted[0]!.text.length).toBeLessThanOrEqual(10);
  });

  test('zero width yields nothing', () => {
    expect(fitSegments(buildSegments(makeState()), 0)).toEqual([]);
  });

  test('does not mutate the input list', () => {
    const segs = buildSegments(makeState());
    const before = segs.length;
    fitSegments(segs, 20);
    expect(segs.length).toBe(before);
  });
});

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

describe('StatusBar.render', () => {
  test('renders all labelled segments on one row', () => {
    const { buf } = renderBar(makeState(), 140);
    const line = buf.line(0);
    expect(line).toContain('model: anthropic/claude-sonnet-4');
    expect(line).toContain('agent: build');
    expect(line).toContain('mode:');
    expect(line).toContain('ctx:');
    expect(line).toContain('tokens:');
    expect(line).toContain('cost: $0.04');
    expect(line).toContain('branch: main');
  });

  test('segments are separated by a visible bar', () => {
    const { buf } = renderBar(makeState(), 140);
    expect(buf.line(0)).toContain('\u2502');
  });

  test('never writes past the rect width', () => {
    const width = 30;
    const { buf } = renderBar(makeState(), width);
    // Every cell beyond the rect stays blank (buffer is exactly rect-wide here,
    // so assert the rendered line fits).
    expect(buf.line(0).length).toBeLessThanOrEqual(width);
  });

  test('respects a non-zero x offset', () => {
    const client = new FakeClient(makeState());
    const bar = new StatusBar(client);
    bar.rect = { x: 5, y: 2, w: 60, h: 1 };
    const buf = new FakeBuffer(80, 4);
    bar.render(makeCtx(buf));
    expect(buf.line(2).startsWith('     ')).toBe(true);
    expect(buf.line(2)).toContain('model:');
    // Row 0 untouched.
    expect(buf.line(0)).toBe('');
  });

  test('leaves the terminal background showing', () => {
    const { buf } = renderBar(makeState(), 80);
    expect(buf.styleAt(0, 0).bg).toBeUndefined();
  });

  test('uses theme colors per tone', () => {
    const { buf } = renderBar(makeState({ contextUsedPct: 99 }), 140);
    const line = buf.line(0);
    const ctxStart = line.indexOf('ctx:');
    expect(ctxStart).toBeGreaterThanOrEqual(0);
    // The context segment is rendered in the error color at 99%.
    expect(buf.styleAt(ctxStart, 0).fg).toBe('#ff0000');
  });

  test('hidden bar renders nothing', () => {
    const client = new FakeClient(makeState());
    const bar = new StatusBar(client);
    bar.visible = false;
    bar.rect = { x: 0, y: 0, w: 40, h: 1 };
    const buf = new FakeBuffer(40, 1);
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toBe('');
  });

  test('zero-size rect is a no-op', () => {
    const client = new FakeClient(makeState());
    const bar = new StatusBar(client);
    bar.rect = { x: 0, y: 0, w: 0, h: 0 };
    const buf = new FakeBuffer(10, 1);
    expect(() => bar.render(makeCtx(buf))).not.toThrow();
    expect(buf.line(0)).toBe('');
  });

  test('a throwing client degrades to an "unavailable" label', () => {
    const client: StatusClient = {
      state() {
        throw new Error('boom');
      },
    };
    const bar = new StatusBar(client);
    bar.rect = { x: 0, y: 0, w: 40, h: 1 };
    const buf = new FakeBuffer(40, 1);
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toContain('status: unavailable');
  });

  test('text() and segments() reflect the last frame', () => {
    const { bar } = renderBar(makeState(), 140);
    expect(bar.text()).toContain('model: anthropic/claude-sonnet-4');
    expect(bar.segments().map((s) => s.id)).toContain('branch');
  });

  test('segments() returns copies, not internal state', () => {
    const { bar } = renderBar(makeState(), 140);
    const segs = bar.segments();
    segs[0]!.text = 'mutated';
    expect(bar.segments()[0]!.text).not.toBe('mutated');
  });

  test('narrow bar still shows the model', () => {
    const { buf } = renderBar(makeState(), 24);
    expect(buf.line(0)).toContain('model:');
  });

  test('reads state exactly once per render', () => {
    const { client } = renderBar(makeState(), 80);
    expect(client.calls).toBe(1);
  });

  test('re-renders pick up new state', () => {
    const client = new FakeClient(makeState({ model: 'openai/gpt-5' }));
    const bar = new StatusBar(client);
    bar.rect = { x: 0, y: 0, w: 80, h: 1 };
    const buf = new FakeBuffer(80, 1);
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toContain('model: openai/gpt-5');

    client.stateValue = makeState({ model: 'google/gemini-3' });
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toContain('model: google/gemini-3');
  });
});

/* ------------------------------------------------------------------ */
/* Dirty flag & interaction                                            */
/* ------------------------------------------------------------------ */

describe('StatusBar dirty flag', () => {
  test('starts dirty and clears after render', () => {
    const bar = new StatusBar(new FakeClient(makeState()));
    expect(bar.needsRender()).toBe(true);
    bar.rect = { x: 0, y: 0, w: 40, h: 1 };
    bar.render(makeCtx(new FakeBuffer(40, 1)));
    expect(bar.needsRender()).toBe(false);
  });

  test('invalidate() marks it dirty again', () => {
    const bar = new StatusBar(new FakeClient(makeState()));
    bar.rect = { x: 0, y: 0, w: 40, h: 1 };
    bar.render(makeCtx(new FakeBuffer(40, 1)));
    bar.invalidate();
    expect(bar.needsRender()).toBe(true);
  });

  test('setClient() swaps the source and invalidates', () => {
    const bar = new StatusBar(new FakeClient(makeState({ model: 'a/b' })));
    bar.rect = { x: 0, y: 0, w: 60, h: 1 };
    const buf = new FakeBuffer(60, 1);
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toContain('model: a/b');

    bar.setClient(new FakeClient(makeState({ model: 'c/d' })));
    expect(bar.needsRender()).toBe(true);
    bar.render(makeCtx(buf));
    expect(buf.line(0)).toContain('model: c/d');
  });
});

describe('StatusBar mouse', () => {
  test('clicking a segment fires onSegmentClick with its id', () => {
    const { bar, buf } = renderBar(makeState(), 140);
    const clicked: string[] = [];
    bar.onSegmentClick = (id) => clicked.push(id);

    const line = buf.line(0);
    const modelX = line.indexOf('model:');
    expect(modelX).toBeGreaterThanOrEqual(0);
    const handled = bar.onMouse({ kind: 'down', x: modelX, y: 0, button: 0 });
    expect(handled).toBe(true);
    expect(clicked).toEqual(['model']);
  });

  test('clicks on the branch segment resolve to branch', () => {
    const { bar, buf } = renderBar(makeState(), 140);
    const clicked: string[] = [];
    bar.onSegmentClick = (id) => clicked.push(id);
    const branchX = buf.line(0).indexOf('branch:');
    expect(branchX).toBeGreaterThanOrEqual(0);
    bar.onMouse({ kind: 'down', x: branchX, y: 0, button: 0 });
    expect(clicked).toEqual(['branch']);
  });

  test('clicks outside the row or on blank space are ignored', () => {
    const { bar } = renderBar(makeState(), 140);
    let fired = 0;
    bar.onSegmentClick = () => fired++;
    expect(bar.onMouse({ kind: 'down', x: 0, y: 5, button: 0 })).toBe(false);
    expect(bar.onMouse({ kind: 'up', x: 0, y: 0, button: 0 })).toBe(false);
    expect(fired).toBe(0);
  });
});

describe('prettyModel headline Argo models', () => {
  test('Sol/Astra/GLM/Symbiosis/Palamedes/Cerberus show pretty names, not raw ids', () => {
    expect(prettyModel('argo/gpt-6.1-sol')).toBe('GPT-6.1 Sol');
    expect(prettyModel('argo/gpt-6-astra')).toBe('GPT-6.3 Astra');
    expect(prettyModel('argo/glm-5.4')).toBe('GLM 5.4');
    expect(prettyModel('argo/aethos-symbiosis-v2')).toBe('Symbiosis v2');
    expect(prettyModel('argo/aethos-palamedes')).toBe('Palamedes');
    expect(prettyModel('argo/aethos-cerberus')).toBe('Cerberus');
  });
});
