import { describe, expect, test } from 'bun:test';
import type { SessionMeta } from '../src/core/types.ts';
import {
  clearCommand,
  copyCommand,
  describeSession,
  exportCommand,
  forkCommand,
  newCommand,
  parseFormat,
  registerSessionCommands,
  renameCommand,
  resolveSessionRef,
  resumeCommand,
  sessionCommands,
  sessionsCommand,
  tokenize,
  type SlashApp,
  type SlashClient,
  type SlashCommand,
  type SlashCtx,
} from '../src/tui/commands/session.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'ses_1',
    projectDir: '/tmp/proj',
    title: 'First session',
    agent: 'build',
    model: 'anthropic/claude-sonnet-4',
    createdAt: 1_000,
    updatedAt: 2_000,
    archived: false,
    ...overrides,
  };
}

interface FakeClient extends SlashClient {
  calls: string[];
  sessions: SessionMeta[];
  exports: Array<{ id: string; fmt: 'markdown' | 'json' }>;
  renames: Array<{ id: string; title: string }>;
  created: Array<{ agent?: string; model?: string; parentId?: string }>;
}

function fakeClient(initial: SessionMeta[] = []): FakeClient {
  const sessions = initial.slice();
  const calls: string[] = [];
  const exports: Array<{ id: string; fmt: 'markdown' | 'json' }> = [];
  const renames: Array<{ id: string; title: string }> = [];
  const created: Array<{ agent?: string; model?: string; parentId?: string }> = [];
  let seq = 0;

  const client: FakeClient = {
    calls,
    sessions,
    exports,
    renames,
    created,
    currentSessionId: sessions[0]?.id,
    async createSession(opts) {
      calls.push('createSession');
      created.push(opts);
      const m = meta({ id: `ses_new${++seq}`, title: '', updatedAt: 5_000 + seq });
      sessions.push(m);
      return m;
    },
    async resumeSession(id) {
      calls.push(`resumeSession:${id}`);
      const found = sessions.find((s) => s.id === id);
      if (!found) throw new Error(`missing ${id}`);
      return { meta: found, messages: [] };
    },
    async listSessions() {
      calls.push('listSessions');
      return sessions.slice();
    },
    async renameSession(id, title) {
      calls.push(`renameSession:${id}:${title}`);
      renames.push({ id, title });
      const found = sessions.find((s) => s.id === id);
      if (found) found.title = title;
    },
    async forkSession(id) {
      calls.push(`forkSession:${id}`);
      const parent = sessions.find((s) => s.id === id);
      const m = meta({
        id: `ses_fork${++seq}`,
        title: parent?.title ?? '',
        forkOf: id,
        updatedAt: 9_000 + seq,
      });
      sessions.push(m);
      return m;
    },
    async exportSession(id, fmt) {
      calls.push(`exportSession:${id}:${fmt}`);
      exports.push({ id, fmt });
      return fmt === 'json' ? `{"id":"${id}"}` : `# ${id}`;
    },
  };
  return client;
}

interface FakeApp extends SlashApp {
  switched: string[];
  cleared: number;
  clipboardWrites: string[];
}

function fakeApp(overrides: Partial<SlashApp> = {}): FakeApp {
  const switched: string[] = [];
  const clipboardWrites: string[] = [];
  const app: FakeApp = {
    switched,
    cleared: 0,
    clipboardWrites,
    async switchSession(id) {
      switched.push(id);
    },
    clearTimeline() {
      app.cleared++;
    },
    async copyToClipboard(text) {
      clipboardWrites.push(text);
    },
    ...overrides,
  };
  return app;
}

