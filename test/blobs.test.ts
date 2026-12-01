import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError } from '../src/core/errors';
import { BlobStore } from '../src/storage/blobs';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

let dir: string;
let store: BlobStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argo-blobs-'));
  store = new BlobStore(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('put', () => {
  test('returns the sha256 hex digest of the bytes', async () => {
    const data = enc('hello argonaut');
    const hash = await store.put(data);
    expect(hash).toBe(sha(data));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('is content addressed: same bytes, same hash, one file', async () => {
    const a = await store.put(enc('duplicate payload'));
    const b = await store.put(enc('duplicate payload'));
    expect(a).toBe(b);
    const shard = await readdir(join(dir, a.slice(0, 2)));
    expect(shard).toEqual([a]);
  });

  test('different bytes produce different hashes', async () => {
    const a = await store.put(enc('one'));
    const b = await store.put(enc('two'));
    expect(a).not.toBe(b);
  });

  test('creates the shard directory on demand', async () => {
    const hash = await store.put(enc('nested'));
    const shard = join(dir, hash.slice(0, 2));
    expect((await readdir(shard)).includes(hash)).toBe(true);
  });

  test('stores binary bytes losslessly', async () => {
    const data = new Uint8Array([0, 1, 2, 250, 255, 0, 128]);
    const hash = await store.put(data);
    expect(Array.from(await store.get(hash))).toEqual(Array.from(data));
  });

  test('handles empty input', async () => {
    const hash = await store.put(new Uint8Array(0));
    expect(hash).toBe(sha(new Uint8Array(0)));
    expect((await store.get(hash)).byteLength).toBe(0);
  });

  test('leaves no temp files behind', async () => {
    const hash = await store.put(enc('clean'));
    const entries = await readdir(join(dir, hash.slice(0, 2)));
    expect(entries.filter((e) => e.startsWith('.tmp-'))).toEqual([]);
  });

  test('repairs a same-sized corrupted blob', async () => {
    const data = enc('abcdefgh');
    const hash = sha(data);
    // Same byte length, different content: size alone must not be trusted.
    const shard = join(dir, hash.slice(0, 2));
    await mkdir(shard, { recursive: true });
    await writeFile(join(shard, hash), 'XXXXXXXX');
    expect(await store.put(data)).toBe(hash);
    expect(dec(await store.get(hash))).toBe('abcdefgh');
  });

  test('concurrent puts of identical bytes agree on one hash', async () => {
    const data = enc('concurrent payload');
    const [a, b] = await Promise.all([store.put(data), store.put(data)]);
    expect(a).toBe(b);
    expect(dec(await store.get(a))).toBe('concurrent payload');
    const entries = await readdir(join(dir, a.slice(0, 2)));
    expect(entries).toEqual([a]);
  });

  test('stores a subarray view without trailing bytes', async () => {
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const view = backing.subarray(1, 4);
    const hash = await store.put(view);
    expect(hash).toBe(sha(new Uint8Array([2, 3, 4])));
    expect(Array.from(await store.get(hash))).toEqual([2, 3, 4]);
  });

  test('overwrites a truncated existing blob', async () => {
    const data = enc('full content here');
    const hash = sha(data);
    // Simulate a crash that left a short file at the final path.
    const shard = join(dir, hash.slice(0, 2));
    await mkdir(shard, { recursive: true });
    await writeFile(join(shard, hash), 'short');
    await store.put(data);
    expect(dec(await store.get(hash))).toBe('full content here');
  });
});

describe('get', () => {
  test('round-trips text', async () => {
    const hash = await store.put(enc('round trip'));
    expect(dec(await store.get(hash))).toBe('round trip');
  });

  test('round-trips large payloads', async () => {
    const data = new Uint8Array(512 * 1024).fill(7);
    const hash = await store.put(data);
    const back = await store.get(hash);
    expect(back.byteLength).toBe(data.byteLength);
    expect(sha(back)).toBe(hash);
  });

  test('throws blob.not_found for an unknown digest', async () => {
    const missing = sha(enc('never stored'));
    const err = (await store.get(missing).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe('blob.not_found');
  });

  test('throws blob.not_found for a malformed hash', async () => {
    for (const bad of ['', 'abc', 'ZZ'.repeat(32), 'a'.repeat(63)]) {
      const err = (await store.get(bad).catch((e) => e)) as ArgoError;
      expect(err).toBeInstanceOf(ArgoError);
      expect(err.code).toBe('blob.not_found');
    }
  });

  test('throws blob.corrupt when on-disk bytes do not match the digest', async () => {
    const hash = await store.put(enc('original'));
    await writeFile(join(dir, hash.slice(0, 2), hash), 'tampered');
    const err = (await store.get(hash).catch((e) => e)) as ArgoError;
    expect(err).toBeInstanceOf(ArgoError);
    expect(err.code).toBe('blob.corrupt');
    expect(err.message).toContain(hash.slice(0, 12));
  });
});

describe('layout', () => {
  test('blob lives at <dir>/<first two hex>/<hash>', async () => {
    const hash = await store.put(enc('layout'));
    const onDisk = await readFile(join(dir, hash.slice(0, 2), hash));
    expect(sha(new Uint8Array(onDisk))).toBe(hash);
  });

  test('two stores over the same dir share content', async () => {
    const hash = await store.put(enc('shared'));
    const other = new BlobStore(dir);
    expect(dec(await other.get(hash))).toBe('shared');
  });
});
