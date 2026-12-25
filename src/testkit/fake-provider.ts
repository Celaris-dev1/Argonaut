/**
 * Deterministic, offline provider that replays a script. Each `stream` call
 * consumes one step; once the script is exhausted every further call fails with
 * a 400-class error so tests fail loudly instead of looping.
 *
 * Test-only: nothing in the product imports this module.
 */
import type { Message, ModelInfo, Usage } from '../core/types.ts';
import type { PromptRequest, Provider, StreamDelta } from '../providers/interface.ts';

export interface FakeToolCall {
  id?: string;
  name: string;
  input: Record<string, unknown>;
  /** Arguments exactly as the model wrote them, in place of `input`. */
  raw?: string;
}

export type FakeStep =
  | { text: string; reasoning?: string; cutOff?: boolean }
  | { text?: string; calls: FakeToolCall[] }
  | { error: string }
  /** Never answers; ends only when the request signal aborts. */
  | { hang: true };

export interface FakeOptions {
  usage?: Usage;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

const DEFAULT_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

export class FakeProvider implements Provider {
  /** Every request received, in order. */
  readonly requests: PromptRequest[] = [];
  private calls = 0;

  constructor(
    readonly id: string,
    private readonly script: FakeStep[],
    private readonly options: FakeOptions = {},
  ) {}

  async listModels(): Promise<ModelInfo[]> {
    return [fakeModel(this.id, 'model')];
  }

  async *stream(req: PromptRequest): AsyncIterable<StreamDelta> {
    this.requests.push(req);
    const step = this.script[this.calls];
    this.calls += 1;

    if (step === undefined) {
      yield { type: 'error', error: `fake script exhausted for ${this.id} (400)` };
      return;
    }
    if ('error' in step) {
      yield { type: 'error', error: step.error };
      return;
    }
    if ('hang' in step) {
      await new Promise<never>((_, reject) => {
        const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'));
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener('abort', onAbort, { once: true });
      });
      return;
    }
    if ('reasoning' in step && step.reasoning) {
      yield { type: 'reasoning', text: step.reasoning };
    }
    if (step.text) {
      // Two chunks so delta concatenation is exercised.
      const half = Math.ceil(step.text.length / 2);
      yield { type: 'text', text: step.text.slice(0, half) };
      yield { type: 'text', text: step.text.slice(half) };
    }
    const calls = 'calls' in step ? step.calls : [];
    for (const [index, call] of calls.entries()) {
      const callId = call.id ?? `call_${this.calls}_${index}`;
      yield { type: 'tool_call_start', callId, name: call.name };
      yield { type: 'tool_call_delta', callId, inputDelta: call.raw ?? JSON.stringify(call.input) };
      yield { type: 'tool_call_end', callId, name: call.name };
    }
    yield { type: 'usage', usage: this.options.usage ?? DEFAULT_USAGE };
    yield { type: 'done', finishReason: 'cutOff' in step && step.cutOff ? 'length' : calls.length > 0 ? 'tool_calls' : 'stop' };
  }
}

/** Descriptor for a fake model with zero pricing, unless overridden. */
export function fakeModel(provider: string, id: string, patch: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider,
    context: 100_000,
    maxOutput: 4_096,
    inputCost: 0,
    outputCost: 0,
    capabilities: { tools: true, vision: false, reasoning: false, attachments: false },
    ...patch,
  };
}

/** Convenience: the transcript text of a message, for assertions. */
export function textOf(message: Message): string {
  return message.parts
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('');
}
