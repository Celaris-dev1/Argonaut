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
 * `put` is idempotent: identical bytes always map to the same hash and an
 * already-present, intact blob is never rewritten. `get` verifies the digest of
 * what is read from disk and throws a coded `ArgoError` on corruption or
 * absence.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError } from '../core/errors';

/** Module-local error codes (ArgoError accepts any string code). */
const BlobCodes = {
  Write: 'blob.write',
  NotFound: 'blob.not_found',
  Corrupt: 'blob.corrupt',
} as const;

/** sha256 hex digest of `data`. */
function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** `<dir>/ab/abcdef...` layout: two-level fan-out by digest prefix. */
function blobPath(dir: string, hash: string): string {
  return join(dir, hash.slice(0, 2), hash);
}

export class BlobStore {
  constructor(private dir: string) {}

  /**
   * Store `data` and return its sha256 hex digest. Idempotent: if an intact
   * blob is already present (same size *and* same digest), the digest is
   * returned without touching disk. A same-sized but corrupted file is
   * repaired by rewriting it.
   */
  async put(data: Uint8Array): Promise<string> {
    const hash = sha256Hex(data);
    const finalPath = blobPath(this.dir, hash);
    if (await isIntact(finalPath, hash, data.byteLength)) return hash;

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
      // Windows refuses to replace a file that another writer of the same bytes just put there.
      if (await isIntact(finalPath, hash, data.byteLength)) return hash;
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
}

/**
 * True when `path` holds a regular file of `size` bytes whose digest is
 * `hash`. Size alone is not enough: a crash or external edit can leave a
 * same-length file with different bytes, which would otherwise stay corrupt
 * forever because `put` would skip the rewrite.
 */
async function isIntact(path: string, hash: string, size: number): Promise<boolean> {
  try {
    const existing = await stat(path);
    if (!existing.isFile() || existing.size !== size) return false;
    return sha256Hex(await readFile(path)) === hash;
  } catch {
    return false;
  }
}
