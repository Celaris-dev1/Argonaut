import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginTip } from '../src/cli/login-tip.ts';
import { getKeychain } from '../src/core/keychain.ts';
import { saveSignIn } from '../src/providers/argo.ts';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 23, 12);

function fresh(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), 'argonaut-tip-'));
  return { HOME: home, ARGO_HOME: join(home, 'argo'), ARGONAUT_KEYCHAIN: 'file' };
}
const tip = (env: NodeJS.ProcessEnv, at = T0, model: string | undefined = 'argo/qwen4-35b-a3b-abliterated') =>
  loginTip({ model, command: '/login', env, now: () => at });

describe('login tip', () => {
  test('says what to type, that it is free and that it is not compulsory', async () => {
    const text = await tip(fresh());
    expect(text).toContain('/login');
    expect(text).toContain('free');
    expect(text).toContain('not compulsory');
  });

  test('once a day, two different days, then never again', async () => {
    const env = fresh();
    expect(await tip(env)).toBeDefined();
    expect(await tip(env, T0 + 1000)).toBeUndefined();
    expect(await tip(env, T0 + DAY)).toBeDefined();
    expect(await tip(env, T0 + 2 * DAY)).toBeUndefined();
    expect(await tip(env, T0 + 30 * DAY)).toBeUndefined();
  });

  test('never when signed in, on another provider, or switched off', async () => {
    const signedIn = fresh();
    await saveSignIn(getKeychain(signedIn), { token: 'agt_test', expiresAt: null });
    expect(await tip(signedIn)).toBeUndefined();
    expect(await tip(fresh(), T0, 'anthropic/claude')).toBeUndefined();
    expect(await loginTip({ model: undefined, command: '/login', env: fresh() })).toBeUndefined();
    expect(await tip({ ...fresh(), ARGONAUT_NO_LOGIN_TIP: '1' })).toBeUndefined();
  });

  test('stays quiet when its note cannot be saved', async () => {
    const env = fresh();
    writeFileSync(env.ARGO_HOME!, 'a file, not a folder');
    expect(await tip(env)).toBeUndefined();
  });
});
