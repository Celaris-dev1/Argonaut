import { describe, expect, test } from 'bun:test';
import { UndoStack } from '../src/core/undo';
import type { UndoSessionSource, UndoSnapshotSource } from '../src/core/undo';
import { ArgoError } from '../src/core/errors';
import type { Message } from '../src/core/types';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

function userMessage(id: string, text: string): Message {
  return {
    id,
    sessionId: 'ses_test',
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: 1,
  };
}

function assistantMessage(id: string, text: string): Message {
  return {
    id,
    sessionId: 'ses_test',
    role: 'assistant',
    parts: [{ type: 'text', text }],
    createdAt: 2,
  };
}

class FakeSessions implements UndoSessionSource {
  messages: Message[];
  appended: Message[] = [];
  truncations: Array<{ kind: 'from' | 'after'; id: string }> = [];

  constructor(messages: Message[]) {
    this.messages = [...messages];
  }

  async getMessages(): Promise<Message[]> {
    return [...this.messages];
  }

  async truncateFrom(_sessionId: string, messageId: string): Promise<void> {
    this.truncations.push({ kind: 'from', id: messageId });
    const at = this.messages.findIndex((m) => m.id === messageId);
    if (at === -1) return;
    this.messages = this.messages.slice(0, at);
  }

  async truncateAfter(_sessionId: string, messageId: string): Promise<void> {
    this.truncations.push({ kind: 'after', id: messageId });
    const at = this.messages.findIndex((m) => m.id === messageId);
    if (at === -1) return;
    this.messages = this.messages.slice(0, at + 1);
  }

  async appendMessage(m: Message): Promise<void> {
    this.appended.push(m);
    this.messages.push(m);
  }
}

class FakeSnapshots implements UndoSnapshotSource {
  calls: Array<{ snapshotId: string; code: boolean }> = [];

  async restore(snapshotId: string, opts: { code: boolean }): Promise<string[]> {
    this.calls.push({ snapshotId, code: opts.code });
    return ['src/math.ts'];
  }
}

function makeStack(messages: Message[] = []) {
  const sessions = new FakeSessions(messages);
  const snapshots = new FakeSnapshots();
  let n = 0;
  const stack = new UndoStack({
    sessionId: 'ses_test',
    sessions,
    snapshots,
    now: () => 1000,
    newMessageId: () => `msg_synth_${++n}`,
  });
  return { stack, sessions, snapshots };
}

/* ------------------------------------------------------------------ */
/* push / undo / redo                                                  */
/* ------------------------------------------------------------------ */

describe('UndoStack navigation', () => {
  test('undo on an empty stack returns null', () => {
    const { stack } = makeStack();
    expect(stack.undo()).toBeNull();
    expect(stack.redo()).toBeNull();
    expect(stack.size).toBe(0);
  });

  test('push then undo returns the checkpoint and steps back', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.push('msg_b', 'snap_2');

    expect(stack.undo()).toEqual({ messageId: 'msg_b', snapshotId: 'snap_2' });
    expect(stack.undo()).toEqual({ messageId: 'msg_a', snapshotId: 'snap_1' });
    expect(stack.undo()).toBeNull();
  });

  test('redo walks forward and stops at the tip', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.push('msg_b', 'snap_2');

    stack.undo();
    stack.undo();
    expect(stack.redo()).toEqual({ messageId: 'msg_a', snapshotId: 'snap_1' });
    expect(stack.redo()).toEqual({ messageId: 'msg_b', snapshotId: 'snap_2' });
    expect(stack.redo()).toBeNull();
  });

  test('pushing after an undo discards the redo tail', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.push('msg_b', 'snap_2');
    stack.undo();
    stack.push('msg_c', 'snap_3');

    expect(stack.history().map((e) => e.messageId)).toEqual(['msg_a', 'msg_c']);
    expect(stack.redo()).toBeNull();
  });

  test('re-pushing the same message refreshes its snapshot without duplicating', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.push('msg_a', 'snap_1b');

    expect(stack.size).toBe(1);
    expect(stack.undo()).toEqual({ messageId: 'msg_a', snapshotId: 'snap_1b' });
  });

  test('undoable/redoable expose the two halves of the stack', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.push('msg_b', 'snap_2');
    stack.push('msg_c', 'snap_3');
    stack.undo();

    expect(stack.undoable().map((e) => e.messageId)).toEqual(['msg_b', 'msg_a']);
    expect(stack.redoable().map((e) => e.messageId)).toEqual(['msg_c']);
    expect(stack.position).toBe(2);
  });

  test('returned checkpoints are copies, not live entries', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    const cp = stack.undo()!;
    cp.snapshotId = 'mutated';
    expect(stack.redo()).toEqual({ messageId: 'msg_a', snapshotId: 'snap_1' });
  });

  test('clear resets everything', () => {
    const { stack } = makeStack();
    stack.push('msg_a', 'snap_1');
    stack.clear();
    expect(stack.size).toBe(0);
    expect(stack.undo()).toBeNull();
  });

  test('push validates its arguments', () => {
    const { stack } = makeStack();
    expect(() => stack.push('', 'snap_1')).toThrow(ArgoError);
    expect(() => stack.push('msg_a', '')).toThrow(ArgoError);
  });
});

/* ------------------------------------------------------------------ */
/* rewind                                                              */
/* ------------------------------------------------------------------ */

