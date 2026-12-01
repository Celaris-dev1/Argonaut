/**
 * `question` tool (contract §2).
 *
 * Asks the user one or more structured questions. Each question carries a short
 * `header`, the full `text`, and a list of `options`; free-text answers are
 * always accepted, so `options` may be empty.
 *
 * In headless runs there is nobody to type, so the tool answers itself: the
 * first option of every question is selected (or an empty free-text answer when
 * a question offers no options). A caller that wires `ctx.askUser` gets full
 * control instead — the tool only normalises and renders whatever comes back.
 *
 * The tool is read-only and concurrency-safe: it touches no filesystem state and
 * can run alongside other independent tool calls.
 */
import { ArgoError, Codes } from '../core/errors';
import type { ToolOutput } from '../core/types';
import type {
  Question,
  QuestionAnswer,
  QuestionOption,
  QuestionRequest,
  Tool,
  ToolCtx,
} from './interface';

/** Raw input as emitted by the model. Options may be bare strings. */
export interface QuestionToolInput {
  questions: Array<{
    header: string;
    text: string;
    options?: Array<QuestionOption | string>;
    multi?: boolean;
  }>;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, `question: ${message}`);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`"${field}" must be a non-empty string`);
  }
  return value;
}

function parseOptions(raw: unknown, field: string): QuestionOption[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(`"${field}" must be an array`);
  return raw.map((entry, index) => {
    const at = `${field}[${index}]`;
    // Models routinely emit `options: ["a", "b"]`; accept that shape too.
    if (typeof entry === 'string') {
      if (entry.trim() === '') fail(`"${at}" must be a non-empty string`);
      return { label: entry };
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`"${at}" must be an object with a "label"`);
    }
    const obj = entry as Record<string, unknown>;
    const label = requireText(obj.label, `${at}.label`);
    if (obj.description === undefined) return { label };
    if (typeof obj.description !== 'string') fail(`"${at}.description" must be a string`);
    return { label, description: obj.description };
  });
}

/** Validate and normalise raw tool input into a {@link QuestionRequest}. */
export function parseQuestionInput(input: unknown): QuestionRequest {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    fail('input must be an object');
  }
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('"questions" must be a non-empty array');
  }
  const questions = raw.map((entry, index) => {
    const at = `questions[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`"${at}" must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    const header = requireText(obj.header, `${at}.header`);
    const text = requireText(obj.text, `${at}.text`);
    const options = parseOptions(obj.options, `${at}.options`);
    let multi = false;
    if (obj.multi !== undefined) {
      if (typeof obj.multi !== 'boolean') fail(`"${at}.multi" must be a boolean`);
      multi = obj.multi;
    }
    return { header, text, options, multi };
  });
  return { questions };
}

/* ------------------------------------------------------------------ */
/* Answering                                                           */
/* ------------------------------------------------------------------ */

/**
 * Headless default: select the first option of every question. Questions
 * without options get an empty free-text answer.
 */
export function headlessAnswer(questions: Question[]): QuestionAnswer {
  return {
    answers: questions.map((q) => {
      const first = q.options[0];
      return {
        header: q.header,
        values: first ? [first.label] : [],
      };
    }),
  };
}

/**
 * Align whatever `askUser` returned with the questions that were asked, so a
 * partial or reordered answer still renders sensibly. Answers are matched by
 * header first, then by position.
 */
function alignAnswers(questions: Question[], answer: unknown): string[][] {
  if (answer === null || typeof answer !== 'object') {
    fail('askUser returned an invalid answer');
  }
  const raw = (answer as { answers?: unknown }).answers;
  if (!Array.isArray(raw)) fail('askUser returned an invalid answer');

  const byHeader = new Map<string, string[]>();
  const byIndex: string[][] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const values = Array.isArray(obj.values)
      ? obj.values.filter((v): v is string => typeof v === 'string')
      : [];
    byIndex.push(values);
    if (typeof obj.header === 'string' && obj.header !== '') byHeader.set(obj.header, values);
  }

  return questions.map((q, index) => byHeader.get(q.header) ?? byIndex[index] ?? []);
}

function render(questions: Question[], answers: string[][]): string {
  const lines: string[] = [];
  questions.forEach((q, index) => {
    const values = answers[index] ?? [];
    lines.push(`[${q.header}] ${q.text}`);
    lines.push(`→ ${values.length > 0 ? values.join(', ') : '(no answer)'}`);
  });
  return lines.join('\n');
}

/**
 * Settle `promise` as soon as `signal` aborts, so a headless run that is
 * interrupted while a prompter is still waiting does not hang the turn.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ArgoError(Codes.Abort, 'question aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ArgoError(Codes.Abort, 'question aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

const schema: Record<string, unknown> = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      description: 'Questions to ask, in order.',
      items: {
        type: 'object',
        properties: {
          header: {
            type: 'string',
            description: 'Short label for the question, e.g. "Database".',
          },
          text: {
            type: 'string',
            description: 'Full question text shown to the user.',
          },
          options: {
            type: 'array',
            description: 'Selectable options; may be empty to request free text.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                description: { type: 'string' },
              },
              required: ['label'],
            },
          },
          multi: {
            type: 'boolean',
            description: 'Allow selecting more than one option.',
          },
        },
        required: ['header', 'text', 'options'],
      },
    },
  },
  required: ['questions'],
};

export const questionTool: Tool<QuestionToolInput> = {
  name: 'question',
  description:
    'Ask the user one or more structured questions. Each question has a short header, full text and a list of options; free-text answers are always accepted. Headless runs pick the first option automatically.',
  schema,
  isReadOnly: true,
  concurrencySafe: true,

  async execute(input: QuestionToolInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'question aborted');

    const request = parseQuestionInput(input);

    let answer: QuestionAnswer;
    if (typeof ctx.askUser === 'function') {
      try {
        answer = await abortable(ctx.askUser(request), ctx.signal);
      } catch (err) {
        if (err instanceof ArgoError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new ArgoError(Codes.ToolFailed, `question: askUser failed: ${message}`, err);
      }
      if (ctx.signal.aborted) throw new ArgoError(Codes.Abort, 'question aborted');
    } else {
      answer = headlessAnswer(request.questions);
    }

    return { text: render(request.questions, alignAnswers(request.questions, answer)) };
  },
};

export default questionTool;
