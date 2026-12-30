import { describe, expect, test } from 'bun:test';
import { buildContext } from '../src/core/context.ts';
import type { Message, SessionMeta } from '../src/core/types.ts';
import type { LoadedConfig } from '../src/config/schema.ts';
import type { ResolvedAgent } from '../src/core/agents.ts';
import type { Skill } from '../src/core/skills.ts';
import type { SessionStore } from '../src/storage/sessions.ts';
import type { Tool, ToolRegistry } from '../src/tools/interface.ts';

let seq = 0;

function msg(role: Message['role'], text: string, sessionId = 'ses_1'): Message {
  seq += 1;
  return {
    id: `msg_${seq}`,
    sessionId,
    role,
    parts: [{ type: 'text', text }],
    createdAt: 1_700_000_000_000 + seq,
  };
}

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'ses_1',
    projectDir: '/repo',
    title: 'demo',
    agent: 'build',
    model: 'fake/model',
    createdAt: 1,
    updatedAt: 2,
    archived: false,
    ...overrides,
  };
}

function agent(overrides: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return { name: 'build', mode: 'primary', source: 'builtin', ...overrides };
}

function cfg(overrides: Partial<LoadedConfig['config']> = {}): LoadedConfig {
  return { config: { ...overrides }, layers: [], invalidKeys: [] };
}

function store(messages: Message[]): SessionStore {
  return {
    getMessages: async () => messages,
  } as unknown as SessionStore;
}

function tool(name: string, description = `${name} tool`): Tool {
  return {
    name,
    description,
    schema: { type: 'object', properties: {} },
    execute: async () => ({ text: '' }),
  };
}

function registry(tools: Tool[]): ToolRegistry {
  return {
    list: () => tools,
    get: (name: string) => tools.find((t) => t.name === name),
    add: () => {},
    schemas: () => [],
  } as unknown as ToolRegistry;
}

