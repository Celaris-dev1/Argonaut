import { describe, expect, test } from 'bun:test';
import { EventBus } from '../src/core/event-bus';
import type { PermissionRequest, PermissionReply } from '../src/permissions/engine';
import type { PermissionMode } from '../src/core/types';
import {
  PermissionBridge,
  SimplePermissionDialog,
  SimpleQuestionDialog,
  WRITE_ACTIONS,
  autoApprove,
  type AppLike,
  type ClientLike,
  type DialogHandle,
  type QuestionRequest,
} from '../src/tui/permhandler';

function req(id: string, action = 'edit', pattern = './src/a.ts'): PermissionRequest {
  return { id, action, pattern, detail: { path: pattern }, sessionId: 's1' };
}

function makeApp(): AppLike & { open: DialogHandle[]; closed: number; toasts: string[] } {
  const app = {
    open: [] as DialogHandle[],
    closed: 0,
    toasts: [] as string[],
    openDialog(d: DialogHandle) {
      app.open.push(d);
    },
    closeDialog() {
      app.closed += 1;
    },
    toast(msg: string) {
      app.toasts.push(msg);
    },
  };
  return app;
}

function makeClient(): ClientLike & { replies: Array<[string, PermissionReply]>; answers: Array<[string, unknown]> } {
  const client = {
    replies: [] as Array<[string, PermissionReply]>,
    answers: [] as Array<[string, unknown]>,
    replyPermission(id: string, reply: PermissionReply) {
      client.replies.push([id, reply]);
    },
    answerQuestion(callId: string, answer: unknown) {
      client.answers.push([callId, answer]);
    },
  };
  return client;
}

function bridge(opts: {
  bus: EventBus;
  client: ReturnType<typeof makeClient>;
  app: ReturnType<typeof makeApp>;
  mode?: PermissionMode;
}): PermissionBridge {
  return new PermissionBridge({
    bus: opts.bus,
    client: opts.client,
    app: opts.app,
    getMode: () => opts.mode ?? 'ask',
  });
}

describe('autoApprove', () => {
  test('yolo approves everything', () => {
    expect(autoApprove('yolo', req('1', 'shell'))).toBe(true);
    expect(autoApprove('yolo', req('2', 'edit'))).toBe(true);
  });

  test('accept-edits approves write actions only', () => {
    expect(WRITE_ACTIONS.has('edit')).toBe(true);
    expect(autoApprove('accept-edits', req('1', 'edit'))).toBe(true);
    expect(autoApprove('accept-edits', req('2', 'write'))).toBe(true);
    expect(autoApprove('accept-edits', req('3', 'multiedit'))).toBe(true);
    expect(autoApprove('accept-edits', req('4', 'patch'))).toBe(true);
    expect(autoApprove('accept-edits', req('5', 'shell'))).toBe(false);
    expect(autoApprove('accept-edits', req('6', 'read'))).toBe(false);
  });

  test('ask never auto-approves', () => {
    expect(autoApprove('ask', req('1', 'edit'))).toBe(false);
    expect(autoApprove('plan', req('2', 'edit'))).toBe(false);
    expect(autoApprove('dont-ask', req('3', 'edit'))).toBe(false);
  });
});

