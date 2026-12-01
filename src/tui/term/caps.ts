// term-caps: detect terminal capabilities from environment.
// Pure function of (env, term) — no I/O, fully deterministic and table-testable.

export interface TermCaps {
  trueColor: boolean;
  color256: boolean;
  images: 'kitty' | 'iterm' | 'sixel' | 'none';
  osc8: boolean;
  mouse: boolean;
  screenReader: boolean;
}

function has(env: NodeJS.ProcessEnv | undefined, key: string): boolean {
  const v = env?.[key];
  return v !== undefined && v !== '' && v !== '0';
}

function num(env: NodeJS.ProcessEnv | undefined, key: string): number {
  const v = env?.[key];
  if (v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function detectTrueColor(env: NodeJS.ProcessEnv | undefined, term: string): boolean {
  if (has(env, 'COLORTERM')) {
    const v = (env!.COLORTERM as string).toLowerCase();
    if (v.includes('truecolor') || v.includes('24bit')) return true;
  }
  if (has(env, 'FORCE_COLOR')) {
    const n = num(env, 'FORCE_COLOR');
    if (n >= 3) return true;
  }
  // Well-known truecolor terminals
  const termProgram = (env?.TERM_PROGRAM ?? '').toLowerCase();
  if (termProgram === 'iterm.app' || termProgram === 'wezterm' || termProgram === 'vscode' ||
      termProgram === 'ghostty' || termProgram === 'hyper' || termProgram === 'warpterminal') return true;
  if (has(env, 'KITTY_WINDOW_ID') || has(env, 'WEZTERM_EXECUTABLE')) return true;
  if (term.includes('truecolor') || term.includes('direct')) return true;
  if (term === 'alacritty' || term === 'kitty' || term === 'xterm-ghostty') return true;
  if (term.includes('kitty') || term.includes('ghostty')) return true;
  // Windows Terminal
  if (has(env, 'WT_SESSION')) return true;
  return false;
}

function detect256(env: NodeJS.ProcessEnv | undefined, term: string): boolean {
  if (has(env, 'FORCE_COLOR')) {
    const n = num(env, 'FORCE_COLOR');
    if (n >= 2) return true;
    if (n === 1) return false;
  }
  return term.includes('256color') || term === 'xterm' || term.startsWith('screen') ||
         term.startsWith('tmux') || term.startsWith('vt100');
}

function detectImages(env: NodeJS.ProcessEnv | undefined, term: string): TermCaps['images'] {
  if (has(env, 'KITTY_WINDOW_ID') || term === 'xterm-kitty' || term.includes('kitty')) return 'kitty';
  const termProgram = (env?.TERM_PROGRAM ?? '').toLowerCase();
  if (termProgram === 'iterm.app' || termProgram === 'wezterm' || termProgram === 'vscode' ||
      termProgram === 'ghostty' || termProgram === 'mintty') return 'iterm';
  if (term.includes('sixel') || term === 'mlterm' || term === 'foot') return 'sixel';
  return 'none';
}

function detectOsc8(env: NodeJS.ProcessEnv | undefined, term: string): boolean {
  // Most modern terminals support OSC 8 hyperlinks; conservative allowlist.
  const termProgram = (env?.TERM_PROGRAM ?? '').toLowerCase();
  if (['iterm.app', 'wezterm', 'vscode', 'ghostty', 'kitty', 'alacritty', 'warpterminal'].includes(termProgram)) return true;
  if (has(env, 'KITTY_WINDOW_ID') || has(env, 'WEZTERM_EXECUTABLE') || has(env, 'WT_SESSION')) return true;
  if (term.includes('kitty') || term.includes('wezterm') || term.includes('ghostty')) return true;
  if (term.startsWith('vte') || term.includes('gnome')) return true;
  if (termProgram.includes('gnome') || termProgram.includes('konsole') || termProgram.includes('xfce')) return true;
  return false;
}

function detectMouse(env: NodeJS.ProcessEnv | undefined, term: string): boolean {
  if (has(env, 'ARGONAUT_NO_MOUSE')) return false;
  // Mouse reporting is enabled by the app; capability = terminal is interactive
  // and not a dumb/detached device.
  if (term === 'dumb' || term === '' || term === 'unknown') return false;
  if (has(env, 'SSH_TTY') && term === 'vt100') return false;
  return true;
}

function detectScreenReader(env: NodeJS.ProcessEnv | undefined): boolean {
  if (has(env, 'ARGONAUT_SCREEN_READER')) return true;
  // Common a11y env signals (Windows NVDA/JAWS set these; ORCA on Linux)
  if (has(env, 'NVDA_SCREEN_READER') || has(env, 'JAWS_SCREEN_READER')) return true;
  if (has(env, 'ACCESSIBILITY_ENABLED') || has(env, 'ORCA_ENABLED')) return true;
  // TERM_PROGRAM screen-reader flag used by some terminals
  if ((env?.TERM_PROGRAM ?? '') === 'screen_reader') return true;
  return false;
}

export function detectCaps(env?: NodeJS.ProcessEnv, term?: string): TermCaps {
  const t = term ?? env?.TERM ?? '';
  const trueColor = detectTrueColor(env, t);
  const color256 = trueColor ? true : detect256(env, t);
  return {
    trueColor,
    color256,
    images: detectImages(env, t),
    osc8: detectOsc8(env, t),
    mouse: detectMouse(env, t),
    screenReader: detectScreenReader(env),
  };
}
