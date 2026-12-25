/**
 * acp/server — Argonaut as an agent inside an editor, over the Agent Client Protocol
 * (JSON-RPC, one message per line, on stdin and stdout).
 *
 * Each protocol session is one in-process client, the same one the terminal UI uses, so
 * sessions, permissions, MCP servers and hooks behave alike in both.
 */
import { isAbsolute, resolve } from 'node:path';
import type { McpServerConfig } from '../config/schema.ts';
import type { ImagePart, Message, PermissionMode } from '../core/types.ts';
import { isPermissionMode } from '../core/types.ts';
import { INVALID_PARAMS, JsonRpc, METHOD_NOT_FOUND, RpcError } from '../lib/jsonrpc.ts';
import { VERSION } from '../lib/version.ts';
import type { PermissionReply, PermissionRequest } from '../permissions/engine.ts';
import { changedFiles } from '../tools/changed-files.ts';
import { createLocalClient } from '../tui/client.ts';
import type { LocalClientOptions, TuiClient } from '../tui/client.ts';

const PROTOCOL_VERSION = 1;

const MODES: Array<{ id: PermissionMode; name: string; description: string }> = [
  { id: 'ask', name: 'Ask', description: 'Ask before changing files or running commands' },
  { id: 'accept-edits', name: 'Accept edits', description: 'Edit project files without asking' },
  { id: 'plan', name: 'Plan', description: 'Read and plan without changing anything' },
  { id: 'yolo', name: 'Full access', description: 'Do not ask, except for protected files' },
];

const KINDS: Record<string, string> = {
  read: 'read', glob: 'search', grep: 'search', edit: 'edit', multiedit: 'edit', write: 'edit', patch: 'edit',
  shell: 'execute', webfetch: 'fetch', websearch: 'fetch', todo: 'think', plan_enter: 'think',
};

const STOP_REASONS: Record<string, string> = {
  end: 'end_turn', interrupt: 'cancelled', step_cap: 'max_turn_requests', turn_limit: 'max_turn_requests', stuck: 'max_turn_requests',
};

type Input = Record<string, unknown>;
type Update = Record<string, unknown> & { sessionUpdate: string };

interface Session {
  client: TuiClient;
  cwd: string;
}

const text = (value: string) => ({ type: 'text', text: value });

function titleOf(name: string, input: Input): string {
  const about = input.description ?? input.path ?? input.command ?? input.pattern ?? input.query ?? input.url ?? input.agent;
  return typeof about === 'string' ? `${name}: ${about.split('\n')[0]}` : name;
}

/** How a call looks in the editor: its title, kind, files, and the change it makes. */
export function describeCall(callId: string, name: string, input: Input, cwd: string): Record<string, unknown> {
  const files = name === 'read' && typeof input.path === 'string' ? [resolve(cwd, input.path)] : changedFiles(name, input, cwd);
  const edits = Array.isArray(input.edits) ? (input.edits as Input[]) : [input];
  const path = files[0];
  const content = ['edit', 'multiedit', 'write'].includes(name) && path !== undefined
    ? edits.flatMap((e) => {
        const newText = name === 'write' ? e.content : e.new;
        return typeof newText === 'string' ? [{ type: 'diff', path, oldText: typeof e.old === 'string' ? e.old : null, newText }] : [];
      })
    : [];
  return {
    toolCallId: callId,
    title: titleOf(name, input),
    kind: KINDS[name] ?? 'other',
    rawInput: input,
    locations: files.map((path) => ({ path: resolve(cwd, path) })),
    ...(content.length > 0 ? { content } : {}),
  };
}

