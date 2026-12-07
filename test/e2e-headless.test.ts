/**
 * End-to-end headless run: `bun run src/cli.ts run -p "<prompt>"` against a copy of
 * the math-bug fixture. The model is a loopback stub that speaks the OpenAI
 * chat-completions stream, configured as a custom provider. Nothing leaves the
 * machine: the stub listens on 127.0.0.1 and the test chooses every reply.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const FIXTURE = resolve(import.meta.dir, '../fixtures/wave2/math-bug');

let root: string;
let project: string;
let settings: string;
let server: ReturnType<typeof Bun.serve>;
let requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];

/** One streamed chat-completions reply, as server-sent events. */
function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function toolCall(name: string, args: Record<string, unknown>): Response {
  return sse([
    {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: null,
        },
      ],
    },
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ]);
}

function text(content: string): Response {
  return sse([
    { id: 'chatcmpl-2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { id: 'chatcmpl-2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-e2e-'));
  project = join(root, 'math-bug');
  await cp(FIXTURE, project, { recursive: true });

  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: Array<{ role: string; content?: unknown }> };
      requests.push(body);
      // Turn 1 reads the file, turn 2 edits it, turn 3 reports. Tool results are what advance the script.
      const toolResults = body.messages.filter((m) => m.role === 'tool').length;
      const target = join(project, 'src', 'math.ts');
      if (toolResults === 0) return toolCall('read', { path: target });
      if (toolResults === 1) return toolCall('edit', { path: target, old: 'return a * b;', new: 'return a + b;' });
      return text('Fixed add() so it sums its arguments.');
    },
  });

  settings = join(root, 'settings.json');
  await writeFile(
    settings,
    JSON.stringify({
      providers: {
        fake: { type: 'openai', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'test-key' },
      },
    }),
  );
});

afterAll(async () => {
  server.stop(true);
  await rm(root, { recursive: true, force: true });
});

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, 'run', CLI, ...args], {
    cwd: project,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      ARGO_HOME: join(root, 'argo'),
      ARGO_KEYCHAIN_PASS: 'e2e-pass',
      NO_COLOR: '1',
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe('argonaut run -p (headless)', () => {
  test('edits the file through the agent loop and exits 0', async () => {
    requests = [];
    const result = await runCli([
      'run',
      '-p',
      'fix the bug in src/math.ts',
      '--model',
      'fake/gpt-test',
      '--settings',
      settings,
    ]);

    expect(result.stderr).not.toContain('argonaut:');
    expect(result.code).toBe(0);
    expect(await readFile(join(project, 'src', 'math.ts'), 'utf8')).toContain('return a + b;');
    expect(result.stdout).toContain('Fixed add()');
    expect(requests).toHaveLength(3);
  }, 60_000);

  test('an unknown model fails with a usage error, not a crash', async () => {
    const result = await runCli(['run', '-p', 'hello', '--model', 'nosuch/model', '--settings', settings]);
    expect(result.code).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  }, 60_000);
});
