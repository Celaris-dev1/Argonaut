import { describe, expect, test } from 'bun:test';
import { EventBus } from '../src/core/event-bus';
import {
  FinishNotifier,
  createFinishNotifier,
  detectNotifyProtocol,
  encodeNotification,
  encodeTitle,
  sanitizeText,
  type NotifySink,
} from '../src/tui/notify';

/** Recording sink that pretends to be a tty. */
function fakeSink(tty = true): NotifySink & { out: string[]; text(): string } {
  const out: string[] = [];
  return {
    out,
    write(s: string) {
      out.push(s);
    },
    isTty() {
      return tty;
    },
    text() {
      return out.join('');
    },
  };
}

/** Deterministic clock. */
function clock(start = 10_000) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

describe('detectNotifyProtocol', () => {
  test('kitty window id wins', () => {
    expect(detectNotifyProtocol({ KITTY_WINDOW_ID: '1', TERM: 'xterm-256color' })).toBe('osc99');
  });

  test('TERM_PROGRAM hints map to osc9', () => {
    expect(detectNotifyProtocol({ TERM_PROGRAM: 'iTerm.app' })).toBe('osc9');
    expect(detectNotifyProtocol({ TERM_PROGRAM: 'WezTerm' })).toBe('osc9');
    expect(detectNotifyProtocol({ TERM_PROGRAM: 'vscode' })).toBe('osc9');
  });

  test('rxvt maps to osc777', () => {
    expect(detectNotifyProtocol({ TERM: 'rxvt-unicode-256color' })).toBe('osc777');
  });

  test('unknown terminals fall back to bell', () => {
    expect(detectNotifyProtocol({ TERM: 'dumb' })).toBe('bell');
    expect(detectNotifyProtocol({})).toBe('bell');
  });
});

describe('sanitizeText', () => {
  test('strips control characters and collapses whitespace', () => {
    expect(sanitizeText('a\x1b[31mb\n\n  c', 100)).toBe('a [31mb c');
  });

  test('truncates with an ellipsis', () => {
    const out = sanitizeText('x'.repeat(50), 10);
    expect(out.length).toBe(10);
    expect(out.endsWith('…')).toBe(true);
  });

  test('leaves short text untouched', () => {
    expect(sanitizeText('  hello world  ', 40)).toBe('hello world');
  });
});

describe('encodeNotification', () => {
  test('osc9 carries only the body', () => {
    expect(encodeNotification('osc9', 'T', 'done')).toBe('\x1b]9;done\x07');
  });

  test('osc777 carries title and body', () => {
    expect(encodeNotification('osc777', 'T', 'done')).toBe('\x1b]777;notify;T;done\x07');
  });

  test('osc99 emits title then body parts', () => {
    const s = encodeNotification('osc99', 'T', 'done');
    expect(s).toContain('\x1b]99;i=1:d=0;T\x1b\\');
    expect(s).toContain('\x1b]99;i=1:p=body;done\x1b\\');
  });

  test('bell is a single BEL', () => {
    expect(encodeNotification('bell', 'T', 'done')).toBe('\x07');
  });

  test('sanitizes injected escapes', () => {
    expect(encodeNotification('osc9', 'T', 'a\x1b]2;evil\x07b')).toBe('\x1b]9;a ]2;evil b\x07');
  });
});

describe('encodeTitle', () => {
  test('wraps in OSC 2', () => {
    expect(encodeTitle('Argonaut')).toBe('\x1b]2;Argonaut\x07');
  });
});

