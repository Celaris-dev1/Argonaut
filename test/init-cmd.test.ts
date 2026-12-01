import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  analyzeRepo,
  buildInitPrompt,
  cleanMarkdown,
  draftAgentsMd,
  generateAgentsMd,
  initCommand,
  writeAgentsMd,
  type InitCtx,
  type PromptClient,
} from '../src/core/init';
import { EventBus } from '../src/core/event-bus';
import type { Message, ModelInfo, Part } from '../src/core/types';
import type { PromptRequest, Provider, StreamDelta } from '../src/providers/interface';

/* ------------------------------------------------------------------ */
/* fake provider + client                                              */
/* ------------------------------------------------------------------ */

type Script = Array<{ text?: string; error?: string }>;

class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly requests: PromptRequest[] = [];
  private calls = 0;

  constructor(private readonly script: Script) {}

  async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: 'fake/model',
        provider: 'fake',
        context: 8_000,
        maxOutput: 1_000,
        inputCost: 0,
        outputCost: 0,
        capabilities: { tools: false, vision: false, reasoning: false, attachments: false },
      },
    ];
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.requests.push(req);
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls += 1;
    if (step?.error) {
      yield { type: 'error', error: step.error };
      return;
    }
    if (step?.text) {
      const mid = Math.floor(step.text.length / 2);
      yield { type: 'text', text: step.text.slice(0, mid) };
      yield { type: 'text', text: step.text.slice(mid) };
    }
    yield { type: 'done', finishReason: 'stop' };
  }
}

/**
 * A fake TuiClient: `prompt` drives the fake provider and replays its deltas as
 * `message.start` / `message.part` / `message.end` events on a real EventBus,
 * exactly like the agent loop would.
 */
class FakeClient implements PromptClient {
  readonly bus = new EventBus();
  readonly prompts: Array<{ sessionId: string; text: string }> = [];
  private seq = 0;

  constructor(private readonly provider: FakeProvider) {}

  async prompt(sessionId: string, text: string): Promise<void> {
    this.prompts.push({ sessionId, text });
    const messageId = `msg_${++this.seq}`;
    this.bus.emit('message.start', { sessionId, messageId, role: 'assistant' });

    const req: PromptRequest = {
      model: 'fake/model',
      messages: [],
      system: [],
      tools: [],
      signal: new AbortController().signal,
    };

    let index = 0;
    for await (const delta of this.provider.stream(req)) {
      if (delta.type === 'text' && delta.text) {
        const part: Part = { type: 'text', text: delta.text };
        this.bus.emit('message.part', {
          sessionId,
          messageId,
          part,
          delta: delta.text,
        });
        index += 1;
      } else if (delta.type === 'error') {
        this.bus.emit('message.end', {
          sessionId,
          messageId,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          costUsd: 0,
        });
        return;
      } else if (delta.type === 'done') {
        break;
      }
    }

    this.bus.emit('message.end', {
      sessionId,
      messageId,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      costUsd: 0,
    });
    void index;
  }
}

/* ------------------------------------------------------------------ */
/* fixture repo                                                        */
/* ------------------------------------------------------------------ */

let root: string;

async function put(rel: string, content: string): Promise<void> {
  const full = join(root, rel);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content, 'utf8');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'argo-init-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeRepo(): Promise<void> {
  await put(
    'package.json',
    JSON.stringify(
      {
        name: 'widget',
        scripts: { test: 'bun test', build: 'tsc --noEmit', lint: 'eslint .' },
        devDependencies: { typescript: '^5.6.0', '@types/bun': '^1.1.0' },
      },
      null,
      2,
    ),
  );
  await put('tsconfig.json', '{}');
  await put('src/index.ts', 'export const x = 1;\n');
  await put('test/index.test.ts', 'test("x", () => {});\n');
  await put('README.md', '# widget\n');
}

/* ------------------------------------------------------------------ */
/* analyzeRepo                                                         */
/* ------------------------------------------------------------------ */

