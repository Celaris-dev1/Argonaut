/**
 * editor-chips — ChipTray: image paste → [Image #N] chips, large-paste
 * collapse → [Pasted text #N +X lines], and chip→attachment resolution
 * on submit.
 *
 * Chips are inline markers embedded in the editor text. The tray keeps the
 * backing payloads; `resolve()` swaps markers for real ImageParts and
 * re-expands collapsed pastes before the text goes to the agent loop.
 */
import type { ImagePart } from '../../core/types';

/** A chip embedded in the editor buffer. */
export interface Chip {
  /** Marker text as it appears in the editor, e.g. `[Image #1]`. */
  marker: string;
  kind: 'image' | 'paste';
  /** Sequence number within its kind (1-based). */
  n: number;
  /** For image chips: the pasted image payload. */
  image?: ImagePart;
  /** For paste chips: the full pasted text. */
  text?: string;
  /** For paste chips: number of collapsed lines. */
  lines?: number;
}

export interface ChipTrayOptions {
  /** Pastes longer than this many lines collapse into a chip. Default 10. */
  collapseLines?: number;
}

const IMAGE_RE = /\[Image #(\d+)\]/g;
const PASTE_RE = /\[Pasted text #(\d+)(?: \+(\d+) lines)?\]/g;

export class ChipTray {
  private chips: Chip[] = [];
  private imageSeq = 0;
  private pasteSeq = 0;
  private collapseLines: number;

  constructor(opts: ChipTrayOptions = {}) {
    this.collapseLines = opts.collapseLines ?? 10;
  }

  /**
   * Register a pasted image. Returns the marker to insert into the editor,
   * e.g. `[Image #1]`.
   */
  addImage(img: ImagePart): string {
    this.imageSeq += 1;
    const n = this.imageSeq;
    const marker = `[Image #${n}]`;
    this.chips.push({ marker, kind: 'image', n, image: img });
    return marker;
  }

  /**
   * Insert pasted text. If it exceeds the collapse threshold it is stored
   * whole and a `[Pasted text #N +X lines]` marker is returned; otherwise
   * the text itself is returned unchanged (no chip).
   */
  addPaste(text: string): string {
    const lines = countLines(text);
    if (lines <= this.collapseLines) return text;
    this.pasteSeq += 1;
    const n = this.pasteSeq;
    const marker = `[Pasted text #${n} +${lines} lines]`;
    this.chips.push({ marker, kind: 'paste', n, text, lines });
    return marker;
  }

  /** All registered chips (images and collapsed pastes). */
  list(): readonly Chip[] {
    return this.chips;
  }

  /** Look up a chip by its marker text. */
  get(marker: string): Chip | undefined {
    return this.chips.find((c) => c.marker === marker);
  }

  /**
   * Resolve a submitted editor value:
   * - `[Image #N]` markers are removed from the text and returned as
   *   ImageParts (in order of appearance).
   * - `[Pasted text #N ...]` markers are expanded back to the full text.
   * Unknown/stray markers are left as literal text.
   */
  resolve(value: string): { text: string; images: ImagePart[] } {
    const images: ImagePart[] = [];

    // Expand paste chips first (they must not be dropped).
    let text = value.replace(PASTE_RE, (m, nStr: string) => {
      const chip = this.chips.find(
        (c) => c.kind === 'paste' && c.n === Number(nStr),
      );
      return chip && chip.text !== undefined ? chip.text : m;
    });

    // Strip image chips, collecting their payloads in order.
    text = text.replace(IMAGE_RE, (m, nStr: string) => {
      const chip = this.chips.find(
        (c) => c.kind === 'image' && c.n === Number(nStr),
      );
      if (chip?.image) {
        images.push(chip.image);
        return '';
      }
      return m; // unknown marker stays literal
    });

    // Collapse runs of whitespace left behind by removed image chips, but
    // never touch newlines the user typed deliberately.
    text = text.replace(/[ \t]{2,}/g, ' ').trim();

    return { text, images };
  }

  /** Clear all chips (e.g. after a successful submit). */
  reset(): void {
    this.chips = [];
    this.imageSeq = 0;
    this.pasteSeq = 0;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lines++;
  }
  // A trailing newline does not start a new line.
  if (text.endsWith('\n')) lines--;
  return Math.max(lines, 1);
}
