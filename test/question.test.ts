/**
 * Tests for the `question` tool (contract §2).
 *
 * Fully offline: the tool only needs a `ToolCtx` whose `askUser` is either
 * absent (headless default) or a stub. Everything else on the context is
 * unused, so the stubs below are deliberately minimal.
 */
import { describe, expect, test } from 'bun:test';
import { ArgoError, Codes } from '../src/core/errors';
import type { QuestionRequest, ToolCtx } from '../src/tools/interface';
import {
  headlessAnswer,
  parseQuestionInput,
  questionTool,
} from '../src/tools/question';

function ctx(overrides: Partial<ToolCtx> = {}): ToolCtx {
  return {
    sessionId: 'ses_test',
    cwd: '/tmp/project',
    signal: new AbortController().signal,
    ...overrides,
  } as ToolCtx;
}

const twoQuestions = {
  questions: [
    {
      header: 'Database',
      text: 'Which database should we use?',
      options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite' }],
    },
    {
      header: 'Naming',
      text: 'What should the table be called?',
      options: [],
    },
  ],
};

describe('question tool metadata', () => {
  test('is read-only and concurrency-safe', () => {
    expect(questionTool.name).toBe('question');
    expect(questionTool.isReadOnly).toBe(true);
    expect(questionTool.concurrencySafe).toBe(true);
  });

  test('schema requires questions with header/text/options', () => {
    const schema = questionTool.schema as any;
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['questions']);
    const item = schema.properties.questions.items;
    expect(item.required).toEqual(['header', 'text', 'options']);
    expect(item.properties.multi.type).toBe('boolean');
  });

  test('description mentions free text and headless behaviour', () => {
    expect(questionTool.description).toContain('free-text');
    expect(questionTool.description.toLowerCase()).toContain('headless');
  });
});

describe('parseQuestionInput', () => {
  test('normalises bare string options', () => {
    const parsed = parseQuestionInput({
      questions: [{ header: 'H', text: 'T', options: ['a', 'b'] }],
    });
    expect(parsed.questions[0]!.options).toEqual([{ label: 'a' }, { label: 'b' }]);
    expect(parsed.questions[0]!.multi).toBe(false);
  });

  test('defaults missing options to an empty list', () => {
    const parsed = parseQuestionInput({ questions: [{ header: 'H', text: 'T' }] });
    expect(parsed.questions[0]!.options).toEqual([]);
  });

  test('keeps multi flag', () => {
    const parsed = parseQuestionInput({
      questions: [{ header: 'H', text: 'T', options: ['a'], multi: true }],
    });
    expect(parsed.questions[0]!.multi).toBe(true);
  });

  test('rejects non-object input', () => {
    for (const bad of [null, undefined, 42, 'x', []]) {
      expect(() => parseQuestionInput(bad)).toThrow(ArgoError);
    }
  });

  test('rejects an empty question list', () => {
    expect(() => parseQuestionInput({ questions: [] })).toThrow(/non-empty array/);
  });

  test('rejects blank header or text', () => {
    expect(() => parseQuestionInput({ questions: [{ header: ' ', text: 'T' }] })).toThrow(
      /header/,
    );
    expect(() => parseQuestionInput({ questions: [{ header: 'H', text: '' }] })).toThrow(/text/);
  });

  test('rejects malformed options and multi', () => {
    expect(() =>
      parseQuestionInput({ questions: [{ header: 'H', text: 'T', options: [7] }] }),
    ).toThrow(/options\[0\]/);
    expect(() =>
      parseQuestionInput({ questions: [{ header: 'H', text: 'T', options: [{ label: '' }] }] }),
    ).toThrow(/label/);
    expect(() =>
      parseQuestionInput({ questions: [{ header: 'H', text: 'T', multi: 'yes' }] }),
    ).toThrow(/multi/);
  });

  test('errors carry the tool.failed code', () => {
    try {
      parseQuestionInput({});
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArgoError);
      expect((err as ArgoError).code).toBe(Codes.ToolFailed);
    }
  });
});

describe('headlessAnswer', () => {
  test('selects the first option and leaves optionless questions empty', () => {
    const answer = headlessAnswer([
      { header: 'A', text: 'a', options: [{ label: 'one' }, { label: 'two' }] },
      { header: 'B', text: 'b', options: [] },
    ]);
    expect(answer.answers).toEqual([
      { header: 'A', values: ['one'] },
      { header: 'B', values: [] },
    ]);
  });
});