describe('analyzeRepo', () => {
  test('detects manifests, scripts, test runner and source dirs', async () => {
    await makeRepo();
    const analysis = await analyzeRepo(root);

    expect(analysis.root).toBe(root);
    expect(analysis.topLevel).toContain('src/');
    expect(analysis.topLevel).toContain('test/');
    expect(analysis.topLevel).toContain('package.json');
    expect(analysis.sourceDirs).toEqual(['src', 'test']);

    const pkg = analysis.manifests.find((m) => m.file === 'package.json');
    expect(pkg).toBeDefined();
    expect(pkg?.name).toBe('widget');
    expect(pkg?.scripts?.test).toBe('bun test');
    expect(pkg?.dependencies).toContain('typescript');

    expect(analysis.testRunner?.name).toBe('bun test');
    expect(analysis.testRunner?.command).toBe('bun test');
    expect(analysis.languages[0]).toBe('TypeScript');
    expect(analysis.tooling).toContain('tsconfig.json');
    expect(analysis.summary).toContain('bun test');
  });

  test('skips node_modules and dotfiles in the top-level listing', async () => {
    await makeRepo();
    await mkdir(join(root, 'node_modules', 'x'), { recursive: true });
    await mkdir(join(root, '.git'), { recursive: true });
    await put('.hidden', 'x');

    const analysis = await analyzeRepo(root);
    expect(analysis.topLevel).not.toContain('node_modules/');
    expect(analysis.topLevel).not.toContain('.git/');
    expect(analysis.topLevel).not.toContain('.hidden');
  });

  test('reports an existing instruction file', async () => {
    await makeRepo();
    await put('AGENTS.md', '# existing\n');
    const analysis = await analyzeRepo(root);
    expect(analysis.existingInstructions).toBe('AGENTS.md');
  });

  test('handles an empty directory without throwing', async () => {
    const analysis = await analyzeRepo(root);
    expect(analysis.topLevel).toEqual([]);
    expect(analysis.manifests).toEqual([]);
    expect(analysis.testRunner).toBeUndefined();
    expect(analysis.summary).toBe('empty or unrecognised repository');
  });

  test('detects vitest from config file', async () => {
    await put('package.json', JSON.stringify({ name: 'v', scripts: { test: 'vitest' } }));
    await put('vitest.config.ts', 'export default {};\n');
    const analysis = await analyzeRepo(root);
    expect(analysis.testRunner?.name).toBe('vitest');
  });

  test('detects python projects', async () => {
    await put('pyproject.toml', '[project]\nname = "thing"\ndependencies = ["requests", "pytest"]\n');
    const analysis = await analyzeRepo(root);
    expect(analysis.languages[0]).toBe('Python');
    expect(analysis.testRunner?.name).toBe('pytest');
    const manifest = analysis.manifests.find((m) => m.file === 'pyproject.toml');
    expect(manifest?.name).toBe('thing');
    expect(manifest?.dependencies).toContain('requests');
  });
});

/* ------------------------------------------------------------------ */
/* prompt building                                                     */
/* ------------------------------------------------------------------ */

describe('buildInitPrompt', () => {
  test('is deterministic and includes the discovered facts', async () => {
    await makeRepo();
    const analysis = await analyzeRepo(root);
    const a = buildInitPrompt(analysis);
    const b = buildInitPrompt(analysis);
    expect(a).toBe(b);
    expect(a).toContain('package.json');
    expect(a).toContain('test: bun test');
    expect(a).toContain('Test runner: bun test (bun test)');
    expect(a).toContain('Source directories: src, test');
  });
});

/* ------------------------------------------------------------------ */
/* cleanMarkdown                                                       */
/* ------------------------------------------------------------------ */

describe('cleanMarkdown', () => {
  test('strips a wrapping code fence', () => {
    const out = cleanMarkdown('```markdown\n# Title\n\nbody\n```');
    expect(out).toBe('# Title\n\nbody\n');
  });

  test('drops short preamble before the first heading', () => {
    const out = cleanMarkdown('Here is the file:\n# Title\n\nbody');
    expect(out.startsWith('# Title')).toBe(true);
  });

  test('returns empty string for empty input', () => {
    expect(cleanMarkdown('   \n')).toBe('');
  });
});

/* ------------------------------------------------------------------ */
/* draftAgentsMd / generateAgentsMd                                    */
/* ------------------------------------------------------------------ */

