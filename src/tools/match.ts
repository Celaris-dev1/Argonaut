/**
 * match — find the snippet a model wants to replace, shared by `edit` and `multiedit`.
 *
 * Models copy code almost, but not quite, exactly. Matching goes from strict to
 * tolerant and stops at the first level that finds anything:
 *
 *  1. the exact text;
 *  2. the same text with the file's line endings;
 *  3. whole lines, ignoring trailing whitespace and typographic look-alikes
 *     (curly quotes, long dashes, non-breaking spaces);
 *  4. whole lines, ignoring indentation, when it differs consistently. The
 *     replacement is then re-indented to fit the file;
 *  5. the same without the line numbers of `read`, when they were copied along.
 *
 * Tolerant levels never guess: the caller still requires a unique match, and lines
 * the model left unchanged keep the file's own bytes.
 */

export interface Located {
  /** The file's text to replace. */
  needle: string;
  /** What to put in its place, adapted to the file's line endings and indentation. */
  replacement: string;
  /** Offsets of every match. */
  hits: number[];
}

const LOOKALIKES: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B]/g, "'"],
  [/[\u201C\u201D\u201E\u201F]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, '-'],
  [/\u2026/g, '...'],
  [/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' '],
];

function plain(line: string): string {
  let out = line.trimEnd();
  if (/^[\x00-\x7F]*$/.test(out)) return out;
  for (const [pattern, ascii] of LOOKALIKES) out = out.replace(pattern, ascii);
  return out.trimEnd();
}

const indentOf = (line: string): string => /^[ \t]*/.exec(line)![0];
const isBlank = (line: string): boolean => line.trim() === '';

function occurrences(content: string, needle: string): number[] {
  const hits: number[] = [];
  for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + needle.length)) {
    hits.push(at);
  }
  return hits;
}