describe('FinishNotifier', () => {
  test('notifies when unfocused', () => {
    const sink = fakeSink();
    const c = clock();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' }, now: c.now });
    n.blur();
    expect(n.notifyTurnEnd()).toBe(true);
    expect(sink.text()).toContain('\x1b]9;Turn complete\x07');
    expect(sink.text()).toContain('\x1b]2;● Argonaut\x07');
  });

  test('stays quiet when focused', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    expect(n.notifyTurnEnd()).toBe(false);
    expect(sink.out.length).toBe(0);
  });

  test('honors the notifications flag', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, enabled: false, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    expect(n.notifyTurnEnd()).toBe(false);
    expect(sink.out.length).toBe(0);

    n.applyConfig({ notifications: true });
    expect(n.isEnabled()).toBe(true);
    expect(n.notifyTurnEnd()).toBe(true);
  });

  test('applyConfig can disable', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    n.applyConfig({ notifications: false });
    expect(n.notifyTurnEnd()).toBe(false);
  });

  test('no-ops on a non-tty sink', () => {
    const sink = fakeSink(false);
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    expect(n.notifyTurnEnd()).toBe(false);
    expect(sink.out.length).toBe(0);
  });

  test('throttles rapid notifications', () => {
    const sink = fakeSink();
    const c = clock();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' }, now: c.now, minIntervalMs: 500 });
    n.blur();
    expect(n.notifyTurnEnd()).toBe(true);
    expect(n.notifyTurnEnd()).toBe(false);
    c.advance(600);
    expect(n.notifyTurnEnd()).toBe(true);
  });

  test('bell protocol emits only BEL and leaves the title alone', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM: 'dumb' } });
    n.blur();
    expect(n.notifyTurnEnd()).toBe(true);
    expect(sink.text()).toBe('\x07');
  });

  test('error turns use a failure glyph and body', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    n.notifyTurnEnd({ ok: false });
    expect(sink.text()).toContain('\x1b]2;✖ Argonaut\x07');
    expect(sink.text()).toContain('\x1b]9;Turn failed\x07');
  });

  test('custom title and summary are used', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    n.notifyTurnEnd({ title: 'Build', summary: '3 files changed' });
    expect(sink.text()).toContain('\x1b]9;3 files changed\x07');
    expect(sink.text()).toContain('● Build');
  });

  test('explicit focused override suppresses the notification', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    expect(n.notifyTurnEnd({ focused: true })).toBe(false);
  });

  test('restores the title on refocus, once', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' }, appTitle: 'Argonaut' });
    n.blur();
    n.notifyTurnEnd();
    sink.out.length = 0;
    n.focus();
    expect(sink.text()).toBe('\x1b]2;Argonaut\x07');
    sink.out.length = 0;
    n.focus();
    expect(sink.out.length).toBe(0);
  });

  test('does not restore a title it never changed', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM: 'dumb' } });
    n.blur();
    n.notifyTurnEnd();
    sink.out.length = 0;
    n.focus();
    expect(sink.out.length).toBe(0);
  });

  test('setFocused is idempotent', () => {
    const sink = fakeSink();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.blur();
    n.blur();
    expect(n.isFocused()).toBe(false);
    n.focus();
    n.focus();
    expect(n.isFocused()).toBe(true);
  });
});

describe('FinishNotifier.attach', () => {
  test('notifies on assistant message.end while unfocused', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.attach(bus);
    n.blur();

    bus.emit('message.start', { sessionId: 's1', messageId: 'm1', role: 'assistant' });
    bus.emit('message.end', { sessionId: 's1', messageId: 'm1', usage: {} as never, costUsd: 0 });

    expect(sink.text()).toContain('\x1b]9;Turn complete\x07');
  });

  test('ignores user messages', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.attach(bus);
    n.blur();

    bus.emit('message.start', { sessionId: 's1', messageId: 'u1', role: 'user' });
    bus.emit('message.end', { sessionId: 's1', messageId: 'u1', usage: {} as never, costUsd: 0 });

    expect(sink.out.length).toBe(0);
  });

  test('ignores message.end without a matching start', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.attach(bus);
    n.blur();

    bus.emit('message.end', { sessionId: 's1', messageId: 'ghost', usage: {} as never, costUsd: 0 });
    expect(sink.out.length).toBe(0);
  });

  test('detach stops notifications', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    const detach = n.attach(bus);
    n.blur();
    detach();

    bus.emit('message.start', { sessionId: 's1', messageId: 'm1', role: 'assistant' });
    bus.emit('message.end', { sessionId: 's1', messageId: 'm1', usage: {} as never, costUsd: 0 });
    expect(sink.out.length).toBe(0);
  });

  test('dispose detaches everything', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.attach(bus);
    n.attach(bus);
    n.blur();
    n.dispose();

    bus.emit('message.start', { sessionId: 's1', messageId: 'm1', role: 'assistant' });
    bus.emit('message.end', { sessionId: 's1', messageId: 'm1', usage: {} as never, costUsd: 0 });
    expect(sink.out.length).toBe(0);
  });

  test('role map stays bounded', () => {
    const sink = fakeSink();
    const bus = new EventBus();
    const n = new FinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    n.attach(bus);
    for (let i = 0; i < 600; i++) {
      bus.emit('message.start', { sessionId: 's1', messageId: `m${i}`, role: 'user' });
    }
    // The oldest entries were evicted, so ending m0 is a no-op.
    n.blur();
    bus.emit('message.end', { sessionId: 's1', messageId: 'm0', usage: {} as never, costUsd: 0 });
    expect(sink.out.length).toBe(0);
  });
});

describe('createFinishNotifier', () => {
  test('returns a working notifier', () => {
    const sink = fakeSink();
    const n = createFinishNotifier({ sink, env: { TERM_PROGRAM: 'iTerm.app' } });
    expect(n).toBeInstanceOf(FinishNotifier);
    expect(n.protocolName()).toBe('osc9');
    n.blur();
    expect(n.notifyTurnEnd()).toBe(true);
  });
});
