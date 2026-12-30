/** What a file made with this mode reports. Windows knows only "read-only" and "not read-only". */
export const fileMode = (mode: number): number => (process.platform === 'win32' ? 0o666 : mode);
