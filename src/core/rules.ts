// Argonaut — scoped rules loader (§9).
// Loads `.argonaut/rules/*.md` files with `paths:` frontmatter and matches
// them against relative file paths via glob patterns.

import { join, relative, sep } from "node:path";
import { readdir, readFile } from "node:fs/promises";

export interface ScopedRule {
  /** Glob patterns (relative to the rules root / project root) this rule applies to. */
  paths: string[];
  /** Rule body (markdown, frontmatter stripped). */
  body: string;
  /** Source file the rule came from. */
  file: string;
}

/** Parse a minimal YAML-ish frontmatter block: `---\nkey: value\n---`. */
export function parseFrontmatter(text: string): {
  attrs: Record<string, string | string[]>;
  body: string;
} {
  const attrs: Record<string, string | string[]> = {};
  let body = text;
  if (text.startsWith("---")) {
    const end = text.indexOf("\n---", 3);
    if (end !== -1) {
      const block = text.slice(3, end).replace(/^\r?\n/, "");
      body = text.slice(end + 4).replace(/^(?:\r?\n)+/, "").replace(/\s+$/, "");
      for (const line of block.split(/\r?\n/)) {
        const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1] ?? '';
        let value = (m[2] ?? '').trim();
        if (value.startsWith("[") && value.endsWith("]")) {
          const inner = value.slice(1, -1).trim();
          attrs[key] = inner
            ? inner.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
            : [];
        } else {
          attrs[key] = value.replace(/^['"]|['"]$/g, "");
        }
      }
    }
  }
  return { attrs, body };
}

/** Convert a glob pattern to a RegExp. Supports `**`, `*`, `?`, and `{a,b}`. */
export function globToRegExp(pattern: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern.charAt(i);
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches zero or more path segments; bare `**` matches anything.
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    if (c === "{") {
      const close = pattern.indexOf("}", i);
      if (close !== -1) {
        const alts = pattern
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += "(?:" + alts.join("|") + ")";
        i = close + 1;
        continue;
      }
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  return new RegExp("^" + re + "$");
}

/** True when `relPath` (posix-style, relative) matches the glob pattern. */
export function globMatch(pattern: string, relPath: string): boolean {
  const p = relPath.split(sep).join("/");
  const pat = pattern.split(sep).join("/");
  if (globToRegExp(pat).test(p)) return true;
  // A pattern without a slash matches the basename in any directory (gitignore-ish).
  if (!pat.includes("/")) {
    const base = p.slice(p.lastIndexOf("/") + 1);
    if (globToRegExp(pat).test(base)) return true;
  }
  return false;
}

function parsePaths(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parse a single rules markdown file into zero or more scoped rules. */
export function parseRuleFile(text: string, file: string): ScopedRule[] {
  const { attrs, body } = parseFrontmatter(text);
  const paths = parsePaths(attrs["paths"]);
  const trimmed = body.trim();
  if (!trimmed) return [];
  return [{ paths, body: trimmed, file }];
}

/**
 * Load all scoped rules from `<cwd>/.argonaut/rules/*.md`.
 * Missing directory yields an empty list; unreadable files are skipped.
 */
export async function loadRules(cwd: string): Promise<ScopedRule[]> {
  const dir = join(cwd, ".argonaut", "rules");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const rules: ScopedRule[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".md")) continue;
    try {
      const text = await readFile(join(dir, name), "utf8");
      rules.push(...parseRuleFile(text, join(".argonaut", "rules", name)));
    } catch {
      // skip unreadable rule files
    }
  }
  return rules;
}

/**
 * Return the bodies of rules whose `paths` match the given relative path.
 * Rules with no `paths` apply everywhere. Results are de-duplicated by file.
 */
export function rulesForPath(rules: ScopedRule[], relPath: string): string[] {
  const p = relPath.split(sep).join("/");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (rule.paths.length === 0 || rule.paths.some((pat) => globMatch(pat, p))) {
      if (!seen.has(rule.file)) {
        seen.add(rule.file);
        out.push(rule.body);
      }
    }
  }
  return out;
}

/** Convenience: load rules and select those applying to a file under `cwd`. */
export async function rulesForFile(cwd: string, absOrRelPath: string): Promise<string[]> {
  const rules = await loadRules(cwd);
  let rel = absOrRelPath;
  try {
    const r = relative(cwd, absOrRelPath);
    if (r && !r.startsWith("..")) rel = r;
  } catch {
    // keep as-is
  }
  return rulesForPath(rules, rel.split(sep).join("/"));
}
