import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadRules,
  rulesForPath,
  parseRuleFile,
  parseFrontmatter,
  globMatch,
  globToRegExp,
} from "../src/core/rules";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "argonaut-rules-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeRule(name: string, content: string) {
  mkdirSync(join(dir, ".argonaut", "rules"), { recursive: true });
  writeFileSync(join(dir, ".argonaut", "rules", name), content);
}

describe("parseFrontmatter", () => {
  test("parses paths list and string", () => {
    const { attrs, body } = parseFrontmatter(
      '---\npaths: ["src/**/*.ts", "docs"]\ndescription: ts rules\n---\n\nUse strict types.\n'
    );
    expect(attrs["paths"]).toEqual(["src/**/*.ts", "docs"]);
    expect(attrs["description"]).toBe("ts rules");
    expect(body).toBe("Use strict types.");
  });

  test("no frontmatter returns whole body", () => {
    const { attrs, body } = parseFrontmatter("Just a rule.");
    expect(attrs).toEqual({});
    expect(body).toBe("Just a rule.");
  });
});

describe("glob matching", () => {
  test("star and doublestar", () => {
    expect(globMatch("src/**/*.ts", "src/a/b/c.ts")).toBe(true);
    expect(globMatch("src/**/*.ts", "src/main.ts")).toBe(true);
    expect(globMatch("src/**/*.ts", "lib/main.ts")).toBe(false);
    expect(globMatch("*.test.ts", "src/core/foo.test.ts")).toBe(true); // basename match
    expect(globMatch("*.md", "README.md")).toBe(true);
    expect(globMatch("docs/*.md", "docs/guide.md")).toBe(true);
    expect(globMatch("docs/*.md", "docs/sub/guide.md")).toBe(false);
  });

  test("brace expansion and question mark", () => {
    expect(globMatch("*.{ts,tsx}", "app/index.tsx")).toBe(true);
    expect(globMatch("*.{ts,tsx}", "app/index.js")).toBe(false);
    expect(globMatch("file?.ts", "file1.ts")).toBe(true);
    expect(globMatch("file?.ts", "file12.ts")).toBe(false);
  });

  test("globToRegExp escapes regex chars", () => {
    expect(globToRegExp("a+b.ts").test("a+b.ts")).toBe(true);
    expect(globToRegExp("a+b.ts").test("aabts")).toBe(false);
  });
});

describe("parseRuleFile", () => {
  test("extracts scoped rule", () => {
    const rules = parseRuleFile(
      '---\npaths: ["src/**"]\n---\nAlways use bun:test.',
      ".argonaut/rules/ts.md"
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]!.paths).toEqual(["src/**"]);
    expect(rules[0]!.body).toBe("Always use bun:test.");
    expect(rules[0]!.file).toBe(".argonaut/rules/ts.md");
  });

  test("empty body yields no rules", () => {
    expect(parseRuleFile("---\npaths: ['x']\n---\n\n", "f.md")).toEqual([]);
  });
});

describe("loadRules", () => {
  test("loads all md rule files sorted", () => {
    writeRule("b.md", "---\npaths: ['src/**']\n---\nRule B");
    writeRule("a.md", "Global rule A");
    writeRule("notes.txt", "ignored");
    return loadRules(dir).then((rules) => {
      expect(rules.map((r) => r.body)).toEqual(["Global rule A", "Rule B"]);
      expect(rules[0]!.paths).toEqual([]);
      expect(rules[1]!.paths).toEqual(["src/**"]);
    });
  });

  test("missing directory returns empty", () => {
    return loadRules(join(dir, "nope")).then((rules) => {
      expect(rules).toEqual([]);
    });
  });
});

describe("rulesForPath", () => {
  const rules = [
    { paths: [], body: "GLOBAL", file: "g.md" },
    { paths: ["src/**/*.ts"], body: "TS", file: "ts.md" },
    { paths: ["test/**"], body: "TEST", file: "t.md" },
  ];

  test("matches scoped and global rules", () => {
    expect(rulesForPath(rules, "src/core/rules.ts")).toEqual(["GLOBAL", "TS"]);
    expect(rulesForPath(rules, "test/rules.test.ts")).toEqual(["GLOBAL", "TEST"]);
    expect(rulesForPath(rules, "docs/readme.md")).toEqual(["GLOBAL"]);
  });

  test("de-duplicates by file", () => {
    const dup = [
      { paths: ["a/**"], body: "X", file: "x.md" },
      { paths: ["a/b.md"], body: "X", file: "x.md" },
    ];
    expect(rulesForPath(dup, "a/b.md")).toEqual(["X"]);
  });
});
