/**
 * format — run the project's formatter on files the agent changed, when `format` is on.
 *
 * Built-in formatters apply only where the project already uses them, so turning this
 * on never restyles code the project does not format itself.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { FileCommand, FileCommands } from '../config/extensions.ts';
import { resolveFileCommands } from '../config/extensions.ts';
import { runProcess } from '../lib/process.ts';

const TIMEOUT_MS = 30_000;

const WEB = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.json', '.jsonc', '.css', '.html'];

const BUILTINS: Record<string, FileCommand> = {
  biome: { command: ['biome', 'format', '--write', '$FILE'], extensions: WEB },
  prettier: { command: ['prettier', '--write', '$FILE'], extensions: [...WEB, '.scss', '.vue', '.svelte', '.md', '.yaml', '.yml'] },
  gofmt: { command: ['gofmt', '-w', '$FILE'], extensions: ['.go'] },
  rustfmt: { command: ['rustfmt', '$FILE'], extensions: ['.rs'] },
  ruff: { command: ['ruff', 'format', '$FILE'], extensions: ['.py', '.pyi'] },
};

/** Files that show a project uses a built-in formatter. Go and Rust need none. */
const MARKERS: Record<string, string[]> = {
  biome: ['biome.json', 'biome.jsonc'],
  prettier: [
    '.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml', '.prettierrc.js', '.prettierrc.cjs',
    '.prettierrc.mjs', '.prettierrc.toml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs', 'prettier.config.ts',
  ],
  ruff: ['ruff.toml', '.ruff.toml'],
};

/** Mentions in a manifest that count as a marker. */
const MANIFESTS: Record<string, [file: string, text: string]> = {
  prettier: ['package.json', '"prettier"'],
  ruff: ['pyproject.toml', '[tool.ruff'],
};

function* upward(dir: string): Iterable<string> {
  for (;;) {
    yield dir;
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

function isUsedBy(name: string, file: string): boolean {
  const markers = MARKERS[name];
  if (markers === undefined) return true;
  for (const dir of upward(dirname(file))) {
    if (markers.some((m) => existsSync(join(dir, m)))) return true;
    const manifest = MANIFESTS[name];
    if (manifest) {
      try {
        if (readFileSync(join(dir, manifest[0]), 'utf8').includes(manifest[1])) return true;
      } catch {
        // No manifest here.
      }
    }
    if (existsSync(join(dir, '.git'))) return false;
  }
  return false;
}

/** A program from the project's `node_modules/.bin`, else from PATH. */
export function findProgram(name: string, from: string): string | undefined {
  if (name.includes('/')) return name;
  for (const dir of upward(from)) {
    const local = join(dir, 'node_modules', '.bin', name);
    if (existsSync(local)) return local;
  }
  return Bun.which(name) ?? undefined;
}

/** Format one file. Returns the formatter's name when it ran, or a problem to report. */
export async function formatFile(
  file: string,
  cfg: FileCommands | undefined,
  signal?: AbortSignal,
): Promise<{ by?: string; problem?: string }> {
  for (const [name, entry] of Object.entries(resolveFileCommands(cfg, BUILTINS))) {
    if (!entry.extensions.includes(extname(file))) continue;
    if (entry === BUILTINS[name] && !isUsedBy(name, file)) continue;
    const program = findProgram(entry.command[0]!, dirname(file));
    if (program === undefined) continue;
    try {
      const run = await runProcess({
        file: program,
        args: entry.command.slice(1).map((a) => a.replaceAll('$FILE', file)),
        cwd: dirname(file),
        env: { ...process.env, ...entry.env },
        signal,
        timeoutMs: TIMEOUT_MS,
        maxBytes: 8 * 1024,
      });
      if (run.exitCode === 0) return { by: name };
      return { problem: `${name} could not format ${file}: ${(run.stderr || run.stdout).trim().slice(0, 500)}` };
    } catch (err) {
      return { problem: `${name} could not run: ${(err as Error).message}` };
    }
  }
  return {};
}
