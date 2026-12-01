import { ArgoError } from '../core/errors';

/**
 * Identifier generation for Argonaut.
 *
 * IDs are `<prefix>_<uuidv7-ish>`: a 48-bit big-endian millisecond timestamp
 * followed by a version nibble (`7`), a 12-bit monotonic counter, the RFC 4122
 * variant bits and 60 bits of CSPRNG entropy. Because the timestamp leads the
 * payload, plain lexicographic sorting of IDs reproduces creation order, which
 * lets storage layers use IDs as tie-breakers without a separate sequence.
 *
 * The counter makes IDs strictly increasing even for calls that land in the
 * same millisecond, and a clock that jumps backwards is clamped to the last
 * observed millisecond so ordering never inverts.
 */

/** `ses`, `msg`, `prt`, `tool`, `snap`, `job`, ... */
const PREFIX_PATTERN = /^[a-z][a-z0-9]{0,31}$/;

const MAX_COUNTER = 0xfff;

let lastMs = 0;
let counter = 0;

function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

/** Single random byte in `0..255`. */
function randomByte(): number {
  return randomBytes(1)[0] ?? 0;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

function normalizePrefix(prefix: string): string {
  if (typeof prefix !== 'string') {
    throw new ArgoError(
      'id.invalid_prefix',
      `id prefix must be a string, received ${typeof prefix}`,
    );
  }
  // Tolerate callers that already wrote the separator.
  const trimmed = prefix.endsWith('_') ? prefix.slice(0, -1) : prefix;
  if (!PREFIX_PATTERN.test(trimmed)) {
    throw new ArgoError(
      'id.invalid_prefix',
      `invalid id prefix ${JSON.stringify(prefix)}: expected 1-32 lowercase alphanumerics starting with a letter`,
    );
  }
  return trimmed;
}

function nextStamp(): { ms: number; seq: number } {
  const now = Date.now();
  if (now > lastMs) {
    lastMs = now;
    // Reset the counter deterministically so a burst of ids inside one
    // millisecond always fits before the counter has to borrow a millisecond.
    // Cross-process collisions are already prevented by the 60-bit random tail.
    counter = 0;
  } else {
    counter += 1;
    if (counter > MAX_COUNTER) {
      // Burn a millisecond rather than wrapping and losing sortability.
      lastMs += 1;
      counter = 0;
    }
  }
  return { ms: lastMs, seq: counter };
}

/**
 * Create a new sortable, crypto-random identifier with the given prefix.
 *
 * @throws {ArgoError} `id.invalid_prefix` when the prefix is malformed.
 */
export function newId(prefix: string): string {
  const p = normalizePrefix(prefix);
  const { ms, seq } = nextStamp();

  const time = ms.toString(16).padStart(12, '0');
  const seqHex = seq.toString(16).padStart(3, '0');
  const variant = (0x8 | (randomByte() & 0x3)).toString(16);
  const tail = toHex(randomBytes(8)).slice(0, 15);

  return `${p}_${time}7${seqHex}${variant}${tail}`;
}