/** Lines of `text`, without their line endings, and where each begins. */
function linesOf(text: string): { lines: string[]; starts: number[] } {
  const lines: string[] = [];
  const starts: number[] = [];
  let start = 0;
  for (const raw of text.split('\n')) {
    starts.push(start);
    lines.push(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    start += raw.length + 1;
  }
  return { lines, starts };
}

/** A map from the model's indentation to the file's, or undefined when it is not consistent. */
function indentMap(oldLines: string[], fileLines: string[]): Map<string, string> | undefined {
  const map = new Map<string, string>();
  for (let i = 0; i < oldLines.length; i++) {
    if (isBlank(oldLines[i]!)) continue;
    const from = indentOf(oldLines[i]!);
    const to = indentOf(fileLines[i]!);
    const known = map.get(from);
    if (known !== undefined && known !== to) return undefined;
    map.set(from, to);
  }
  return map;
}

/** Move one replacement line to the file's indentation. */
function reindent(line: string, map: Map<string, string>): string | undefined {
  if (isBlank(line)) return line;
  const indent = indentOf(line);
  const known = map.get(indent);
  if (known !== undefined) return known + line.slice(indent.length);
  // An indentation `old` did not have: extend the deepest known one it builds on.
  const base = [...map.keys()].filter((k) => indent.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (base !== undefined) return map.get(base)! + line.slice(base.length);
  // Shallower than anything in `old`: remove the same amount the file adds or lacks.
  for (const [from, to] of map) {
    if (to.endsWith(from)) return to.slice(0, to.length - from.length) + line;
    if (from.endsWith(to)) {
      const extra = from.length - to.length;
      return extra <= indent.length ? line.slice(extra) : undefined;
    }
  }
  return undefined;
}

function matchLines(content: string, old: string, replacement: string, ignoreIndent: boolean): Located | undefined {
  const file = linesOf(content);
  const wanted = linesOf(old).lines;
  const next = linesOf(replacement).lines;
  // A trailing newline on `old` only marks the end of its last line.
  const endsWithNewline = wanted.length > 1 && wanted.at(-1) === '';
  if (endsWithNewline) {
    wanted.pop();
    if (next.at(-1) === '') next.pop();
    else return undefined; // Would join two lines: only an exact match may do that.
  }
  if (wanted.every(isBlank)) return undefined;

  const key = (line: string): string => (ignoreIndent ? plain(line).trimStart() : plain(line));
  const target = wanted.map(key);
  const fileKeys = file.lines.map(key);

  const found: number[] = [];
  for (let i = 0; i + target.length <= fileKeys.length; i++) {
    if (target.every((line, j) => line === fileKeys[i + j])) found.push(i);
  }
  if (found.length === 0) return undefined;

  const at = found[0]!;
  const matched = file.lines.slice(at, at + target.length);
  const begin = file.starts[at]!;
  const last = at + target.length - 1;
  const needle = content.slice(begin, file.starts[last]! + file.lines[last]!.length);

  const map = ignoreIndent ? indentMap(wanted, matched) : undefined;
  if (ignoreIndent && map === undefined) return undefined;

  // Lines the model repeated unchanged keep the file's own text.
  const original = new Map<string, string>();
  wanted.forEach((line, i) => original.set(line, matched[i]!));

  const adapted: string[] = [];
  for (const line of next) {
    const kept = original.get(line);
    const moved = kept ?? (map ? reindent(line, map) : line);
    if (moved === undefined) return undefined;
    adapted.push(moved);
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  // Deleting whole lines must not leave an empty one behind.
  if (endsWithNewline && adapted.length === 0) {
    const end = begin + needle.length;
    const rest = content.startsWith('\r\n', end) ? '\r\n' : content[end] === '\n' ? '\n' : '';
    return { needle: needle + rest, replacement: '', hits: found.map((i) => file.starts[i]!) };
  }
  return { needle, replacement: adapted.join(eol), hits: found.map((i) => file.starts[i]!) };
}

/** The number `read` ("12| ") and `closestText` ("12: ") put before a line. */
const LINE_NUMBER = /^\s*(\d+)[|:] ?/;

/**
 * `old` and `replacement` without copied line numbers. Every line after the first must carry
 * its number, one higher each time; the first may have been copied from after its number.
 */
function withoutLineNumbers(old: string, replacement: string): { old: string; replacement: string; first: number } | undefined {
  const numbers = linesOf(old).lines.map((line) => LINE_NUMBER.exec(line)?.[1]);
  while (numbers.length > 1 && numbers.at(-1) === undefined && old.endsWith('\n')) numbers.pop();
  const known = numbers.findIndex((n) => n !== undefined);
  if (known < 0 || known > 1) return undefined;
  const first = Number(numbers[known]) - known;
  if (numbers.some((n, i) => i >= known && Number(n) !== first + i)) return undefined;
  const strip = (text: string): string => text.split('\n').map((line) => line.replace(LINE_NUMBER, '')).join('\n');
  return { old: strip(old), replacement: strip(replacement), first };
}

/**
 * Locate `old` in `content`. With several tolerant matches the `hits` list them all,
 * though only the first is guaranteed to equal `needle`.
 */
export function locate(content: string, old: string, replacement: string): Located | undefined {
  const exact = occurrences(content, old);
  if (exact.length > 0) return { needle: old, replacement, hits: exact };

  const fileCrlf = content.includes('\r\n');
  const oldCrlf = old.includes('\r\n');
  if (fileCrlf !== oldCrlf) {
    const adapt = (s: string): string => (fileCrlf ? s.replace(/\r?\n/g, '\r\n') : s.replace(/\r\n/g, '\n'));
    const needle = adapt(old);
    const hits = needle === old ? [] : occurrences(content, needle);
    if (hits.length > 0) return { needle, replacement: adapt(replacement), hits };
  }

  const found = matchLines(content, old, replacement, false) ?? matchLines(content, old, replacement, true);
  if (found !== undefined) return found;

  const bare = withoutLineNumbers(old, replacement);
  if (bare === undefined) return undefined;
  const same = matchLines(content, bare.old, bare.replacement, false) ?? matchLines(content, bare.old, bare.replacement, true);
  // The numbers must be those of the lines found: then they are not part of the text.
  const at = linesOf(content).starts[bare.first - 1];
  return same !== undefined && same.hits.includes(at ?? -1) ? same : undefined;
}

const MAX_HINT_LINES = 25;

/** The part of the file that looks most like `old`, numbered, or '' when nothing is close. */
export function closestText(content: string, old: string): string {
  const { lines } = linesOf(content);
  const wanted = linesOf(old).lines;
  while (wanted.length > 1 && isBlank(wanted.at(-1)!)) wanted.pop();
  const words = (line: string): Set<string> => new Set(plain(line).match(/[\p{L}\p{N}_$]+/gu) ?? []);
  const wantedWords = wanted.map(words);
  const total = wantedWords.reduce((sum, w) => sum + w.size, 0);
  // Quadratic in the snippet size: skip it for inputs where it would be slow.
  if (total === 0 || lines.length * wanted.length > 2_000_000) return '';
  const fileWords = lines.map(words);

  let best = 0;
  let bestAt = -1;
  for (let i = 0; i < lines.length; i++) {
    let shared = 0;
    for (let j = 0; j < wanted.length && i + j < lines.length; j++) {
      for (const word of wantedWords[j]!) if (fileWords[i + j]!.has(word)) shared += 1;
    }
    if (shared > best) {
      best = shared;
      bestAt = i;
    }
  }
  if (bestAt < 0 || best / total < 0.5) return '';
  const end = Math.min(lines.length, bestAt + Math.min(wanted.length, MAX_HINT_LINES));
  return lines
    .slice(bestAt, end)
    .map((line, i) => `${bestAt + i + 1}: ${line}`)
    .join('\n');
}

/** Error detail for a snippet that was not found. */
export function notFoundHint(content: string, old: string): string {
  const closest = closestText(content, old);
  return closest === ''
    ? 'Read the file again and copy the text from it.'
    : `The closest text in the file is:\n${closest}`;
}
