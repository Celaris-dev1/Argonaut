// term-title: OSC window title, terminal bell, and OS notifications.
//
// All output goes through a pluggable writer so tests can capture the
// escape sequences without a real tty. By default we write to stdout.

type Writer = (s: string) => void;

let writer: Writer = (s: string) => {
  // Lazy import avoidance: use Bun/Node global process.stdout.
  process.stdout.write(s);
};

/** Replace the output sink (used by tests and by the TUI renderer). */
export function setTitleWriter(w: Writer | null): void {
  writer = w ?? ((s: string) => process.stdout.write(s));
}

function emit(s: string): void {
  try {
    writer(s);
  } catch {
    // Never let title/notification failures break the TUI.
  }
}

/** Sanitize user text for embedding in an OSC payload: strip BEL/ESC/ST. */
function sanitize(s: string): string {
  return s.replace(/[\u0007\u001b]/g, '').replace(/\u009c/g, '');
}

/** Set the terminal window title (OSC 0) and tab title (OSC 2). */
export function setTitle(t: string): void {
  const clean = sanitize(t);
  emit(`\u001b]0;${clean}\u0007`);
}

/** Ring the terminal bell (BEL). */
export function bell(): void {
  emit('\u0007');
}

/**
 * Send a desktop notification.
 *
 * Uses OSC 777 (rxvt-unicode style, also supported by several terminals)
 * and OSC 9 (iTerm2 style) so a wide range of terminals pick it up.
 * Terminals that support neither simply ignore the sequence; there is no
 * reliable offline capability probe, so we always emit both and the
 * caller may pass `fallbackBell` to also ring the bell.
 */
export async function notify(
  title: string,
  body: string,
  opts?: { fallbackBell?: boolean },
): Promise<void> {
  const t = sanitize(title);
  const b = sanitize(body);
  // OSC 777 ; notify ; title ST  (urxvt / kitty-style extension)
  emit(`\u001b]777;notify;${t};${b}\u001b\\`);
  // OSC 9 ; body ST  (iTerm2; title is conveyed via the window title)
  emit(`\u001b]9;${t}: ${b}\u001b\\`);
  if (opts?.fallbackBell) bell();
  // Yield so callers can `await` deterministically even though emission is sync.
  await Promise.resolve();
}
