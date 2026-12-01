/**
 * Tests for the `openTui` entry point (module: tui-main).
 *
 * Everything is offline and deterministic: the terminal, caps, config, client
 * and App are all injected or mocked, so no real TTY, provider or frame loop is
 * ever touched.
 */

import { describe, expect, mock, test } from 'bun:test';

/* ------------------------------------------------------------------ */
/* Mock state shared with the mocked sibling modules                   */
/* ------------------------------------------------------------------ */

interface AppCtorArgs {
  client: unknown;
  term: unknown;
  caps: unknown;
  tui: unknown;
}

const appState: {
  ctorArgs: AppCtorArgs | null;
  exitCode: number;
  throwOnRun: Error | null;
} = { ctorArgs: null, exitCode: 0, throwOnRun: null };

const clientState: {
  createOpts: Record<string, unknown> | null;
  calls: string[];
  failCreate: Error | null;
} = { createOpts: null, calls: [], failCreate: null };

/* ------------------------------------------------------------------ */
/* Module mocks (registered before main.ts is imported)                */
/* ------------------------------------------------------------------ */

mock.module('../src/tui/app.ts', () => ({
  App: class FakeApp {
    constructor(client: unknown, term: unknown, caps: unknown, tui: unknown) {
      appState.ctorArgs = { client, term, caps, tui };
    }
    async run(): Promise<number> {
      if (appState.throwOnRun) throw appState.throwOnRun;
      return appState.exitCode;
    }
  },
}));

mock.module('../src/tui/client.ts', () => ({
  createLocalClient: async (opts: Record<string, unknown>) => {
    clientState.createOpts = opts;
    if (clientState.failCreate) throw clientState.failCreate;
    return makeFakeClient();
  },
}));

mock.module('../src/tui/term/caps.ts', () => ({
  detectCaps: () => ({
    trueColor: true,
    color256: true,
    images: 'none',
    osc8: true,
    mouse: true,
    screenReader: false,
  }),
}));

mock.module('../src/tui/tuiconfig.ts', () => ({
  loadTuiConfig: async () => ({ theme: 'argonaut-dark', mouse: true }),
}));

mock.module('../src/tui/term/raw.ts', () => ({
  RawTerm: class FakeRawTerm {
    constructor(
      public input: unknown,
      public output: unknown,
    ) {}
    async enter(): Promise<void> {}
    async exit(): Promise<void> {}
    size() {
      return { cols: 80, rows: 24 };
    }
    onResize() {
      return () => {};
    }
    onData() {
      return () => {};
    }
    write() {}
    isTty() {
      return true;
    }
  },
}));

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

function makeFakeClient() {
  const calls: string[] = clientState.calls;
  return {
    async createSession() {
      calls.push('createSession');
      return { id: 'sess-new' };
    },
    async resumeSession(id: string) {
      calls.push(`resumeSession:${id}`);
      return { meta: { id } };
    },
    async listSessions() {
      calls.push('listSessions');
      return [{ id: 'sess-latest' }, { id: 'sess-older' }];
    },
    async forkSession(id: string) {
      calls.push(`forkSession:${id}`);
      return { id: 'sess-fork' };
    },
    async renameSession(id: string, title: string) {
      calls.push(`renameSession:${id}:${title}`);
    },
    setModel(spec: string) {
      calls.push(`setModel:${spec}`);
    },
    setAgent(name: string) {
      calls.push(`setAgent:${name}`);
    },
    setMode(m: string) {
      calls.push(`setMode:${m}`);
    },
  };
}

interface FakeTerm {
  entered: number;
  exited: number;
  tty: boolean;
  enter(): Promise<void>;
  exit(): Promise<void>;
  size(): { cols: number; rows: number };
  onResize(fn: (s: { cols: number; rows: number }) => void): () => void;
  onData(fn: (d: Uint8Array) => void): () => void;
  write(s: string): void;
  isTty(): boolean;
}

function makeTerm(tty = true): FakeTerm {
  const t: FakeTerm = {
    entered: 0,
    exited: 0,
    tty,
    async enter() {
      t.entered++;
    },
    async exit() {
      t.exited++;
    },
    size: () => ({ cols: 80, rows: 24 }),
    onResize: () => () => {},
    onData: () => () => {},
    write: () => {},
    isTty: () => t.tty,
  };
  return t;
}

const CAPS = {
  trueColor: true,
  color256: true,
  images: 'none' as const,
  osc8: true,
  mouse: true,
  screenReader: false,
};

function makeSink(): { write: (s: string) => void; text: () => string } {
  let buf = '';
  return {
    write: (s: string) => {
      buf += s;
    },
    text: () => buf,
  };
}

