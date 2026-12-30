/** rpc-process — a child process spoken to over JSON-RPC on stdin and stdout. */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { JsonRpc } from './jsonrpc.ts';
import type { RpcOptions } from './jsonrpc.ts';
import { killTree } from './process.ts';

const STDERR_CHARS = 2_000;
const running = new Set<ChildProcess>();
let exitHook = false;

export interface RpcProcess {
  rpc: JsonRpc;
  /** Resolves when the process ends, with the last of its stderr. */
  exited: Promise<string>;
  stop(): void;
}

export function startRpcProcess(
  command: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv } & Omit<RpcOptions, 'write'>,
): RpcProcess {
  const [file, ...args] = command;
  const child = spawn(file!, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  running.add(child);
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      for (const c of running) killTree(c, 'SIGKILL');
    });
  }

  const rpc = new JsonRpc({
    framing: opts.framing,
    onRequest: opts.onRequest,
    onNotification: opts.onNotification,
    write: (data) => void child.stdin!.write(data),
  });
  let stderr = '';
  child.stdin!.on('error', () => undefined);
  child.stdout!.on('data', (chunk: Buffer) => rpc.receive(chunk));
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_CHARS);
  });

  const exited = new Promise<string>((resolve) => {
    const end = (reason: string): void => {
      running.delete(child);
      rpc.close(new Error(reason));
      resolve(stderr.trim());
    };
    child.on('error', (err) => {
      stderr += err.message;
      end(`could not start ${file}: ${err.message}`);
    });
    child.on('close', (code) => {
      const last = stderr.trim().split('\n').at(-1) ?? '';
      end(`${file} exited${code === null ? '' : ` with code ${code}`}${last ? `: ${last}` : ''}`);
    });
  });

  // Neither the process nor its pipes keep Argonaut alive.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?(): void }).unref?.();

  return {
    rpc,
    exited,
    stop: () => {
      child.stdin!.end();
      killTree(child, 'SIGTERM');
    },
  };
}
