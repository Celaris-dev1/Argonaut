/**
 * lsp — errors from language servers, right after the agent edits a file.
 *
 * A server is started the first time a file it handles is edited, and reused for the
 * rest of the process. Servers are found on PATH or in `node_modules/.bin`; nothing is
 * downloaded. Everything here is best effort: a missing, slow or crashing server means
 * no diagnostics, never a failed edit.
 */
import { readFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { FileCommand, FileCommands } from '../config/extensions.ts';
import { resolveFileCommands } from '../config/extensions.ts';
import { startRpcProcess } from '../lib/rpc-process.ts';
import type { RpcProcess } from '../lib/rpc-process.ts';
import { findProgram } from './format.ts';

const BUILTINS: Record<string, FileCommand> = {
  typescript: {
    command: ['typescript-language-server', '--stdio'],
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  },
  pyright: { command: ['pyright-langserver', '--stdio'], extensions: ['.py', '.pyi'] },
  gopls: { command: ['gopls'], extensions: ['.go'] },
  rust: { command: ['rust-analyzer'], extensions: ['.rs'] },
  clangd: { command: ['clangd'], extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp'] },
};

const LANGUAGE_IDS: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp',
};

const START_TIMEOUT_MS = 20_000;
/** The first answer from a server includes loading the project. */
const FIRST_WAIT_MS = 10_000;
const WAIT_MS = 3_000;
/** Servers publish in bursts: quick syntax errors, then type errors. */
const SETTLE_MS = 350;
const MAX_REPORTED = 20;
const ERROR = 1;

interface Diagnostic {
  range: { start: { line: number; character: number } };
  severity?: number;
  message: string;
}

class Server {
  private readonly versions = new Map<string, number>();
  private readonly published = new Map<string, Diagnostic[]>();
  private readonly listeners = new Set<(uri: string) => void>();
  private answered = false;

  private constructor(private readonly proc: RpcProcess) {}

  static async start(command: string[], root: string, env?: Record<string, string>): Promise<Server> {
    let server: Server | undefined;
    const proc = startRpcProcess(command, {
      cwd: root,
      env: { ...process.env, ...env },
      framing: 'headers',
      // Servers ask for settings and capabilities; "nothing special" is a valid answer.
      onRequest: (method, params) => (method === 'workspace/configuration' ? (params?.items ?? []).map(() => null) : null),
      onNotification: (method, params) => {
        if (method !== 'textDocument/publishDiagnostics' || !server) return;
        const path = keyOf(params.uri);
        server.published.set(path, params.diagnostics ?? []);
        for (const listener of server.listeners) listener(path);
      },
    });
    server = new Server(proc);
    const rootUri = pathToFileURL(root).href;
    try {
      await proc.rpc.request(
        'initialize',
        {
          processId: process.pid,
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: 'project' }],
          capabilities: {
            textDocument: { synchronization: { didSave: true }, publishDiagnostics: { versionSupport: true } },
            workspace: { configuration: true, workspaceFolders: true },
          },
        },
        { timeoutMs: START_TIMEOUT_MS },
      );
    } catch (err) {
      proc.stop();
      throw err;
    }
    proc.rpc.notify('initialized', {});
    return server;
  }

  get exited(): Promise<string> {
    return this.proc.exited;
  }

  stop(): void {
    this.proc.stop();
  }

  /** Tell the server about the file's current text and wait for its verdict. */
  async check(file: string, signal?: AbortSignal): Promise<Diagnostic[]> {
    const uri = pathToFileURL(file).href;
    const text = await readFile(file, 'utf8');
    const version = (this.versions.get(file) ?? 0) + 1;
    this.versions.set(file, version);
    this.published.delete(file);

    const settled = this.settled(file, signal);
    if (version === 1) {
      this.proc.rpc.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: LANGUAGE_IDS[extname(file)] ?? 'plaintext', version, text },
      });
    } else {
      this.proc.rpc.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    }
    this.proc.rpc.notify('textDocument/didSave', { textDocument: { uri }, text });
    await settled;
    if (this.published.has(file)) this.answered = true;
    return this.published.get(file) ?? [];
  }

  private settled(file: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(limit);
        clearTimeout(quiet);
        this.listeners.delete(onPublish);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const onPublish = (path: string): void => {
        if (path !== file) return;
        clearTimeout(quiet);
        quiet = setTimeout(done, SETTLE_MS);
      };
      const limit = setTimeout(done, this.answered ? WAIT_MS : FIRST_WAIT_MS);
      this.listeners.add(onPublish);
      signal?.addEventListener('abort', done, { once: true });
      void this.exited.then(done);
    });
  }
}

function keyOf(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

/** Running (or starting) servers by project and name; `null` once one has failed. */
const servers = new Map<string, Promise<Server | null>>();

function serverFor(root: string, name: string, program: string, entry: FileCommand): Promise<Server | null> {
  const key = `${root}\0${name}`;
  let starting = servers.get(key);
  if (!starting) {
    starting = Server.start([program, ...entry.command.slice(1)], root, entry.env).then(
      (server) => {
        void server.exited.then(() => servers.set(key, Promise.resolve(null)));
        return server;
      },
      () => null,
    );
    servers.set(key, starting);
  }
  return starting;
}

/** Errors a language server reports for `file`, one per line, or '' when there are none. */
export async function diagnose(file: string, root: string, cfg: FileCommands | undefined, signal?: AbortSignal): Promise<string> {
  for (const [name, entry] of Object.entries(resolveFileCommands(cfg, BUILTINS))) {
    if (!entry.extensions.includes(extname(file))) continue;
    const program = findProgram(entry.command[0]!, dirname(file));
    if (program === undefined) continue;
    const server = await serverFor(root, name, program, entry);
    if (server === null) return '';
    const found = await server.check(file, signal).catch(() => []);
    const errors = found.filter((d) => (d.severity ?? ERROR) === ERROR);
    const lines = errors
      .slice(0, MAX_REPORTED)
      .map((d) => `${file}:${d.range.start.line + 1}:${d.range.start.character + 1} ${d.message}`);
    if (errors.length > MAX_REPORTED) lines.push(`... and ${errors.length - MAX_REPORTED} more`);
    return lines.join('\n');
  }
  return '';
}

/** Stop every server. Mostly for tests; servers also stop with the process. */
export async function stopServers(): Promise<void> {
  const all = [...servers.values()];
  servers.clear();
  for (const starting of all) (await starting)?.stop();
}
