/**
 * mcp/manager — connects to the configured MCP servers and offers their tools.
 *
 * Servers start together in the background, so a slow or broken one delays only the
 * first request, for a bounded time, and never stops the session. Their tools are named
 * `mcp__<server>__<tool>`, the form permission rules and other agents use.
 */
import { createHash } from 'node:crypto';
import type { McpServerConfig } from '../config/schema.ts';
import type { ImagePart, ToolOutput } from '../core/types.ts';
import { VERSION } from '../lib/version.ts';
import type { Tool, ToolRegistry } from '../tools/interface.ts';
import { httpTransport, stdioTransport } from './transport.ts';
import type { McpTransport } from './transport.ts';

const PROTOCOL_VERSION = '2025-06-18';
const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
/** Providers reject longer tool names. */
const MAX_NAME = 64;
const MAX_PAGES = 50;

export interface McpStatus {
  name: string;
  state: 'connecting' | 'ready' | 'failed' | 'off';
  /** The command or address, without its arguments' values. */
  where: string;
  tools: string[];
  error?: string;
}

interface RemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

interface Server {
  status: McpStatus;
  config: McpServerConfig;
  transport?: McpTransport;
  tools: RemoteTool[];
}

/** Expand `{env:NAME}`, `${NAME}` and `${NAME:-default}` in a server's settings. */
export function expandEnv(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return text
    .replace(/\{env:([A-Za-z_]\w*)\}/g, (_, name: string) => env[name] ?? '')
    .replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => env[name] || (fallback ?? ''));
}

function expandAll(map: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, expandEnv(String(v), env)]));
}

export function toolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
  if (name.length <= MAX_NAME) return name;
  return `${name.slice(0, MAX_NAME - 9)}_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

/** Turn a tool result's content into text and images. */
export function readResult(result: any): ToolOutput {
  const text: string[] = [];
  const attachments: ImagePart[] = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === 'text') text.push(String(item.text));
    else if (item?.type === 'image') attachments.push({ type: 'image', mime: String(item.mimeType), data: new Uint8Array(Buffer.from(String(item.data), 'base64')) });
    else if (item?.type === 'resource' && typeof item.resource?.text === 'string') text.push(`${item.resource.uri}\n${item.resource.text}`);
    else if (item?.type === 'resource_link') text.push(`${item.name ?? 'resource'}: ${item.uri}`);
    else text.push(`[${item?.type ?? 'unknown'} content is not supported]`);
  }
  if (text.length === 0 && result?.structuredContent !== undefined) text.push(JSON.stringify(result.structuredContent, null, 2));
  if (text.length === 0 && attachments.length === 0) text.push('[no output]');
  return attachments.length > 0 ? { text: text.join('\n\n'), attachments } : { text: text.join('\n\n') };
}

export class McpManager {
  private readonly servers = new Map<string, Server>();
  private starting: Promise<unknown> = Promise.resolve();

  constructor(
    configs: Record<string, McpServerConfig> | undefined,
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    for (const [name, config] of Object.entries(configs ?? {})) {
      const off = config.enabled === false;
      const where = config.url ?? config.command ?? '';
      this.servers.set(name, { config, tools: [], status: { name, state: off ? 'off' : 'connecting', where, tools: [] } });
    }
  }

  start(): this {
    const wanted = [...this.servers.values()].filter((s) => s.status.state === 'connecting');
    this.starting = Promise.all(wanted.map((s) => this.connect(s)));
    return this;
  }

  /** Resolves once every server is connected or has failed. Never rejects. */
  async ready(): Promise<void> {
    await this.starting;
  }

  status(): McpStatus[] {
    return [...this.servers.values()].map((s) => ({ ...s.status, tools: s.tools.map((t) => t.name) }));
  }

  close(): void {
    for (const s of this.servers.values()) s.transport?.close();
  }

  private async connect(server: Server): Promise<void> {
    const { config, status } = server;
    const timeoutMs = config.timeoutMs ?? CONNECT_TIMEOUT_MS;
    try {
      const onNotification = (method: string): void => {
        if (method === 'notifications/tools/list_changed') void this.loadTools(server, timeoutMs).catch(() => undefined);
      };
      if (config.url !== undefined) {
        const headers = expandAll(config.headers, this.env);
        server.transport = httpTransport(expandEnv(config.url, this.env), { headers, onNotification });
      } else if (config.command !== undefined) {
        const command = [config.command, ...(config.args ?? [])].map((part) => expandEnv(part, this.env));
        server.transport = stdioTransport(command, { cwd: this.cwd, env: expandAll(config.env, this.env), onNotification });
      } else {
        throw new Error('needs a "command" or a "url"');
      }
      const { transport } = server;
      await transport.request(
        'initialize',
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'argonaut', version: VERSION } },
        { timeoutMs },
      );
      await transport.notify('notifications/initialized');
      await this.loadTools(server, timeoutMs);
      status.state = 'ready';
      void transport.closed.then((reason) => {
        status.state = 'failed';
        status.error = reason;
      });
    } catch (err) {
      status.state = 'failed';
      status.error = err instanceof Error ? err.message : String(err);
      server.transport?.close();
    }
  }

  private async loadTools(server: Server, timeoutMs: number): Promise<void> {
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await server.transport!.request('tools/list', cursor ? { cursor } : {}, { timeoutMs });
      tools.push(...((result?.tools ?? []) as RemoteTool[]).filter((t) => typeof t?.name === 'string'));
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    server.tools = tools;
  }

  /** Add the connected servers' tools to `registry`, skipping any already there. */
  addTo(registry: ToolRegistry): void {
    for (const server of this.servers.values()) {
      if (server.status.state !== 'ready') continue;
      for (const remote of server.tools) {
        const tool = this.wrap(server, remote);
        if (registry.get(tool.name)) continue;
        try {
          registry.add(tool);
        } catch {
          // A malformed schema costs that one tool, not the session.
        }
      }
    }
  }

  private wrap(server: Server, remote: RemoteTool): Tool {
    const { status, config } = server;
    const readOnly = remote.annotations?.readOnlyHint === true;
    return {
      name: toolName(status.name, remote.name),
      description: remote.description?.trim() || `${remote.name} from the ${status.name} MCP server`,
      schema: { type: 'object', ...remote.inputSchema },
      isReadOnly: readOnly,
      concurrencySafe: readOnly,
      deferrable: true,
      execute: async (input, ctx) => {
        if (status.state !== 'ready') throw new Error(`MCP server ${status.name} is not connected: ${status.error ?? status.state}`);
        const result = await server.transport!.request(
          'tools/call',
          { name: remote.name, arguments: input },
          { timeoutMs: config.timeoutMs ?? CALL_TIMEOUT_MS, signal: ctx.signal },
        );
        const output = readResult(result);
        if (result?.isError === true) throw new Error(output.text);
        return output;
      },
    };
  }
}