describe('draftAgentsMd', () => {
  test('collects streamed deltas into a cleaned draft', async () => {
    await makeRepo();
    const analysis = await analyzeRepo(root);
    const provider = new FakeProvider([
      { text: '```markdown\n# widget\n\n## Commands\n- `bun test`\n```' },
    ]);
    const client = new FakeClient(provider);

    const draft = await draftAgentsMd(analysis, client, { sessionId: 'ses_test' });
    expect(draft.markdown).toBe('# widget\n\n## Commands\n- `bun test`\n');
    expect(draft.raw).toContain('```markdown');
    expect(client.prompts).toHaveLength(1);
    expect(client.prompts[0]?.sessionId).toBe('ses_test');
    expect(client.prompts[0]?.text).toContain('package.json');
  });

  test('ignores events from other sessions', async () => {
    await makeRepo();
    const analysis = await analyzeRepo(root);
    const provider = new FakeProvider([{ text: '# real\n' }]);
    const client = new FakeClient(provider);

    // Emit noise on a different session before the real prompt runs.
    client.bus.emit('message.start', { sessionId: 'other', messageId: 'msg_x', role: 'assistant' });
    client.bus.emit('message.part', {
      sessionId: 'other',
      messageId: 'msg_x',
      part: { type: 'text', text: 'noise' },
      delta: 'noise',
    });

    const draft = await draftAgentsMd(analysis, client, { sessionId: 'ses_main' });
    expect(draft.markdown).toBe('# real\n');
    expect(draft.markdown).not.toContain('noise');
  });

  test('honours an abort signal', async () => {
    await makeRepo();
    const analysis = await analyzeRepo(root);
    // A provider that never emits: only the abort can settle the call.
    const silent: PromptClient = {
      bus: new EventBus(),
      prompt: async () => {},
    };
    const controller = new AbortController();
    const pending = draftAgentsMd(analysis, silent, {
      sessionId: 'ses_abort',
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
  });

  test('generateAgentsMd wires analysis and drafting together', async () => {
    await makeRepo();
    const provider = new FakeProvider([{ text: '# widget\n\n## Commands\n- `bun test`\n' }]);
    const client = new FakeClient(provider);
    const md = await generateAgentsMd(root, client);
    expect(md).toContain('# widget');
    expect(md).toContain('bun test');
  });
});

/* ------------------------------------------------------------------ */
/* initCommand                                                         */
/* ------------------------------------------------------------------ */

function makeCtx(
  client: FakeClient,
  opts: { confirm?: (q: string) => Promise<boolean>; cwd?: string } = {},
): { ctx: InitCtx; printed: string[] } {
  const printed: string[] = [];
  const ctx: InitCtx = {
    client,
    cwd: opts.cwd ?? root,
    print: (text: string) => printed.push(text),
  };
  if (opts.confirm) ctx.confirm = opts.confirm;
  return { ctx, printed };
}

describe('initCommand', () => {
  test('writes AGENTS.md after the user confirms', async () => {
    await makeRepo();
    const provider = new FakeProvider([{ text: '# widget\n\n## Commands\n- `bun test`\n' }]);
    const client = new FakeClient(provider);
    const { ctx, printed } = makeCtx(client, { confirm: async () => true });

    await initCommand.run('', ctx);

    const path = join(root, 'AGENTS.md');
    expect(existsSync(path)).toBe(true);
    const written = await readFile(path, 'utf8');
    expect(written).toBe('# widget\n\n## Commands\n- `bun test`\n');
    expect(printed.some((line) => line.includes('Wrote'))).toBe(true);
  });

  test('does not write when the user declines', async () => {
    await makeRepo();
    const provider = new FakeProvider([{ text: '# widget\n' }]);
    const client = new FakeClient(provider);
    const { ctx, printed } = makeCtx(client, { confirm: async () => false });

    await initCommand.run('', ctx);

    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    expect(printed.some((line) => line.includes('Cancelled'))).toBe(true);
  });

  test('--yes skips the confirmation prompt', async () => {
    await makeRepo();
    const provider = new FakeProvider([{ text: '# widget\n' }]);
    const client = new FakeClient(provider);
    let asked = false;
    const { ctx } = makeCtx(client, {
      confirm: async () => {
        asked = true;
        return false;
      },
    });

    await initCommand.run('--yes', ctx);

    expect(asked).toBe(false);
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true);
  });

  test('reports a draft failure without writing', async () => {
    await makeRepo();
    const provider = new FakeProvider([{ error: 'provider exploded' }]);
    const client = new FakeClient(provider);
    const { ctx, printed } = makeCtx(client, { confirm: async () => true });

    await initCommand.run('', ctx);

    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    expect(printed.some((line) => line.includes('Could not draft'))).toBe(true);
  });

  test('writeAgentsMd writes to the given directory', async () => {
    const path = await writeAgentsMd(root, '# hi\n');
    expect(path).toBe(join(root, 'AGENTS.md'));
    expect(await readFile(path, 'utf8')).toBe('# hi\n');
  });
});

/* ------------------------------------------------------------------ */
/* type sanity                                                         */
/* ------------------------------------------------------------------ */

test('Message type is re-exported for consumers', () => {
  const m: Message = {
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'assistant',
    parts: [{ type: 'text', text: 'x' }],
    createdAt: 0,
  };
  expect(m.parts).toHaveLength(1);
});
