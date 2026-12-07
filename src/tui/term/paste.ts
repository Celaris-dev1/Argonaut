// term-paste: bracketed-paste parser producing PasteEvent; image-paste hook surface (Ctrl+V) caps-gated.

export interface PasteEvent {
  text?: string;
  image?: { mime: string; data: Uint8Array };
}

const START = '\x1b[200~';
const END = '\x1b[201~';

function decoder(): { push(d: Uint8Array): string; end(): string } {
  let pending = '';
  return {
    push(d: Uint8Array): string {
      pending += new TextDecoder().decode(d, { stream: true });
      const out = pending;
      pending = '';
      return out;
    },
    end(): string {
      const out = pending;
      pending = '';
      return out;
    },
  };
}

/**
 * Incremental bracketed-paste parser.
 * Feed raw terminal bytes; emits PasteEvent objects when a complete
 * bracketed-paste sequence arrives. Bytes outside a paste marker are
 * buffered until they either form a marker or are flushed as plain text
 * via flush().
 */
export class PasteParser {
  private buf = '';
  private inPaste = false;
  private dec = decoder();

  push(d: Uint8Array): PasteEvent[] {
    this.buf += this.dec.push(d);
    return this.parse(false);
  }

  /** Call when input goes idle (e.g. Esc-flush timer) to emit trailing bytes. */
  flush(): PasteEvent[] {
    this.buf += this.dec.end();
    return this.parse(true);
  }

  private parse(final: boolean): PasteEvent[] {
    const events: PasteEvent[] = [];
    for (;;) {
      if (!this.inPaste) {
        const idx = this.buf.indexOf(START);
        if (idx === -1) {
          if (!final) break;
          // Keep a possible partial marker tail buffered.
          const keep = partialMarkerLen(this.buf);
          const text = keep > 0 ? this.buf.slice(0, this.buf.length - keep) : this.buf;
          this.buf = keep > 0 ? this.buf.slice(this.buf.length - keep) : '';
          if (text) events.push({ text });
          break;
        }
        if (idx > 0) events.push({ text: this.buf.slice(0, idx) });
        this.buf = this.buf.slice(idx + START.length);
        this.inPaste = true;
      } else {
        const idx = this.buf.indexOf(END);
        if (idx === -1) {
          if (!final) break;
          // Unterminated paste at flush: emit what we have as text.
          if (this.buf) events.push({ text: this.buf });
          this.buf = '';
          this.inPaste = false;
          break;
        }
        const text = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + END.length);
        this.inPaste = false;
        if (text) events.push({ text: unescapePaste(text) });
      }
    }
    return events;
  }
}

/** Length of a suffix of `s` that could be the start of a paste marker. */
function partialMarkerLen(s: string): number {
  for (let k = Math.min(s.length, START.length - 1); k > 0; k--) {
    if (START.startsWith(s.slice(s.length - k))) return k;
  }
  return 0;
}

/** Bracketed paste escapes C0 control chars as ESC-prefixed pairs. */
function unescapePaste(text: string): string {
  return text.replace(/\x1b([\x20-\x7e])/g, (_m, c: string) => {
    const code = c.charCodeAt(0) - 0x40;
    return code >= 0 && code < 32 ? String.fromCharCode(code) : c;
  });
}

/**
 * Image-paste hook surface (Ctrl+V). Whether an image paste is possible
 * depends on terminal capabilities; this is the caps gate used by the
 * input layer before attempting an OSC52/clipboard image read.
 */
export interface PasteCaps {
  images: 'kitty' | 'iterm' | 'sixel' | 'none';
  osc52: boolean;
}

export function imagePasteSupported(caps: PasteCaps): boolean {
  return caps.images !== 'none' && caps.osc52;
}

/** Build an image PasteEvent (used by the Ctrl+V hook once data is read). */
export function imagePasteEvent(mime: string, data: Uint8Array): PasteEvent {
  return { image: { mime, data } };
}

/** Sniff a pasted payload for a base64 data-URL image (some terminals inline it). */
export function parseImageDataUrl(text: string): PasteEvent | null {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(text.trim());
  if (!m) return null;
  const b64 = (m[2] ?? '').replace(/\s+/g, '');
  const bin = atob(b64);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  return { image: { mime: m[1] ?? '', data } };
}
