/**
 * `question` tool — asks the user one or more structured questions.
 *
 * Contract (§2):
 *   input:  { questions: [{ header, text, options, multi }] }
 *   - free-text answers are always allowed (options may be empty)
 *   - headless mode auto-answers the first option of every question
 *
 * The tool is read-only and concurrency-safe: it never touches the
 * filesystem and can run alongside other independent tool calls.
 */
import type { Tool, ToolCtx, ToolOutput } from './interface';
import { ArgoError, Codes } from '../core/errors';

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  header: string;
  text: string;
  options: QuestionOption[];
  multi?: boolean;
}

export interface QuestionRequest {
  questions: Question[];
}

export interface QuestionAnswerItem {
  header: string;
  selected: string[];
  text?: string;
}

export interface QuestionAnswer {
  answers: QuestionAnswerItem[];
}

export interface QuestionInput {
  questions: Array<{
    header: string;
    text: string;
    options?: Array<QuestionOption | string>;
    multi?: boolean;
  }>;
}

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

function fail(message: string): never {
  throw new ArgoError(Codes.ToolFailed, `question: ${message}`);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`"${field}" must be a non-empty string`);
  }
  return value;
}

function parseOptions(raw: unknown, field: string): QuestionOption[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(`"${field}" must be an array`);
  return raw.map((entry, index) => {
    const at = `${field}[${index}]`;
    // Tolerate bare strings: models frequently emit `options: ["a", "b"]`.
    if (typeof entry === 'string') {
      if (entry.trim().length === 0) fail(`"${at}" must be a non-empty string`);
      return { label: entry };
    }
    if (!entry || typeof entry !== 'object') {
      fail(`"${at}" must be an object with a "label"`);
    }
    const obj = entry as Record<string, unknown>;
    const label = requireString(obj.label, `${at}.label`);
    let description: string | undefined;
    if (obj.description !== undefined) {
      if (typeof obj.description !== 'string') {
        fail(`"${at}.description" must be a string`);
      }
      description = obj.description;
    }
    return description === undefined ? { label } : { label, description };
  });
}

/** Validates and normalizes raw tool input into a `QuestionRequest`. */
export function parseQuestionInput(input: unknown): QuestionRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('input must be an object');
  }
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('"questions" must be a non-empty array');
  }
  const questions = raw.map((entry, index) => {
    const at = `questions[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`"${at}" must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    const header = requireString(obj.header, `${at}.header`);
    const text = requireString(obj.text, `${at}.text`);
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
 * Headless default: pick the first option of each question. Questions with
 * no options fall back to an empty free-text answer.
 */
export function headlessAnswer(questions: Question[]): QuestionAnswer {
  return {
    answers: questions.map((q) => ({
      header: q.header,
      selected: q.options.length > 0 ? [q.options[0].label] : [],
      text: q.options.length > 0 ? undefined : '',
    })),
  };
}

function normalizeAnswers(questions: Question[], answer: unknown): QuestionAnswerItem[] {
  if (!answer || typeof answer !== 'object') {
    fail('askUser returned an invalid answer');
  }
  const raw = (answer as Record<string, unknown>).answers;
  if (!Array.isArray(raw)) fail('askUser returned an invalid answer');

  const byHeader = new Map<string, QuestionAnswerItem>();
  const byIndex: QuestionAnswerItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const header = typeof obj.header === 'string' ? obj.header : '';
    const selected = Array.isArray(obj.selected)
      ? obj.selected.filter((s): s is string => typeof s === 'string')
      : [];
    const text = typeof obj.text === 'string' ? obj.text : undefined;
    const item: QuestionAnswerItem = { header, selected, text };
    byIndex.push(item);
    if (header) byHeader.set(header, item);
  }

  return questions.map((q, index) => {
    const item = byHeader.get(q.header) ?? byIndex[index];
    if (!item) {
      return { header: q.header, selected: [], text: undefined };
    }
    return { header: q.header, selected: item.selected, text: item.text };
  });
}

function formatAnswers(questions: Question[], answers: QuestionAnswerItem[]): string {
  const lines: string[] = [];
  questions.forEach((q, index) => {
    const answer = answers[index] ?? { header: q.header, selected: [], text: undefined };
    lines.push(`[${q.header}] ${q.text}`);
    const parts: string[] = [];
    if (answer.selected.length > 0) parts.push(answer.selected.join(', '));
    if (answer.text !== undefined && answer.text.length > 0) parts.push(`"${answer.text}"`);
    lines.push(`→ ${parts.length > 0 ? parts.join(' ') : '(no answer)'}`);
  });
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Tool definition                                                     */
/* ------------------------------------------------------------------ */

const schema: Record<string, unknown> = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      description: 'Questions to ask the user, in order.',
      items: {
        type: 'object',
        properties: {
          header: { type: 'string', description: 'Short label for the question (e.g. "Database").' },
          text: { type: 'string', description: 'Full question text shown to the user.' },
          options: {
            type: 'array',
            description: 'Selectable options. May be empty to request free-text input.',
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

export const questionTool: Tool<QuestionInput> = {
  name: 'question',
  description:
    'Ask the user one or more structured questions. Each question has a short header, full text, and a list of options; free-text answers are always accepted. In headless mode the first option is chosen automatically.',
  schema,
  isReadOnly: true,
  concurrencySafe: true,

  async execute(input: QuestionInput, ctx: ToolCtx): Promise<ToolOutput> {
    if (ctx.signal.aborted) {
      throw new ArgoError(Codes.Abort, 'question aborted');
    }

    const request = parseQuestionInput(input);

    let answer: QuestionAnswer;
    if (typeof ctx.askUser === 'function') {
      try {
        answer = await ctx.askUser(request);
      } catch (err) {
        if (err instanceof ArgoError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new ArgoError(Codes.ToolFailed, `question: askUser failed: ${message}`, err);
      }
      if (ctx.signal.aborted) {
        throw new ArgoError(Codes.Abort, 'question aborted');
      }
    } else {
      answer = headlessAnswer(request.questions);
    }

    const answers = normalizeAnswers(request.questions, answer);
    return { text: formatAnswers(request.questions, answers) };
  },
};

export default questionTool;