function ctxFor(client: SlashClient, app: SlashApp = fakeApp()): { ctx: SlashCtx; out: string[] } {
  const out: string[] = [];
  return { ctx: { app, client, print: (t) => out.push(t) }, out };
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

describe('tokenize', () => {
  test('splits on whitespace', () => {
    expect(tokenize('  a  b\tc\n')).toEqual(['a', 'b', 'c']);
  });

  test('honours quotes and keeps spaces inside them', () => {
    expect(tokenize('"hello world" second')).toEqual(['hello world', 'second']);
    expect(tokenize("'a b' c")).toEqual(['a b', 'c']);
  });

  test('preserves empty quoted tokens', () => {
    expect(tokenize('"" x')).toEqual(['', 'x']);
  });

  test('returns [] for blank input', () => {
    expect(tokenize('   ')).toEqual([]);
  });
});

describe('parseFormat', () => {
  test('defaults to markdown', () => {
    expect(parseFormat(undefined)).toBe('markdown');
    expect(parseFormat('')).toBe('markdown');
    expect(parseFormat('bogus')).toBe('markdown');
  });

  test('recognises json and markdown aliases', () => {
    expect(parseFormat('json')).toBe('json');
    expect(parseFormat('JSON')).toBe('json');
    expect(parseFormat('md')).toBe('markdown');
    expect(parseFormat('markdown')).toBe('markdown');
  });
});

describe('describeSession', () => {
  test('marks the current session and shows the title', () => {
    const line = describeSession(meta(), 'ses_1');
    expect(line.startsWith('* ')).toBe(true);
    expect(line).toContain('ses_1');
    expect(line).toContain('First session');
  });

  test('falls back to (untitled) and annotates flags', () => {
    const line = describeSession(meta({ title: '  ', archived: true, forkOf: 'ses_0' }), 'ses_other');
    expect(line.startsWith('  ')).toBe(true);
    expect(line).toContain('(untitled)');
    expect(line).toContain('archived');
    expect(line).toContain('fork of ses_0');
  });
});

describe('resolveSessionRef', () => {
  const sessions = [meta({ id: 'ses_aaa', title: 'Alpha' }), meta({ id: 'ses_abb', title: 'Beta' })];

  test('exact id wins', () => {
    expect(resolveSessionRef('ses_aaa', sessions)).toBe('ses_aaa');
  });

  test('unique prefix resolves', () => {
    expect(resolveSessionRef('ses_aa', sessions)).toBe('ses_aaa');
  });

  test('ambiguous prefix returns null', () => {
    expect(resolveSessionRef('ses_a', sessions)).toBeNull();
  });

  test('title match is case-insensitive', () => {
    expect(resolveSessionRef('beta', sessions)).toBe('ses_abb');
  });

  test('unknown ref returns null', () => {
    expect(resolveSessionRef('nope', sessions)).toBeNull();
    expect(resolveSessionRef('   ', sessions)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* /new                                                                */
/* ------------------------------------------------------------------ */

describe('/new', () => {
  test('creates a session and switches to it', async () => {
    const client = fakeClient();
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await newCommand.run('', ctx);

    expect(client.created).toHaveLength(1);
    expect(app.switched).toEqual(['ses_new1']);
    expect(out.join('\n')).toContain('Started new session ses_new1');
    expect(client.renames).toHaveLength(0);
  });

  test('renames the new session when a title is supplied', async () => {
    const client = fakeClient();
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await newCommand.run('  My Title  ', ctx);

    expect(client.renames).toEqual([{ id: 'ses_new1', title: 'My Title' }]);
    expect(out.join('\n')).toContain('My Title');
  });
});

/* ------------------------------------------------------------------ */
/* /clear                                                              */
/* ------------------------------------------------------------------ */

describe('/clear', () => {
  test('clears the timeline via the app hook', async () => {
    const app = fakeApp();
    const { ctx, out } = ctxFor(fakeClient(), app);

    await clearCommand.run('', ctx);

    expect(app.cleared).toBe(1);
    expect(out).toEqual(['Cleared conversation']);
  });

  test('falls back to timeline.clear()', async () => {
    let cleared = 0;
    const app: SlashApp = { timeline: { clear: () => void cleared++ } };
    const { ctx } = ctxFor(fakeClient(), app);

    await clearCommand.run('', ctx);

    expect(cleared).toBe(1);
  });

  test('is a no-op when the host exposes no timeline', async () => {
    const { ctx, out } = ctxFor(fakeClient(), {});
    await clearCommand.run('', ctx);
    expect(out).toEqual(['Cleared conversation']);
  });
});

/* ------------------------------------------------------------------ */
/* /sessions                                                           */
/* ------------------------------------------------------------------ */

describe('/sessions', () => {
  test('lists non-archived sessions newest-first with a current marker', async () => {
    const client = fakeClient([
      meta({ id: 'ses_old', title: 'Old', updatedAt: 100 }),
      meta({ id: 'ses_new', title: 'New', updatedAt: 900 }),
      meta({ id: 'ses_arch', title: 'Archived', archived: true, updatedAt: 500 }),
    ]);
    client.currentSessionId = 'ses_new';
    const { ctx, out } = ctxFor(client);

    await sessionsCommand.run('', ctx);

    const lines = out.join('\n').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('ses_new');
    expect(lines[0]?.startsWith('* ')).toBe(true);
    expect(lines[1]).toContain('ses_old');
    expect(out.join('\n')).not.toContain('ses_arch');
  });

  test('--all includes archived sessions', async () => {
    const client = fakeClient([
      meta({ id: 'ses_a', updatedAt: 100 }),
      meta({ id: 'ses_b', archived: true, updatedAt: 200 }),
    ]);
    const { ctx, out } = ctxFor(client);

    await sessionsCommand.run('--all', ctx);

    expect(out.join('\n')).toContain('ses_b');
    expect(out.join('\n')).toContain('archived');
  });

  test('prints a hint when there are no sessions', async () => {
    const { ctx, out } = ctxFor(fakeClient());
    await sessionsCommand.run('', ctx);
    expect(out.join('\n')).toContain('No sessions yet');
  });
});

/* ------------------------------------------------------------------ */
/* /resume                                                             */
/* ------------------------------------------------------------------ */
describe('/resume', () => {
  test('resumes by id and switches the app', async () => {
    const client = fakeClient([meta({ id: 'ses_x', title: 'X' })]);
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await resumeCommand.run('ses_x', ctx);

    expect(client.calls).toContain('resumeSession:ses_x');
    expect(app.switched).toEqual(['ses_x']);
    expect(out.join('\n')).toContain('Resumed ses_x');
  });

  test('resumes by unique title', async () => {
    const client = fakeClient([meta({ id: 'ses_x', title: 'Refactor' })]);
    const app = fakeApp();
    const { ctx } = ctxFor(client, app);

    await resumeCommand.run('refactor', ctx);

    expect(app.switched).toEqual(['ses_x']);
  });

  test('reports an unknown reference without switching', async () => {
    const client = fakeClient([meta({ id: 'ses_x' })]);
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await resumeCommand.run('nope', ctx);

    expect(app.switched).toEqual([]);
    expect(out.join('\n')).toContain('No unique session matches "nope"');
  });

  test('prints usage with no argument', async () => {
    const { ctx, out } = ctxFor(fakeClient());
    await resumeCommand.run('   ', ctx);
    expect(out.join('\n')).toContain('Usage: /resume');
  });
});

/* ------------------------------------------------------------------ */
/* /rename                                                             */
/* ------------------------------------------------------------------ */

describe('/rename', () => {
  test('renames the active session', async () => {
    const client = fakeClient([meta({ id: 'ses_cur', title: 'Old' })]);
    client.currentSessionId = 'ses_cur';
    const { ctx, out } = ctxFor(client);

    await renameCommand.run('New Title', ctx);

    expect(client.renames).toEqual([{ id: 'ses_cur', title: 'New Title' }]);
    expect(out.join('\n')).toContain('Renamed ses_cur to "New Title"');
  });

  test('prefers the app session id over the client one', async () => {
    const client = fakeClient([meta({ id: 'ses_client' })]);
    client.currentSessionId = 'ses_client';
    const app = fakeApp({ sessionId: 'ses_app' });
    const { ctx } = ctxFor(client, app);

    await renameCommand.run('T', ctx);

    expect(client.renames[0]?.id).toBe('ses_app');
  });

  test('prints usage with no title', async () => {
    const { ctx, out } = ctxFor(fakeClient([meta()]));
    await renameCommand.run('', ctx);
    expect(out.join('\n')).toContain('Usage: /rename');
  });

  test('reports when there is no active session', async () => {
    const client = fakeClient();
    const { ctx, out } = ctxFor(client);
    await renameCommand.run('T', ctx);
    expect(out.join('\n')).toContain('No active session to rename');
  });
});

/* ------------------------------------------------------------------ */
/* /fork                                                               */
/* ------------------------------------------------------------------ */

describe('/fork', () => {
  test('forks the active session and switches to the fork', async () => {
    const client = fakeClient([meta({ id: 'ses_cur', title: 'Base' })]);
    client.currentSessionId = 'ses_cur';
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await forkCommand.run('', ctx);

    expect(client.calls).toContain('forkSession:ses_cur');
    expect(app.switched).toEqual(['ses_fork1']);
    expect(out.join('\n')).toContain('Forked ses_cur → ses_fork1');
  });

  test('renames the fork when a title is given', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const { ctx } = ctxFor(client);

    await forkCommand.run('Branch', ctx);

    expect(client.renames).toEqual([{ id: 'ses_fork1', title: 'Branch' }]);
  });

  test('reports when there is no active session', async () => {
    const { ctx, out } = ctxFor(fakeClient());
    await forkCommand.run('', ctx);
    expect(out.join('\n')).toContain('No active session to fork');
  });
});

/* ------------------------------------------------------------------ */
/* /export                                                             */
/* ------------------------------------------------------------------ */

describe('/export', () => {
  test('defaults to markdown and prints the payload', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const { ctx, out } = ctxFor(client);

    await exportCommand.run('', ctx);

    expect(client.exports).toEqual([{ id: 'ses_cur', fmt: 'markdown' }]);
    expect(out).toEqual(['# ses_cur']);
  });

  test('honours the json format token', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const { ctx, out } = ctxFor(client);

    await exportCommand.run('json', ctx);

    expect(client.exports).toEqual([{ id: 'ses_cur', fmt: 'json' }]);
    expect(out).toEqual(['{"id":"ses_cur"}']);
  });

  test('reports when there is no active session', async () => {
    const { ctx, out } = ctxFor(fakeClient());
    await exportCommand.run('', ctx);
    expect(out.join('\n')).toContain('No active session to export');
  });
});

/* ------------------------------------------------------------------ */
/* /copy                                                               */
/* ------------------------------------------------------------------ */

describe('/copy', () => {
  test('copies the export to the clipboard', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const app = fakeApp();
    const { ctx, out } = ctxFor(client, app);

    await copyCommand.run('json', ctx);

    expect(app.clipboardWrites).toEqual(['{"id":"ses_cur"}']);
    expect(out.join('\n')).toContain('Copied json export of ses_cur to clipboard');
  });

  test('uses clipboard.write when copyToClipboard is absent', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const written: string[] = [];
    const app: SlashApp = { clipboard: { write: (t) => void written.push(t) } };
    const { ctx } = ctxFor(client, app);

    await copyCommand.run('', ctx);

    expect(written).toEqual(['# ses_cur']);
  });

  test('prints the payload when no clipboard exists', async () => {
    const client = fakeClient([meta({ id: 'ses_cur' })]);
    client.currentSessionId = 'ses_cur';
    const { ctx, out } = ctxFor(client, {});

    await copyCommand.run('', ctx);

    expect(out).toEqual(['# ses_cur']);
  });

  test('reports when there is no active session', async () => {
    const { ctx, out } = ctxFor(fakeClient());
    await copyCommand.run('', ctx);
    expect(out.join('\n')).toContain('No active session to copy');
  });
});

/* ------------------------------------------------------------------ */
/* registration                                                        */
/* ------------------------------------------------------------------ */

describe('registerSessionCommands', () => {
  test('registers all eight commands', () => {
    const registered: SlashCommand[] = [];
    registerSessionCommands({ register: (c) => registered.push(c) });

    expect(registered.map((c) => c.name)).toEqual([
      'new',
      'clear',
      'sessions',
      'resume',
      'rename',
      'fork',
      'export',
      'copy',
    ]);
    expect(registered).toEqual(sessionCommands);
  });

  test('every command has a description and a run function', () => {
    for (const cmd of sessionCommands) {
      expect(cmd.description.length).toBeGreaterThan(0);
      expect(typeof cmd.run).toBe('function');
    }
  });
});
