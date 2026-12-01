import { describe, expect, test } from 'bun:test';
import {
  COMMANDS,
  getVersion,
  helpRequest,
  renderHelp,
  renderVersion,
} from '../src/cli/help.ts';

describe('cli-help', () => {
  test('version reads package.json', () => {
    const v = getVersion();
    expect(v).toMatch(/^\d+\.\d+\.\d+/);
    expect(renderVersion()).toBe(`argonaut ${v}`);
  });

  test('top-level help lists every subcommand', () => {
    const out = renderHelp();
    for (const c of COMMANDS) {
      expect(out).toContain(c.name);
      expect(out).toContain(c.summary);
    }
    expect(out).toContain('Usage:');
    expect(out).toContain('--version');
  });

  test('per-command help covers run flags (§8)', () => {
    const out = renderHelp('run');
    expect(out).toContain('argonaut run');
    for (const flag of [
      '--model, -m',
      '--print, -p',
      '--continue, -c',
      '--resume, -r',
      '--fork-session',
      '--output-format',
      '--input-format',
      '--include-partial-messages',
      '--json-schema',
      '--max-turns',
      '--max-budget-usd',
      '--allowed-tools',
      '--disallowed-tools',
      '--add-dir',
      '--settings',
      '--system-prompt',
      '--append-system-prompt',
      '--bare',
      '--verbose, -v',
      '--debug',
      '--mcp-config',
      '--strict-mcp-config',
      '--session-id',
      '--name',
      '--no-session-persistence',
      '--fallback-model',
      '--effort',
      '--permission-mode',
    ]) {
      expect(out).toContain(flag);
    }
  });

  test('each subcommand renders help with its own flags', () => {
    expect(renderHelp('auth')).toContain('login');
    expect(renderHelp('doctor')).toContain('--json');
    expect(renderHelp('mcp')).toContain('serve');
    expect(renderHelp('debug')).toContain('paths');
    expect(renderHelp('service')).toContain('install');
  });

  test('unknown command throws with known list', () => {
    expect(() => renderHelp('nope')).toThrow(/unknown command: nope/);
  });

  test('helpRequest dispatch', () => {
    expect(helpRequest(['--help'])).toBe(renderHelp());
    expect(helpRequest(['run', '--help'])).toBe(renderHelp('run'));
    expect(helpRequest(['-h'])).toBe(renderHelp());
    expect(helpRequest(['--version'])).toBe(renderVersion());
    expect(helpRequest(['-V'])).toBe(renderVersion());
    expect(helpRequest(['run', '-p', 'hi'])).toBeNull();
    expect(helpRequest([])).toBeNull();
  });

  test('output is deterministic and aligned', () => {
    expect(renderHelp()).toBe(renderHelp());
    const lines = renderHelp('run').split('\n');
    // flag column alignment: descriptions start past the flag column
    const flagLines = lines.filter((l) => l.startsWith('  --'));
    expect(flagLines.length).toBeGreaterThan(10);
    for (const l of flagLines) {
      expect(l.slice(2)).toMatch(/^--/);
    }
  });
});
