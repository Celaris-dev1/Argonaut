/**
 * tool-truncator (contract §2).
 *
 * Every tool result that reaches the model is capped by `tool_output.max_lines`
 * (default 2000) and `tool_output.max_bytes` (default 50 KiB). When a result
 * overflows, the *full* text is written to a spill file under the data dir and
 * the returned `ToolOutput` points at it via `spilledToFile`, so the model can
 * page through the remainder with the `read` tool.
 *
 * The function is intentionally synchronous: it is called from tool `execute`
 * implementations that already have the full text in memory, and the write is a
 * single small file.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolOutput } from '../core/types';

/** Default line cap when the config omits / mangles `tool_output.max_lines`. */
const DEFAULT_MAX_LINES = 2000;

/** Default byte cap (50 KiB) when the config omits / mangles `tool_output.max_bytes`. */
const DEFAULT_MAX_BYTES = 50 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

/**
 * Coerce a config value into a usable positive integer, falling back on garbage.
 * Fractional values are floored but never collapse to 0 (a limit of `0.5` still
 * means "keep at least one line / byte" rather than "keep nothing").
 */
function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Cut `text` so its UTF-8 encoding fits in `maxBytes` without splitting a
 * multi-byte code point. Prefers to end on a line boundary; if the text has no
 * newline in range the partial line is kept.
 */
function cutToBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;

  let out = decoder.decode(bytes.subarray(0, maxBytes));
  // A cut inside a code point decodes to U+FFFD; drop the partial character.
  if (out.endsWith('\uFFFD')) out = out.slice(0, -1);

  const lastNewline = out.lastIndexOf('\n');
  if (lastNewline > 0) out = out.slice(0, lastNewline);

  return out;
}

/**
 * Count logical lines. A single trailing newline terminates the last line
 * rather than starting a new empty one, so a 2000-line file that ends with
 * `\n` is 2000 lines — not 2001 — and is not spuriously truncated.
 */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n').length;
}

function spillName(): string {
  // Sortable-ish, collision-resistant, no dependency on lib/id (kept isolated).
  return `tool-output-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.txt`;
}

/**
 * Truncate a tool result to the configured limits.
 *
 * - Within limits: returns `{ text }` untouched (no `truncated`, no spill file).
 * - Over limits: returns the head of the text plus a trailing notice, sets
 *   `truncated: true`, and writes the complete original text to `spillDir`.
 *
 * The notice is appended *after* truncation and is not counted against the
 * limits, so the model always learns where the full output lives.
 */
export function truncate(
  text: string,
  cfg: { max_lines: number; max_bytes: number },
  spillDir: string,
): ToolOutput {
  const maxLines = positiveInt(cfg?.max_lines, DEFAULT_MAX_LINES);
  const maxBytes = positiveInt(cfg?.max_bytes, DEFAULT_MAX_BYTES);

  const totalBytes = byteLength(text);
  const totalLines = countLines(text);

  const linesOver = totalLines > maxLines;
  const bytesOver = totalBytes > maxBytes;
  if (!linesOver && !bytesOver) return { text };

  let kept = linesOver ? text.split('\n').slice(0, maxLines).join('\n') : text;
  if (byteLength(kept) > maxBytes) kept = cutToBytes(kept, maxBytes);

  let spilledToFile: string | undefined;
  let spillError: string | undefined;
  try {
    mkdirSync(spillDir, { recursive: true });
    const path = join(spillDir, spillName());
    writeFileSync(path, text, 'utf8');
    spilledToFile = path;
  } catch (err) {
    // Never fail a tool call because the spill file could not be written; the
    // truncated head is still useful and the notice explains the loss.
    spillError = err instanceof Error ? err.message : String(err);
  }

  const shownLines = countLines(kept);
  const shownBytes = byteLength(kept);
  const where = spilledToFile
    ? `full output: ${spilledToFile}`
    : `full output could not be saved (${spillError ?? 'unknown error'})`;

  const notice =
    `\n\n[truncated: showing ${shownLines} of ${totalLines} lines, ` +
    `${shownBytes} of ${totalBytes} bytes — ${where}]`;

  const output: ToolOutput = { text: kept + notice, truncated: true };
  if (spilledToFile) output.spilledToFile = spilledToFile;
  return output;
}
