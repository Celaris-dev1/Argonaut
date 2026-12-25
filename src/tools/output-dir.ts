/**
 * output-dir — where tool output that is too long for the model is kept in full.
 *
 * It lives in the data directory, not the project, so it never shows up in the
 * user's repository. Files are deleted after a week.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolvePaths } from '../lib/paths.ts';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const swept = new Set<string>();

export function toolOutputDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaths(env).data, 'tool-output');
}

/** Create the directory if needed, and delete old files once per process. */
export function ensureOutputDir(dir: string = toolOutputDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!swept.has(dir)) {
    swept.add(dir);
    const cutoff = Date.now() - RETENTION_MS;
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // Another process got to it first.
      }
    }
  }
  return dir;
}

export function newOutputFile(prefix: string, dir?: string): string {
  return join(ensureOutputDir(dir), `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.log`);
}
