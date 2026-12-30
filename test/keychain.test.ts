import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileMode } from './file-mode.ts';
import { getKeychain } from '../src/core/keychain.ts';
import { ArgoError } from '../src/core/errors.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-keychain-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function envFor(pass?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ARGO_DATA_HOME: dir };
  if (pass !== undefined) env.ARGO_KEYCHAIN_PASS = pass;
  return env;
}

describe('file keychain (key file)', () => {
  test('returns null for an unknown entry', async () => {
    const kc = getKeychain(envFor());
    expect(await kc.get('openai', 'api-key')).toBeNull();
  });

  test('round-trips a secret', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'sk-test-123');
    expect(await kc.get('openai', 'api-key')).toBe('sk-test-123');
  });

  test('persists across instances and processes-equivalent reopen', async () => {
    await getKeychain(envFor()).set('anthropic', 'oauth', '{"access":"a"}');
    expect(await getKeychain(envFor()).get('anthropic', 'oauth')).toBe('{"access":"a"}');
  });

  test('keeps entries separate by service and account', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'one');
    await kc.set('openai', 'other', 'two');
    await kc.set('google', 'api-key', 'three');
    expect(await kc.get('openai', 'api-key')).toBe('one');
    expect(await kc.get('openai', 'other')).toBe('two');
    expect(await kc.get('google', 'api-key')).toBe('three');
  });

  test('overwrites an existing entry', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'old');
    await kc.set('openai', 'api-key', 'new');
    expect(await kc.get('openai', 'api-key')).toBe('new');
  });

  test('delete removes the entry and is idempotent', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'gone');
    await kc.delete('openai', 'api-key');
    expect(await kc.get('openai', 'api-key')).toBeNull();
    await kc.delete('openai', 'api-key');
    await kc.delete('never', 'existed');
  });

  test('never writes the plaintext secret to disk', async () => {
    const secret = 'sk-very-distinctive-value-9f8e7d';
    await getKeychain(envFor()).set('openai', 'api-key', secret);
    const raw = await readFile(join(dir, 'keychain.json'), 'utf8');
    expect(raw.includes(secret)).toBe(false);
  });

  test('creates the key file and data file with mode 0600', async () => {
    await getKeychain(envFor()).set('openai', 'api-key', 'x');
    const key = await stat(join(dir, 'keychain.key'));
    const data = await stat(join(dir, 'keychain.json'));
    expect(key.mode & 0o777).toBe(fileMode(0o600));
    expect(data.mode & 0o777).toBe(fileMode(0o600));
    expect(key.size).toBe(32);
  });

  test('a tampered ciphertext fails authentication', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'secret');
    const file = join(dir, 'keychain.json');
    const doc = JSON.parse(await readFile(file, 'utf8')) as {
      entries: Record<string, { data: string }>;
    };
    const entry = Object.values(doc.entries)[0]!;
    const bytes = Buffer.from(entry.data, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    entry.data = bytes.toString('base64');
    await Bun.write(file, JSON.stringify(doc));

    const err = await kc.get('openai', 'api-key').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
  });

  test('a ciphertext moved to another entry fails authentication (AAD bound)', async () => {
    const kc = getKeychain(envFor());
    await kc.set('openai', 'api-key', 'secret');
    const file = join(dir, 'keychain.json');
    const doc = JSON.parse(await readFile(file, 'utf8')) as {
      entries: Record<string, unknown>;
    };
    const [key, value] = Object.entries(doc.entries)[0]!;
    doc.entries[JSON.stringify(['google', 'api-key'])] = value;
    void key;
    await Bun.write(file, JSON.stringify(doc));

    const err = await kc.get('google', 'api-key').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
  });
});

describe('file keychain (passphrase)', () => {
  test('round-trips with ARGO_KEYCHAIN_PASS and reads back in a new instance', async () => {
    await getKeychain(envFor('correct horse')).set('openrouter', 'api-key', 'or-key');
    expect(await getKeychain(envFor('correct horse')).get('openrouter', 'api-key')).toBe('or-key');
  });

  test('does not create a random key file when a passphrase is used', async () => {
    await getKeychain(envFor('pw')).set('openai', 'api-key', 'x');
    const exists = await stat(join(dir, 'keychain.key')).then(
      () => true,
      () => false,
    );
    expect(exists).toBe(false);
  });

  test('a wrong passphrase fails to decrypt', async () => {
    await getKeychain(envFor('right')).set('openai', 'api-key', 'secret');
    const err = await getKeychain(envFor('wrong'))
      .get('openai', 'api-key')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
  });

  test('an empty ARGO_KEYCHAIN_PASS is treated as unset', async () => {
    await getKeychain(envFor('')).set('openai', 'api-key', 'x');
    const exists = await stat(join(dir, 'keychain.key')).then(
      () => true,
      () => false,
    );
    expect(exists).toBe(true);
  });
});

describe('file keychain (corrupt store)', () => {
  test('a non-JSON keychain file raises a corrupt error instead of returning null', async () => {
    await Bun.write(join(dir, 'keychain.json'), 'not json');
    const err = await getKeychain(envFor())
      .get('openai', 'api-key')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArgoError);
    expect((err as ArgoError).code).toBe('keychain.corrupt');
  });
});