describe('UndoStack.rewind', () => {
  const conversation = () => [
    userMessage('msg_u1', 'fix the add function'),
    assistantMessage('msg_a1', 'done'),
    userMessage('msg_u2', 'now add tests'),
    assistantMessage('msg_a2', 'tests added'),
  ];

  test('code mode restores files only and leaves the conversation alone', async () => {
    const { stack, sessions, snapshots } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    const prompt = await stack.rewind('msg_u2', 'code');

    expect(prompt).toBe('now add tests');
    expect(snapshots.calls).toEqual([{ snapshotId: 'snap_2', code: true }]);
    expect(sessions.truncations).toEqual([]);
    expect(sessions.messages).toHaveLength(4);
  });

  test('conversation mode truncates from the target and skips snapshots', async () => {
    const { stack, sessions, snapshots } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    const prompt = await stack.rewind('msg_u2', 'conversation');

    expect(prompt).toBe('now add tests');
    expect(snapshots.calls).toEqual([]);
    expect(sessions.truncations).toEqual([{ kind: 'from', id: 'msg_u2' }]);
    expect(sessions.messages.map((m) => m.id)).toEqual(['msg_u1', 'msg_a1']);
  });

  test('both mode restores files and truncates the conversation', async () => {
    const { stack, sessions, snapshots } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    const prompt = await stack.rewind('msg_u2', 'both');

    expect(prompt).toBe('now add tests');
    expect(snapshots.calls).toEqual([{ snapshotId: 'snap_2', code: true }]);
    expect(sessions.messages.map((m) => m.id)).toEqual(['msg_u1', 'msg_a1']);
  });

  test('rewind moves the cursor so undo steps to the previous checkpoint', async () => {
    const { stack } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    await stack.rewind('msg_u2', 'conversation');
    expect(stack.position).toBe(1);
    expect(stack.undo()).toEqual({ messageId: 'msg_u1', snapshotId: 'snap_1' });
  });

  test('summarize-from truncates and appends a summary of the discarded tail', async () => {
    const { stack, sessions } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    const prompt = await stack.rewind('msg_u2', 'summarize-from');

    expect(prompt).toBe('now add tests');
    expect(sessions.messages.map((m) => m.id)).toEqual([
      'msg_u1',
      'msg_a1',
      'msg_synth_1',
    ]);
    const summary = sessions.appended[0];
    expect(summary.role).toBe('system');
    expect(summary.parentMessageId).toBe('msg_u2');
    const text = summary.parts[0];
    expect(text.type).toBe('text');
    if (text.type === 'text') {
      expect(text.text).toContain('[summary of earlier turns]');
      expect(text.text).toContain('now add tests');
    }
  });

  test('summarize-to keeps the tail and summarizes the prefix', async () => {
    const { stack, sessions } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    stack.push('msg_u2', 'snap_2');

    const prompt = await stack.rewind('msg_u2', 'summarize-to');

    expect(prompt).toBe('now add tests');
    expect(sessions.truncations).toEqual([{ kind: 'after', id: 'msg_u2' }]);
    expect(sessions.messages.map((m) => m.id)).toEqual([
      'msg_u1',
      'msg_a1',
      'msg_u2',
      'msg_a2',
      'msg_synth_1',
    ]);
    const summary = sessions.appended[0];
    const text = summary.parts[0];
    if (text.type === 'text') {
      expect(text.text).toContain('[summary of later turns]');
      expect(text.text).toContain('fix the add function');
    }
  });

  test('rewind to an unknown message throws', async () => {
    const { stack } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    await expect(stack.rewind('msg_nope', 'both')).rejects.toThrow(ArgoError);
  });

  test('rewind rejects an unknown mode', async () => {
    const { stack } = makeStack(conversation());
    stack.push('msg_u1', 'snap_1');
    await expect(
      stack.rewind('msg_u1', 'sideways' as never),
    ).rejects.toThrow(ArgoError);
  });

  test('rewind without a snapshot source fails loudly for code modes', async () => {
    const stack = new UndoStack({ sessionId: 'ses_test' });
    stack.push('msg_u1', 'snap_1');
    await expect(stack.rewind('msg_u1', 'code')).rejects.toThrow(ArgoError);
  });

  test('rewind without a session source fails loudly for conversation modes', async () => {
    const stack = new UndoStack({ sessionId: 'ses_test' });
    stack.push('msg_u1', 'snap_1');
    await expect(stack.rewind('msg_u1', 'conversation')).rejects.toThrow(ArgoError);
  });

  test('rewind works with a store that only implements truncateAfter', async () => {
    const messages = conversation();
    const truncations: string[] = [];
    const store: UndoSessionSource = {
      async getMessages() {
        return [...messages];
      },
      async truncateAfter(_s, id) {
        truncations.push(id);
      },
    };
    const stack = new UndoStack({ sessionId: 'ses_test', sessions: store });
    stack.push('msg_u2', 'snap_2');

    await stack.rewind('msg_u2', 'conversation');
    // Falls back to truncating after the message preceding the target.
    expect(truncations).toEqual(['msg_a1']);
  });

  test('summarize-from on an empty tail still produces a summary message', async () => {
    const { stack, sessions } = makeStack([userMessage('msg_u1', 'hello')]);
    stack.push('msg_u1', 'snap_1');

    await stack.rewind('msg_u1', 'summarize-from');
    expect(sessions.appended).toHaveLength(1);
    const text = sessions.appended[0].parts[0];
    if (text.type === 'text') {
      expect(text.text).toContain('no earlier turns to summarize');
    }
  });
});