describe('execute — headless default', () => {
  test('answers the first option of every question without askUser', async () => {
    const out = await questionTool.execute(twoQuestions, ctx());
    expect(out.text).toBe(
      [
        '[Database] Which database should we use?',
        '→ Postgres',
        '[Naming] What should the table be called?',
        '→ (no answer)',
      ].join('\n'),
    );
  });

  test('does not spill or truncate', async () => {
    const out = await questionTool.execute(twoQuestions, ctx());
    expect(out.spilledToFile).toBeUndefined();
    expect(out.truncated).toBeUndefined();
  });
});

describe('execute — askUser', () => {
  test('passes the normalised request to askUser', async () => {
    let seen: QuestionRequest | undefined;
    await questionTool.execute(twoQuestions, ctx({
      askUser: async (q) => {
        seen = q;
        return { answers: [] };
      },
    }));
    expect(seen?.questions).toHaveLength(2);
    expect(seen?.questions[0]!.options[0]).toEqual({ label: 'Postgres', description: 'relational' });
  });

  test('renders free-text answers', async () => {
    const out = await questionTool.execute(
      { questions: [{ header: 'Name', text: 'Project name?', options: [] }] },
      ctx({ askUser: async () => ({ answers: [{ header: 'Name', values: ['argonaut'] }] }) }),
    );
    expect(out.text).toBe('[Name] Project name?\n→ argonaut');
  });

  test('renders multi-select answers joined by comma', async () => {
    const out = await questionTool.execute(
      { questions: [{ header: 'Tags', text: 'Pick tags', options: ['a', 'b', 'c'], multi: true }] },
      ctx({ askUser: async () => ({ answers: [{ header: 'Tags', values: ['a', 'c'] }] }) }),
    );
    expect(out.text).toBe('[Tags] Pick tags\n→ a, c');
  });

  test('matches answers by header even when reordered', async () => {
    const out = await questionTool.execute(twoQuestions, ctx({
      askUser: async () => ({
        answers: [
          { header: 'Naming', values: ['users'] },
          { header: 'Database', values: ['SQLite'] },
        ],
      }),
    }));
    expect(out.text).toContain('→ SQLite');
    expect(out.text).toContain('→ users');
  });

  test('falls back to position when headers are missing', async () => {
    const out = await questionTool.execute(twoQuestions, ctx({
      askUser: async () => ({ answers: [{ header: '', values: ['first'] }, { header: '', values: ['second'] }] }),
    }));
    expect(out.text).toContain('→ first');
    expect(out.text).toContain('→ second');
  });

  test('marks unanswered questions explicitly', async () => {
    const out = await questionTool.execute(twoQuestions, ctx({
      askUser: async () => ({ answers: [{ header: 'Database', values: [] }] }),
    }));
    expect(out.text).toContain('→ (no answer)');
  });

  test('wraps a throwing askUser in a ToolFailed ArgoError', async () => {
    const err = await questionTool
      .execute(twoQuestions, ctx({ askUser: async () => { throw new Error('boom'); } }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
    expect(err.message).toContain('boom');
  });

  test('rethrows an ArgoError from askUser unchanged', async () => {
    const original = new ArgoError(Codes.Abort, 'cancelled');
    const err = await questionTool
      .execute(twoQuestions, ctx({ askUser: async () => { throw original; } }))
      .catch((e) => e);
    expect(err).toBe(original);
  });

  test('rejects an invalid askUser payload', async () => {
    const err = await questionTool
      .execute(twoQuestions, ctx({ askUser: async () => ({}) as any }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.ToolFailed);
  });
});

describe('execute — cancellation', () => {
  test('throws Abort when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await questionTool
      .execute(twoQuestions, ctx({ signal: controller.signal }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.Abort);
  });

  test('throws Abort when the signal fires while askUser never settles', async () => {
    const controller = new AbortController();
    const pending = questionTool
      .execute(twoQuestions, ctx({
        signal: controller.signal,
        askUser: () => new Promise(() => {}),
      }))
      .catch((e) => e);
    controller.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.Abort);
  });

  test('throws Abort when aborted while waiting on askUser', async () => {
    const controller = new AbortController();
    const err = await questionTool
      .execute(twoQuestions, ctx({
        signal: controller.signal,
        askUser: async () => {
          controller.abort();
          return { answers: [] };
        },
      }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe(Codes.Abort);
  });
});
