/** How to start each agent without a person: its own settings, one custom model, everything allowed. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface Start {
  prompt: string;
  model: string;
  baseURL: string;
  home: string;
}

export interface Agent {
  name: string;
  /** npm package to install; Argonaut is built from this repository instead. */
  package?: string;
  bin: string;
  args(s: Start): string[];
  settings(s: Start): Record<string, unknown>;
  env?: Record<string, string>;
}

/** The same window for all, close to what the free model offers. */
export const CONTEXT = 131_072;
export const MAX_OUTPUT = 16_384;

export const AGENTS: Agent[] = [
  {
    name: 'argonaut',
    bin: 'argonaut',
    args: (s) => ['-p', s.prompt, '--model', `openai/${s.model}`, '--output-format', 'json'],
    settings: (s) => ({
      '.config/argonaut/settings.json': {
        providers: { openai: { apiKey: 'bench', baseURL: s.baseURL, models: { [s.model]: { contextWindow: CONTEXT, maxOutput: MAX_OUTPUT } } } },
      },
    }),
  },
  {
    name: 'opencode',
    package: '@opencode/cli',
    bin: 'opencode',
    args: (s) => ['run', '--standalone', '--auto', '--format', 'json', '--model', `bench/${s.model}`, s.prompt],
    settings: (s) => ({
      '.config/opencode/opencode.json': {
        model: `bench/${s.model}`,
        providers: {
          bench: {
            name: 'Bench',
            env: ['BENCH_API_KEY'],
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: s.baseURL },
            models: { [s.model]: { name: s.model, limit: { context: CONTEXT, output: MAX_OUTPUT } } },
          },
        },
      },
    }),
    env: { BENCH_API_KEY: 'bench' },
  },
  {
    name: 'pi',
    package: '@earendil-works/pi-coding-agent',
    bin: 'pi',
    args: (s) => ['--print', '--mode', 'json', '--offline', '--model', `bench/${s.model}`, s.prompt],
    settings: (s) => ({
      '.pi/agent/models.json': {
        providers: {
          bench: { baseUrl: s.baseURL, api: 'openai-completions', apiKey: 'bench', models: [{ id: s.model, contextWindow: CONTEXT, maxTokens: MAX_OUTPUT }] },
        },
      },
    }),
    env: { PI_OFFLINE: '1' },
  },
  {
    name: 'kilo',
    package: '@kilocode/cli',
    bin: 'kilo',
    args: (s) => ['run', '--auto', '--format', 'json', '--model', `bench/${s.model}`, s.prompt],
    settings: (s) => ({
      '.config/kilo/kilo.json': {
        model: `bench/${s.model}`,
        provider: {
          bench: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Bench',
            options: { apiKey: 'bench', baseURL: s.baseURL },
            models: { [s.model]: { name: s.model, limit: { context: CONTEXT, output: MAX_OUTPUT } } },
          },
        },
      },
    }),
  },
];

export async function writeSettings(agent: Agent, start: Start): Promise<void> {
  for (const [file, content] of Object.entries(agent.settings(start))) {
    await mkdir(dirname(join(start.home, file)), { recursive: true });
    await writeFile(join(start.home, file), JSON.stringify(content, null, 2));
  }
}
