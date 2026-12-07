// SlashRegistry: the command table shared by completion, palette and /help.
import { describe, test, expect } from 'bun:test';
import { SlashRegistry, type SlashCommand } from '../src/tui/commands/registry.ts';
import { ArgoError } from '../src/core/errors.ts';

const cmd = (name: string, description = `${name} command`): SlashCommand => ({
  name,
  description,
  run: () => {},
});

describe('SlashRegistry', () => {
  test('register then get by name', () => {
    const r = new SlashRegistry();
    const c = cmd('model');
    r.register(c);
    expect(r.get('model')).toBe(c);
  });

  test('get accepts a leading slash', () => {
    const r = new SlashRegistry();
    r.register(cmd('help'));
    expect(r.get('/help')?.name).toBe('help');
  });

  test('get returns undefined for unknown names', () => {
    expect(new SlashRegistry().get('nope')).toBeUndefined();
  });

  test('list keeps registration order', () => {
    const r = new SlashRegistry();
    r.register(cmd('model'));
    r.register(cmd('clear'));
    r.register(cmd('help'));
    expect(r.list().map((c) => c.name)).toEqual(['model', 'clear', 'help']);
  });

  test('a duplicate name is rejected with a coded error', () => {
    const r = new SlashRegistry();
    r.register(cmd('help'));
    let err: unknown;
    try {
      r.register(cmd('/help'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe('command.duplicate');
    expect(r.list()).toHaveLength(1);
  });

  test('run receives the args and context', async () => {
    const r = new SlashRegistry();
    const seen: string[] = [];
    r.register({
      name: 'echo',
      description: 'echo',
      args: '<text>',
      run: (args, ctx) => {
        seen.push(args);
        ctx.print(args);
      },
    });
    const printed: string[] = [];
    await r.get('echo')!.run('hi there', { app: {}, client: {}, print: (t) => printed.push(t) });
    expect(seen).toEqual(['hi there']);
    expect(printed).toEqual(['hi there']);
  });
});