/** Turn the editor's prompt blocks into text and images. */
export function readPrompt(blocks: any[]): { text: string; images: ImagePart[] } {
  const parts: string[] = [];
  const images: ImagePart[] = [];
  for (const block of blocks) {
    if (block?.type === 'text') parts.push(String(block.text));
    else if (block?.type === 'image' && block.data) {
      images.push({ type: 'image', mime: String(block.mimeType), data: new Uint8Array(Buffer.from(block.data, 'base64')) });
    } else if (block?.type === 'resource' && typeof block.resource?.text === 'string') {
      parts.push(`<file uri="${block.resource.uri}">\n${block.resource.text}\n</file>`);
    } else if (block?.type === 'resource_link') parts.push(String(block.uri).replace(/^file:\/\//, '@'));
  }
  return { text: parts.join('\n'), images };
}

/** The editor's MCP servers, in Argonaut's form. */
export function readServers(servers: any[] = []): Record<string, McpServerConfig> {
  const pairs = (list: any[] = []): Record<string, string> => Object.fromEntries(list.map((e) => [String(e.name), String(e.value)]));
  return Object.fromEntries(
    servers.map((s) => [
      String(s.name),
      s.url ? { url: String(s.url), headers: pairs(s.headers) } : { command: String(s.command), args: s.args ?? [], env: pairs(s.env) },
    ]),
  );
}

export class AcpServer {
  private readonly sessions = new Map<string, Session>();
  readonly rpc: JsonRpc;

  constructor(
    write: (data: string) => void,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly open: (opts: LocalClientOptions) => Promise<TuiClient> = createLocalClient,
  ) {
    this.rpc = new JsonRpc({
      framing: 'lines',
      write,
      onRequest: (method, params) => this.handle(method, params ?? {}),
      onNotification: (method, params) => {
        if (method === 'session/cancel') this.sessions.get(params?.sessionId)?.client.interrupt(params.sessionId);
      },
    });
  }

  close(): void {
    for (const [id, s] of this.sessions) {
      s.client.interrupt(id);
      s.client.dispose();
    }
    this.rpc.close();
  }

  private async handle(method: string, params: any): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: 'argonaut', title: 'Argonaut', version: VERSION },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false },
          },
          authMethods: [],
        };
      case 'authenticate':
        return {};
      case 'session/new': {
        const session = await this.connect(params);
        const { id } = await session.client.createSession({});
        this.attach(id, session);
        return { sessionId: id, modes: this.modes(session) };
      }
      case 'session/load': {
        const session = await this.connect(params, params.sessionId);
        this.attach(params.sessionId, session);
        this.replay(params.sessionId, session, await session.client.activeMessages());
        return { modes: this.modes(session) };
      }
      case 'session/set_mode': {
        if (!isPermissionMode(params.modeId)) throw new RpcError(INVALID_PARAMS, `unknown mode: ${params.modeId}`);
        this.require(params.sessionId).client.setMode(params.modeId);
        return {};
      }
      case 'session/prompt':
        return this.prompt(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  private async connect(params: any, sessionId?: string): Promise<Session> {
    if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)) throw new RpcError(INVALID_PARAMS, 'cwd must be an absolute path');
    const client = await this.open({ cwd: params.cwd, env: this.env, mcpServers: readServers(params.mcpServers), sessionId });
    for (const u of client.config.untrusted ?? []) {
      process.stderr.write(`argonaut: ignoring unapproved settings in ${u.path}; review them with \`argonaut trust\`\n`);
    }
    return { client, cwd: params.cwd };
  }

  private require(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new RpcError(INVALID_PARAMS, `unknown session: ${id}`);
    return session;
  }

  private modes({ client }: Session): unknown {
    const current = client.state().mode;
    return {
      currentModeId: current,
      availableModes: MODES.some((m) => m.id === current) ? MODES : [...MODES, { id: current, name: current }],
    };
  }

  private async prompt(params: any): Promise<unknown> {
    const { client } = this.require(params.sessionId);
    const prompt = readPrompt(Array.isArray(params.prompt) ? params.prompt : []);
    await client.prompt(params.sessionId, prompt.text, prompt.images);
    return { stopReason: STOP_REASONS[client.lastStopReason ?? 'end'] ?? 'end_turn' };
  }

  private update(sessionId: string, update: Update): void {
    this.rpc.notify('session/update', { sessionId, update });
  }

  /** Forward what happens in the client to the editor. */
  private attach(id: string, session: Session): void {
    this.sessions.get(id)?.client.dispose();
    this.sessions.set(id, session);
    const { client, cwd } = session;
    const announced = new Set<string>();
    const withDiff = new Set<string>();
    const announce = (callId: string, name: string, input: Input, status: string): void => {
      const call = describeCall(callId, name, input, cwd);
      this.update(id, announced.has(callId) ? { sessionUpdate: 'tool_call_update', toolCallId: callId, status } : { sessionUpdate: 'tool_call', ...call, status });
      announced.add(callId);
      if (call.content !== undefined) withDiff.add(callId);
    };

    client.bus.on('message.part', (e) => {
      if (e.sessionId !== id || !e.delta) return;
      if (e.part.type === 'text') this.update(id, { sessionUpdate: 'agent_message_chunk', content: text(e.delta) });
      if (e.part.type === 'reasoning') this.update(id, { sessionUpdate: 'agent_thought_chunk', content: text(e.delta) });
    });
    client.bus.on('tool.start', (e) => {
      if (e.sessionId !== id) return;
      announce(e.callId, e.name, e.input, 'in_progress');
      if (e.name === 'todo') this.plan(id, e.input);
    });
    client.bus.on('tool.progress', (e) => {
      if (e.sessionId !== id) return;
      this.update(id, { sessionUpdate: 'tool_call_update', toolCallId: e.callId, content: [{ type: 'content', content: text(e.text) }] });
    });
    client.bus.on('tool.end', (e) => {
      if (e.sessionId !== id) return;
      this.update(id, {
        sessionUpdate: 'tool_call_update',
        toolCallId: e.callId,
        status: e.isError ? 'failed' : 'completed',
        rawOutput: { text: e.output.text },
        // An edit keeps showing its diff.
        ...(e.isError || !withDiff.has(e.callId) ? { content: [{ type: 'content', content: text(e.output.text) }] } : {}),
      });
    });
    client.bus.on('permission.request', (e) => {
      const { callId, input } = e.req.detail as { callId?: string; input?: Input };
      if (e.sessionId === id && callId) announce(callId, e.req.action, input ?? {}, 'pending');
      void this.askPermission(id, session, e.req).then((reply) => client.replyPermission(e.req.id, reply));
    });
    client.bus.on('question.request', (e) => {
      void this.askQuestion(id, e.callId, e.req).then((answer) => client.answerQuestion(e.callId, answer));
    });
  }

  private plan(id: string, input: Input): void {
    const items = Array.isArray(input.items) ? (input.items as Input[]) : [];
    const entries = items
      .filter((t) => t.status !== 'cancelled')
      .map((t) => ({ content: String(t.content), priority: 'medium', status: String(t.status) }));
    this.update(id, { sessionUpdate: 'plan', entries });
  }

  private async askPermission(id: string, session: Session, req: PermissionRequest): Promise<PermissionReply> {
    const { callId = req.id, input = {} } = req.detail as { callId?: string; input?: Input };
    const always = req.pattern === '*' ? req.action : req.pattern;
    try {
      const { outcome } = await this.rpc.request('session/request_permission', {
        sessionId: id,
        toolCall: { ...describeCall(callId, req.action, input, session.cwd), status: 'pending' },
        options: [
          { optionId: 'once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: `Always allow ${always}`, kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      return outcome?.outcome === 'selected' && (outcome.optionId === 'once' || outcome.optionId === 'always') ? outcome.optionId : 'reject';
    } catch {
      return 'reject';
    }
  }

  /** The protocol has no question dialog, so a question is shown as a choice between its options. */
  private async askQuestion(id: string, callId: string, req: { header: string; text: string; options?: string[] }): Promise<{ selected: string[]; freeText?: string }> {
    const options = req.options ?? [];
    const unanswered = { selected: [], freeText: 'The user did not answer. Use your judgement, or ask in your reply.' };
    if (options.length === 0) return unanswered;
    try {
      const { outcome } = await this.rpc.request('session/request_permission', {
        sessionId: id,
        toolCall: { toolCallId: callId, title: `${req.header}: ${req.text}`, kind: 'think', status: 'pending' },
        options: options.map((name, i) => ({ optionId: String(i), name, kind: 'allow_once' })),
      });
      const picked = outcome?.outcome === 'selected' ? options[Number(outcome.optionId)] : undefined;
      return picked === undefined ? unanswered : { selected: [picked] };
    } catch {
      return unanswered;
    }
  }

  /** Show a loaded session's conversation in the editor. */
  private replay(id: string, session: Session, messages: Message[]): void {
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type === 'text' && (message.role === 'user' || message.role === 'assistant')) {
          const sessionUpdate = message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk';
          this.update(id, { sessionUpdate, content: text(part.text) });
        } else if (part.type === 'tool_call') {
          this.update(id, { sessionUpdate: 'tool_call', ...describeCall(part.id, part.name, part.input, session.cwd), status: 'completed' });
        } else if (part.type === 'tool_result' && part.isError) {
          this.update(id, { sessionUpdate: 'tool_call_update', toolCallId: part.callId, status: 'failed' });
        }
      }
    }
  }
}

/** Serve on stdin and stdout until the editor closes the connection. */
export async function acpMain(opts: { env: NodeJS.ProcessEnv }): Promise<number> {
  // Stdout carries the protocol; nothing else may write to it.
  console.log = console.info = console.debug = console.error;
  const server = new AcpServer((data) => void process.stdout.write(data), opts.env);
  for await (const chunk of process.stdin as unknown as AsyncIterable<Uint8Array>) server.rpc.receive(chunk);
  server.close();
  return 0;
}
