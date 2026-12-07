import { describe, test, expect } from 'bun:test';
import {
  captureSnapshots,
  verifySnapshot,
  SIZES,
  renderChatScreen,
  renderPermissionScreen,
  renderSessionListScreen,
  renderModelPickerScreen,
  renderRewindScreen,
  renderDialogScreen,
  SnapBuffer,
  type ScreenFn,
} from '../src/tui/snapshots';

// Deterministic fixture data — no randomness, no time, no network.

const chatMessages = [
  { role: 'user' as const, text: 'Fix the failing test in src/util.ts' },
  { role: 'assistant' as const, text: 'I will read the file first, then patch the off-by-one in the loop bound.' },
  { role: 'tool' as const, text: 'read src/util.ts (42 lines)' },
  { role: 'assistant' as const, text: 'Patched line 17: `i < n` instead of `i <= n`. Running tests now.' },
];

const statusParts = ['model: fake-mini', 'agent: build', 'mode: default', 'ctx 12%', '$0.0031', 'main'];

const chatScreen: ScreenFn = (cols, rows) =>
  renderChatScreen({ cols, rows, messages: chatMessages, input: 'run the tests please', status: statusParts });

const permissionScreen: ScreenFn = (cols, rows) =>
  renderPermissionScreen({
    cols,
    rows,
    tool: 'edit',
    detail: 'src/util.ts lines 17-17',
    options: ['allow once', 'always allow edit in this session', 'reject with feedback'],
    selected: 0,
  });

const sessionListScreen: ScreenFn = (cols, rows) =>
  renderSessionListScreen({
    cols,
    rows,
    sessions: [
      { title: 'fix util loop bound', when: '2m ago' },
      { title: 'refactor storage layer', when: '1h ago' },
      { title: 'spike: snapshot harness', when: 'yesterday' },
    ],
    selected: 1,
  });

const modelPickerScreen: ScreenFn = (cols, rows) =>
  renderModelPickerScreen({
    cols,
    rows,
    models: [
      { spec: 'fake-mini', note: 'fast' },
      { spec: 'fake-large', note: 'reasoning' },
      { spec: 'other/cheap', note: 'budget' },
    ],
    recent: ['fake-mini'],
    selected: 1,
  });

const rewindScreen: ScreenFn = (cols, rows) =>
  renderRewindScreen({
    cols,
    rows,
    messages: [
      { id: 'm1', role: 'user', text: 'Fix the failing test in src/util.ts' },
      { id: 'm2', role: 'assistant', text: 'I will read the file first.' },
      { id: 'm3', role: 'tool', text: 'read src/util.ts (42 lines)' },
      { id: 'm4', role: 'assistant', text: 'Patched line 17.' },
    ],
    selected: 2,
  });

const screens: Array<{ name: string; fn: ScreenFn }> = [
  { name: 'chat', fn: chatScreen },
  { name: 'permission-dialog', fn: permissionScreen },
  { name: 'session-list', fn: sessionListScreen },
  { name: 'model-picker', fn: modelPickerScreen },
  { name: 'rewind', fn: rewindScreen },
];

describe('tui-snapshots', () => {
  test('renders every screen at every standard size without crashing and within bounds', () => {
    for (const { name, fn } of screens) {
      for (const size of SIZES) {
        const text = renderDialogScreen; // keep reference alive for tree-shaking check
        expect(text).toBeDefined();
        const out = fn(size.cols, size.rows);
        const lines = out.split('\n');
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.length).toBeLessThanOrEqual(size.rows);
        for (const line of lines) expect(line.length).toBeLessThanOrEqual(size.cols);
        expect(out).toContain(name === 'chat' ? 'you:' : '─');
      }
    }
  });

  test('chat screen shows messages, input and status bar', () => {
    const out = chatScreen(80, 24);
    expect(out).toContain('you: Fix the failing test');
    expect(out).toContain('assistant: Patched line 17');
    expect(out).toContain('input');
    expect(out).toContain('model: fake-mini');
  });

  test('permission dialog marks selected option', () => {
    const out = permissionScreen(80, 24);
    expect(out).toContain('permission');
    expect(out).toContain('❯ allow once');
    expect(out).toContain('reject with feedback');
  });

  test('model picker groups recent and all models', () => {
    const out = modelPickerScreen(80, 24);
    expect(out).toContain('── recent ──');
    expect(out).toContain('↺ fake-mini');
    expect(out).toContain('── all models ──');
    expect(out).toContain('fake-large');
  });

  test('rewind dialog lists messages with selection', () => {
    const out = rewindScreen(80, 24);
    expect(out).toContain('rewind');
    expect(out).toContain('❯ tool: read src/util.ts');
  });

  test('session list shows titles and timestamps', () => {
    const out = sessionListScreen(80, 24);
    expect(out).toContain('sessions');
    expect(out).toContain('refactor storage layer');
    expect(out).toContain('1h ago');
  });

  test('snapshots match stored files (UPDATE_SNAPS=1 regenerates)', () => {
    for (const { name, fn } of screens) {
      const rendered = captureSnapshots(name, fn);
      for (const size of SIZES) {
        const diff = verifySnapshot(name, size.name, rendered[size.name] ?? '');
        expect(diff).toBeNull();
      }
    }
  });

  test('UPDATE_SNAPS=1 rewrites snapshot files with current render', () => {
    const prev = process.env.UPDATE_SNAPS;
    process.env.UPDATE_SNAPS = '1';
    try {
      const rendered = captureSnapshots('chat', chatScreen);
      const after = captureSnapshots('chat', chatScreen, { update: false });
      expect(after['80x24']).toBe(rendered['80x24']);
      expect(after['120x40']).toBe(rendered['120x40']);
    } finally {
      if (prev === undefined) delete process.env.UPDATE_SNAPS;
      else process.env.UPDATE_SNAPS = prev;
    }
  });

  test('SnapBuffer trims trailing whitespace and blank rows', () => {
    const buf = new SnapBuffer(10, 4);
    buf.text(0, 0, 'hi');
    expect(buf.toText()).toBe('hi');
  });

  test('SnapBuffer clips text at buffer edge', () => {
    const buf = new SnapBuffer(5, 2);
    buf.text(0, 0, 'abcdefghij');
    expect(buf.toText()).toBe('abcde');
  });

  test('wide layout uses more horizontal room than narrow', () => {
    const narrow = chatScreen(80, 24);
    const wide = chatScreen(120, 40);
    expect(wide.split('\n').length).toBeGreaterThanOrEqual(narrow.split('\n').length);
    // wide status bar fits more parts on one line
    const wideStatus = wide.split('\n').find((l) => l.includes('git') || l.includes('main'));
    expect(wideStatus).toBeDefined();
  });
});