function resetState(): void {
  appState.ctorArgs = null;
  appState.exitCode = 0;
  appState.throwOnRun = null;
  clientState.createOpts = null;
  clientState.calls = [];
  clientState.failCreate = null;
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('openTuiOptsFromFlags', () => {
  test('maps --resume to sessionId', async () => {
    const { openTuiOptsFromFlags } = await import('../src/tui/main.ts');
    const o = openTuiOptsFromFlags({ resume: 'abc' }, '/repo');
    expect(o.sessionId).toBe('abc');
    expect(o.continueLast).toBe(false);
    expect(o.cwd).toBe('/repo');
  });

  test('maps --session-id to sessionId', async () => {
    const { openTuiOptsFromFlags } = await import('../src/tui/main.ts');
    const o = openTuiOptsFromFlags({ sessionId: 'xyz' }, '/repo');
    expect(o.sessionId).toBe('xyz');
  });

  test('maps -c/--continue to continueLast', async () => {
    const { openTuiOptsFromFlags } = await import('../src/tui/main.ts');
    expect(openTuiOptsFromFlags({ continueSession: true }, '/r').continueLast).toBe(true);
    // bare `--resume` (no id) means "continue last"
    const bare = openTuiOptsFromFlags({ resume: true }, '/r');
    expect(bare.continueLast).toBe(true);
    expect(bare.sessionId).toBeUndefined();
  });

  test('maps --fork-session and --name', async () => {
    const { openTuiOptsFromFlags } = await import('../src/tui/main.ts');
    const o = openTuiOptsFromFlags({ forkSession: 'src', name: 'My Session' }, '/r');
    expect(o.forkSession).toBe('src');
    expect(o.name).toBe('My Session');
  });

  test('validates --mode and passes model/agent through', async () => {
    const { openTuiOptsFromFlags } = await import('../src/tui/main.ts');
    const o = openTuiOptsFromFlags(
      { mode: 'plan', model: 'anthropic/x', agent: 'build' },
      '/r',
    );
    expect(o.mode).toBe('plan');
    expect(o.model).toBe('anthropic/x');
    expect(o.agent).toBe('build');

    const bad = openTuiOptsFromFlags({ mode: 'nonsense' }, '/r');
    expect(bad.mode).toBeUndefined();
  });
});

describe('nonTtyMessage', () => {
  test('points at the headless run path', async () => {
    const { nonTtyMessage } = await import('../src/tui/main.ts');
    const msg = nonTtyMessage();
    expect(msg).toContain('TTY');
    expect(msg).toContain('argonaut run -p');
  });
});

describe('openTui', () => {
  test('boots App with injected term/caps/tui and returns its exit code', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const term = makeTerm();
    const client = makeFakeClient();
    const tui = { theme: 'x' };
    appState.exitCode = 7;

    const code = await openTui({
      cwd: '/repo',
      term,
      caps: CAPS,
      tui,
      client,
      stderr: makeSink() as unknown as NodeJS.WriteStream,
    });

    expect(code).toBe(7);
    expect(term.entered).toBe(1);
    expect(term.exited).toBe(1);
    expect(appState.ctorArgs).not.toBeNull();
    expect(appState.ctorArgs!.client).toBe(client);
    expect(appState.ctorArgs!.term).toBe(term);
    expect(appState.ctorArgs!.caps).toBe(CAPS);
    expect(appState.ctorArgs!.tui).toBe(tui);
  });

  test('applies model/agent/mode selections to the client', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const client = makeFakeClient();

    await openTui({
      cwd: '/repo',
      term: makeTerm(),
      caps: CAPS,
      tui: {},
      client,
      model: 'anthropic/claude',
      agent: 'plan',
      mode: 'accept-edits',
      stderr: makeSink() as unknown as NodeJS.WriteStream,
    });

    expect(clientState.calls).toContain('setModel:anthropic/claude');
    expect(clientState.calls).toContain('setAgent:plan');
    expect(clientState.calls).toContain('setMode:accept-edits');
  });

  test('non-TTY terminal falls back with a headless hint and never enters', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const term = makeTerm(false);
    const err = makeSink();

    const code = await openTui({
      cwd: '/repo',
      term,
      caps: CAPS,
      tui: {},
      client: makeFakeClient(),
      stderr: err as unknown as NodeJS.WriteStream,
    });

    expect(code).toBe(1);
    expect(term.entered).toBe(0);
    expect(err.text()).toContain('argonaut run -p');
  });

  test('forks the requested session and renames the fork', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const client = makeFakeClient();

    await openTui({
      cwd: '/repo',
      term: makeTerm(),
      caps: CAPS,
      tui: {},
      client,
      forkSession: 'sess-src',
      name: 'Forked Work',
      stderr: makeSink() as unknown as NodeJS.WriteStream,
    });

    expect(clientState.calls).toContain('forkSession:sess-src');
    expect(clientState.calls).toContain('renameSession:sess-fork:Forked Work');
  });

  test('names the active session when --name is given without a fork', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const client = makeFakeClient();

    await openTui({
      cwd: '/repo',
      term: makeTerm(),
      caps: CAPS,
      tui: {},
      client,
      sessionId: 'sess-1',
      name: 'Renamed',
      stderr: makeSink() as unknown as NodeJS.WriteStream,
    });

    expect(clientState.calls).toContain('renameSession:sess-1:Renamed');
  });

  test('builds the client from flags when none is injected', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');

    await openTui({
      cwd: '/repo',
      term: makeTerm(),
      caps: CAPS,
      tui: {},
      continueLast: true,
      stderr: makeSink() as unknown as NodeJS.WriteStream,
    });

    expect(clientState.createOpts).not.toBeNull();
    expect(clientState.createOpts!.cwd).toBe('/repo');
    expect(clientState.createOpts!.continueLast).toBe(true);
  });

  test('client construction failure surfaces as an error exit', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    clientState.failCreate = new Error('no provider configured');
    const err = makeSink();

    const code = await openTui({
      cwd: '/repo',
      term: makeTerm(),
      caps: CAPS,
      tui: {},
      stderr: err as unknown as NodeJS.WriteStream,
    });

    expect(code).toBe(1);
    expect(err.text()).toContain('no provider configured');
  });

  test('restores the terminal even when App.run throws', async () => {
    resetState();
    const { openTui } = await import('../src/tui/main.ts');
    const term = makeTerm();
    appState.throwOnRun = new Error('boom');
    const err = makeSink();

    const code = await openTui({
      cwd: '/repo',
      term,
      caps: CAPS,
      tui: {},
      client: makeFakeClient(),
      stderr: err as unknown as NodeJS.WriteStream,
    });

    expect(code).toBe(1);
    expect(term.exited).toBe(1);
    expect(err.text()).toContain('boom');
  });
});