describe('PermissionBridge — permission flow', () => {
  test('ask mode opens a dialog and routes the reply', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1') });
    expect(app.open).toHaveLength(1);
    expect(client.replies).toHaveLength(0);

    const dialog = app.open[0] as SimplePermissionDialog;
    dialog.choose('once');
    expect(client.replies).toEqual([['r1', 'once']]);
    expect(app.closed).toBe(1);
    p.stop();
  });

  test('reject-with-feedback routes feedback through the dialog', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1') });
    const dialog = app.open[0] as SimplePermissionDialog;
    dialog.setFeedback('use a different file');
    dialog.choose('reject');
    expect(client.replies).toEqual([['r1', 'reject']]);
    expect(app.toasts.some((t) => t.includes('use a different file'))).toBe(true);
    p.stop();
  });

  test('accept-edits auto-approves edits without a dialog', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'accept-edits' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1', 'edit') });
    expect(app.open).toHaveLength(0);
    expect(client.replies).toEqual([['r1', 'once']]);

    // shell still asks
    b.emit('permission.request', { sessionId: 's1', req: req('r2', 'shell') });
    expect(app.open).toHaveLength(1);
    p.stop();
  });

  test('yolo auto-approves everything without a dialog', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'yolo' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1', 'shell') });
    b.emit('permission.request', { sessionId: 's1', req: req('r2', 'edit') });
    expect(app.open).toHaveLength(0);
    expect(client.replies).toEqual([
      ['r1', 'once'],
      ['r2', 'once'],
    ]);
    p.stop();
  });

  test('requests queue while a dialog is open, then present in order', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1') });
    b.emit('permission.request', { sessionId: 's1', req: req('r2') });
    expect(app.open).toHaveLength(1);
    expect(p.pending()).toBe(1);

    (app.open[0] as SimplePermissionDialog).choose('always');
    expect(client.replies).toEqual([['r1', 'always']]);
    // second dialog presented automatically
    expect(app.open).toHaveLength(2);
    expect(p.showing).toBe(true);

    (app.open[1] as SimplePermissionDialog).choose('reject');
    expect(client.replies).toEqual([
      ['r1', 'always'],
      ['r2', 'reject'],
    ]);
    expect(p.showing).toBe(false);
    p.stop();
  });

  test('dismissActive rejects the open dialog and shows the next', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1') });
    b.emit('permission.request', { sessionId: 's1', req: req('r2') });
    p.dismissActive();
    expect(client.replies).toEqual([['r1', 'reject']]);
    expect(app.open).toHaveLength(2);
    p.stop();
  });
});

describe('PermissionBridge — question flow', () => {
  test('routes question.request to a dialog and back to the client', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    const q: QuestionRequest = { header: 'DB', text: 'Which database?', options: ['postgres', 'sqlite'] };
    b.emit('question.request' as never, { sessionId: 's1', callId: 'q1', req: q } as never);

    expect(app.open).toHaveLength(1);
    const dialog = app.open[0] as SimpleQuestionDialog;
    dialog.onKey({ key: '2' });
    dialog.onKey({ key: 'enter' });
    expect(client.answers).toEqual([['q1', { selected: ['sqlite'], freeText: undefined }]]);
    expect(app.closed).toBe(1);
    p.stop();
  });

  test('multi-select toggles options and free text is allowed', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    const q: QuestionRequest = {
      header: 'Tools',
      text: 'Which tools?',
      options: ['a', 'b', 'c'],
      multi: true,
    };
    b.emit('question.request' as never, { sessionId: 's1', callId: 'q2', req: q } as never);
    const dialog = app.open[0] as SimpleQuestionDialog;
    dialog.onKey({ key: '1' });
    dialog.onKey({ key: '3' });
    dialog.onKey({ key: '1' }); // toggle off
    dialog.onKey({ key: 'char', char: 'x' });
    dialog.onKey({ key: 'enter' });
    expect(client.answers).toEqual([['q2', { selected: ['c'], freeText: 'x' }]]);
    p.stop();
  });

  test('esc answers with no selection; questions queue behind permissions', () => {
    const b = new EventBus();
    const client = makeClient();
    const app = makeApp();
    const p = bridge({ bus: b, client, app, mode: 'ask' });
    p.start();

    b.emit('permission.request', { sessionId: 's1', req: req('r1') });
    b.emit('question.request' as never, {
      sessionId: 's1',
      callId: 'q1',
      req: { header: 'H', text: 'T' },
    } as never);
    expect(app.open).toHaveLength(1);
    expect(p.pending()).toBe(1);

    (app.open[0] as SimplePermissionDialog).choose('once');
    // question dialog now up
    expect(app.open).toHaveLength(2);
    (app.open[1] as SimpleQuestionDialog).onKey({ key: 'esc' });
    expect(client.answers).toEqual([['q1', { selected: [] }]]);
    p.stop();
  });
});

describe('SimplePermissionDialog keys', () => {
  test('y/a/n and esc map to replies', () => {
    const mk = (): [SimplePermissionDialog, PermissionReply[]] => {
      const got: PermissionReply[] = [];
      const d = new SimplePermissionDialog(req('x'), (r) => got.push(r));
      return [d, got];
    };
    let [d, got] = mk();
    d.onKey({ key: 'y' });
    expect(got).toEqual(['once']);

    [d, got] = mk();
    d.onKey({ key: '2' });
    expect(got).toEqual(['always']);

    [d, got] = mk();
    d.onKey({ key: 'esc' });
    expect(got).toEqual(['reject']);

    // double answer is a no-op
    [d, got] = mk();
    d.onKey({ key: '1' });
    d.onKey({ key: '3' });
    expect(got).toEqual(['once']);
  });
});
