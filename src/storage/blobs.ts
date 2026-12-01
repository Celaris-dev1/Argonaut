/**
 * blob-store module (contract §0).
 *
 * Content-addressed binary store rooted under the Argonaut data dir. Blobs are
 * keyed by their sha256 digest and stored two levels deep
 * (`<dir>/ab/abcdef...`) so no single directory accumulates millions of
 * entries. Writes go to a uniquely-named temp file in the same directory and
 * are renamed into place, so a concurrent or crashed writer can never leave a
 * half-written blob visible under its final name.
 *
 * `put` is idempotent: identical bytes always map to the same hash and the
 * file is never rewritten once present. `get` verifies the digest of what is
 * read from disk and throws a coded `ArgoError` on corruption or absence.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError } from '../core/errors';

/** Module-local error codes (ArgoError accepts any string code). */
export const BlobCodes = {
  Write: 'blob.write',
  Read: 'blob.read',
  NotFound: 'blob.not_found',
  Corrupt: 'blob.corrupt',
} as const;

/** sha256 hex digest of `data`. */
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** `<dir>/ab/abcdef...` layout: two-level fan-out by digest prefix. */
function blobPath(dir: string, hash: string): string {
  return join(dir, hash.slice(0, 2), hash);
}

export class BlobStore {
  constructor(private dir: string) {}

  /**
   * Store `data` and return its sha256 hex digest. Idempotent: if the blob is
   * already present (verified by size), the digest is returned without
   * touching disk.
   */
  async put(data: Uint8Array): Promise<string> {
    const hash = sha256Hex(data);
    const finalPath = blobPath(this.dir, hash);
    try {
      const existing = await stat(finalPath);
      if (existing.isFile() && existing.size === data.byteLength) return hash;
    } catch {
      // not present yet — fall through to write
    }

    const shard = join(this.dir, hash.slice(0, 2));
    const tmp = join(shard, `.tmp-${hash.slice(0, 8)}-${randomBytes(6).toString('hex')}`);
    try {
      await mkdir(shard, { recursive: true });
      await writeFile(tmp, data);
      await rename(tmp, finalPath);
    } catch (e) {
      try {
        await unlink(tmp);
      } catch {
        /* tmp may never have been created */
      }
      throw new ArgoError(BlobCodes.Write, `failed to store blob ${hash.slice(0, 12)}`, e);
    }
    return hash;
  }

  /**
   * Read the blob stored under `hash`. Throws `blob.not_found` when absent
   * and `blob.corrupt` when the on-disk bytes do not hash to `hash`.
   */
  async get(hash: string): Promise<Uint8Array> {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new ArgoError(BlobCodes.NotFound, `invalid blob hash: ${hash}`);
    }
    let buf: Buffer;
    try {
      buf = await readFile(blobPath(this.dir, hash));
    } catch {
      throw new ArgoError(BlobCodes.NotFound, `blob ${hash.slice(0, 12)} not found`);
    }
    const actual = sha256Hex(buf);
    if (actual !== hash) {
      throw new ArgoError(
        BlobCodes.Corrupt,
        `blob ${hash.slice(0, 12)} corrupt on disk (hashes to ${actual.slice(0, 12)})`,
      );
    }
    return new Uint8Array(buf);
  }

  /** True when a blob with this digest exists on disk. */
  async has(hash: string): Promise<boolean> {
    try {
      return (await stat(blobPath(this.dir, hash))).isFile();
    } catch {
      return false;
    }
  }
}