describe('buildContext', () => {
  test('assembles system blocks in stable order', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ description: 'Builds things.' }),
      store: store([msg('user', 'hi')]),
      cfg: cfg({ permissions: { rules: [{ action: 'shell', pattern: 'git push *', effect: 'ask' }] } }),
      instructions: ['Always run tests.'],
      skills: [{ name: 'review', description: 'Code review', body: 'x', dir: '/s' }],
      cwd: '/repo',
      tools: registry([]),
    });

    expect(ctx.system.length).toBe(4);
    expect(ctx.system[0]).toContain('Argonaut');
    expect(ctx.system[0]).toContain('build');
    expect(ctx.system[0]).toContain('/repo');
    expect(ctx.system[1]).toContain('Always run tests.');
    expect(ctx.system[2]).toContain('ask: shell(git push *)');
    expect(ctx.system[3]).toContain('review');
  });

  test('omits empty optional blocks', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg(),
      instructions: ['   '],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.system.length).toBe(1);
    expect(ctx.messages).toEqual([]);
  });

  test('merges agent permission rules after config rules', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ permissions: [{ action: 'edit', pattern: 'src/**', effect: 'allow' }] }),
      store: store([]),
      cfg: cfg({ permissions: { rules: [{ action: 'shell', pattern: 'ls', effect: 'allow' }] } }),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    const rules = ctx.system[1]!;
    expect(rules.indexOf('shell(ls)')).toBeLessThan(rules.indexOf('edit(src/**)'));
  });

  test('filters tools by agent allow list', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ tools: ['read', 'edit'] }),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([tool('read'), tool('edit'), tool('shell')]),
    });
    expect(ctx.tools.map((t) => t.name)).toEqual(['read', 'edit']);
  });

  test('supports wildcard allow patterns', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ tools: ['task_*'] }),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([tool('task_output'), tool('task_stop'), tool('read')]),
    });
    expect(ctx.tools.map((t) => t.name)).toEqual(['task_output', 'task_stop']);
  });

  test('disallowed tools win over allow list', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ tools: ['read', 'shell'], disallowed_tools: ['shell'] }),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([tool('read'), tool('shell')]),
    });
    expect(ctx.tools.map((t) => t.name)).toEqual(['read']);
  });

  test('exposes tool description and schema verbatim', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([tool('read', 'Read a file')]),
    });
    expect(ctx.tools[0]).toEqual({
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: {} },
    });
  });

  test('sends the whole live transcript, however small keepTokens is', async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 40; i++) messages.push(msg(i % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(400)));

    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store(messages),
      cfg: cfg({ compaction: { keepTokens: 500 } }),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });

    expect(ctx.messages.map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });

  test('always keeps at least the final message', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([msg('user', 'y'.repeat(10_000))]),
      cfg: cfg({ compaction: { keepTokens: 10 } }),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.messages.length).toBe(1);
  });

  test('over the hard limit, keeps the latest request and the newest messages', async () => {
    const request = msg('user', 'the actual task');
    const messages: Message[] = [msg('user', 'older'), request];
    for (let i = 0; i < 40; i++) messages.push(msg('assistant', 'x'.repeat(400)));

    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store(messages),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
      limitTokens: 500,
    });

    expect(ctx.messages[0]!.id).toBe(request.id);
    expect(ctx.messages.length).toBeLessThan(8);
    expect(ctx.messages.at(-1)!.id).toBe(messages.at(-1)!.id);
  });

  test('starts from the latest compaction summary, sent as a user message', async () => {
    const summary: Message = {
      id: 'msg_sum',
      sessionId: 'ses_1',
      role: 'system',
      agent: 'compaction',
      parts: [{ type: 'text', text: '## Compacted conversation summary\nearlier work' }],
      createdAt: 2,
    };
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([msg('user', 'old'), summary, msg('assistant', 'new')]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.messages.length).toBe(2);
    expect(ctx.messages[0]!.role).toBe('user');
    expect(JSON.stringify(ctx.messages[0])).toContain('earlier work');
  });

  test('uses a custom agent body as its role prompt', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ body: 'Only ever write haiku.' }),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.system.join('\n')).toContain('Only ever write haiku.');
  });

  test('drops leading orphaned tool results after windowing', async () => {
    const call: Message = {
      id: 'msg_call',
      sessionId: 'ses_1',
      role: 'assistant',
      parts: [{ type: 'tool_call', id: 'tool_1', name: 'read', input: { path: 'a' } }],
      createdAt: 1,
    };
    const result: Message = {
      id: 'msg_result',
      sessionId: 'ses_1',
      role: 'tool',
      parts: [{ type: 'tool_result', callId: 'tool_1', output: { text: 'z'.repeat(2000) } }],
      createdAt: 2,
    };
    const tail = msg('user', 'next');

    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([call, result, tail]),
      cfg: cfg(),
      limitTokens: 100,
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });

    expect(ctx.messages.at(-1)!.id).toBe(tail.id);
    expect(ctx.messages[0]!.role).not.toBe('tool');
    expect(ctx.messages.map((m) => m.id)).not.toContain(call.id);
  });

  test('counts tokens from system and message text', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([msg('user', 'a'.repeat(400))]),
      cfg: cfg(),
      instructions: ['b'.repeat(400)],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    // 400 chars message + 400 chars instruction block + the identity block
    const identity = ctx.system[0]!.length / 4;
    expect(ctx.approxTokens - identity).toBeGreaterThan(199);
    expect(ctx.approxTokens - identity).toBeLessThan(220);
  });

  test('hides non user-invocable skills from the index', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [
        { name: 'visible', body: '', dir: '/s' },
        { name: 'hidden', body: '', dir: '/s', userInvocable: false },
      ],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.system.join('\n')).toContain('visible');
    expect(ctx.system.join('\n')).not.toContain('hidden');
  });

  test('renders tool calls and results into the token estimate', async () => {
    const call: Message = {
      id: 'msg_c',
      sessionId: 'ses_1',
      role: 'assistant',
      parts: [{ type: 'tool_call', id: 'tool_1', name: 'read', input: { path: 'a.ts' } }],
      createdAt: 1,
    };
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([call]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    expect(ctx.approxTokens).toBeGreaterThan(0);
    expect(ctx.messages.length).toBe(1);
  });

  test('supports wildcard disallow patterns', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent({ disallowed_tools: ['task_*'] }),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([tool('task_output'), tool('task_stop'), tool('read')]),
    });
    expect(ctx.tools.map((t) => t.name)).toEqual(['read']);
  });

  test('includes managed denies in the permission block', async () => {
    const ctx = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg({
        permissions: {
          managed_denies: [{ action: 'shell', pattern: 'rm -rf *', effect: 'deny' }],
          rules: [{ action: 'shell', pattern: 'ls', effect: 'allow' }],
        },
      }),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    const rules = ctx.system[1]!;
    expect(rules).toContain('deny: shell(rm -rf *)');
    // managed denies are listed before ordinary rules
    expect(rules.indexOf('rm -rf')).toBeLessThan(rules.indexOf('shell(ls)'));
  });

  test('counts tool schemas toward the token estimate', async () => {
    const big = tool('read', 'r'.repeat(400));
    const withoutTools = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([]),
    });
    const withTools = await buildContext({
      session: session(),
      agent: agent(),
      store: store([]),
      cfg: cfg(),
      instructions: [],
      skills: [],
      cwd: '/repo',
      tools: registry([big]),
    });
    expect(withTools.approxTokens).toBeGreaterThan(withoutTools.approxTokens);
  });
});
