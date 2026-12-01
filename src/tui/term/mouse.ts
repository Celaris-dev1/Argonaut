// term-mouse: SGR mouse sequence parser with legacy X10 fallback ignored.

export interface MouseEvent {
  kind: 'down' | 'up' | 'scroll-up' | 'scroll-down' | 'drag';
  x: number; // 0-based column
  y: number; // 0-based row
  button: number; // 0=left, 1=middle, 2=right, 3=none (release/motion)
}

/**
 * Parse a single SGR mouse sequence of the form:
 *   ESC [ < Cb ; Cx ; Cy (M|m)
 * Returns null for anything else (including legacy X10 sequences like
 * `ESC [ M <byte><byte><byte>`), malformed numbers, or out-of-range coords.
 */
export function parseMouse(seq: string): MouseEvent | null {
  if (!seq.startsWith('\x1b[')) return null;
  const body = seq.slice(2);
  if (!body.startsWith('<')) return null; // legacy X10 / other CSI — ignored
  const m = /^<(\d+);(\d+);(\d+)([Mm])$/.exec(body);
  if (!m) return null;
  const cb = Number(m[1]);
  const cx = Number(m[2]);
  const cy = Number(m[3]);
  const press = m[4] === 'M';
  // Coordinates are 1-based in the sequence; convert to 0-based.
  const x = cx - 1;
  const y = cy - 1;
  if (x < 0 || y < 0) return null;

  const wheel = cb & 0x40;
  const motion = cb & 0x20;
  const buttonBits = cb & 0x03;

  if (wheel) {
    // 64 = scroll up, 65 = scroll down
    const kind = buttonBits === 0 ? 'scroll-up' : buttonBits === 1 ? 'scroll-down' : null;
    if (!kind) return null;
    return { kind, x, y, button: buttonBits };
  }

  if (motion) {
    // Motion events: drag (button held, bits 0-2) or plain move (bits 3)
    if (buttonBits === 3) return null; // hover motion — not part of our event set
    return { kind: 'drag', x, y, button: buttonBits };
  }

  if (press) {
    return { kind: 'down', x, y, button: buttonBits };
  }
  // Release: SGR keeps the original button bits, terminator 'm' marks release
  return { kind: 'up', x, y, button: buttonBits };
}
