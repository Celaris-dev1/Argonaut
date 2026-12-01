# Fixtures

Static, offline test fixtures used by the Argonaut test suite.

## Layout

- `fixtures/<name>/` — one directory per fixture repo. Each is a self-contained
  tree that `makeFixtureRepo()` (see `src/testkit/fixture.ts`) can copy into a
  temporary directory for a test.
- Fixtures must be **deterministic**: no timestamps, no absolute paths, no
  network access, no generated artifacts checked in.
- Keep fixtures small. Prefer a handful of files that exercise a specific
  behaviour over large realistic projects.

## Conventions

- Every fixture repo should be runnable with `bun test` from its root when the
  test needs to execute the project's own test suite.
- Do not commit `node_modules/`, build output, or lockfiles unless a test
  specifically depends on them.
- Binary fixtures (images, PDFs) live next to the fixture that uses them and
  should stay under 20 MiB (the media cap).

## Usage

```ts
import { makeFixtureRepo } from '../src/testkit/fixture.ts';

const repo = await makeFixtureRepo('math-bug', {
  'src/math.ts': 'export const add = (a: number, b: number) => a * b;\n',
  'test/math.test.ts': '...',
});
// ... run the agent against repo.dir ...
await repo.cleanup();
```

## Wave-2 fixtures

Wave-2 TUI tests need a small repo fixture that exercises the full agent loop
offline (fake provider + real tools). Two are provided:

- `fixtures/wave2/math-bug/` — a tiny TypeScript project whose `add()` is
  deliberately wrong (`a * b` instead of `a + b`). The wave-1 exit test
  (`argonaut run` fixes a bug in the fixture repo) and the wave-2 TUI exit test
  (submitting a prompt streams a reply, then a scripted `edit` tool call goes
  through the PermissionDialog) both target this fixture. The bug is
  deterministic and the fix is a one-character change, so the fake provider's
  scripted `edit` tool call is stable across runs.
- `fixtures/wave2/notes/` — a plain directory with a few text files and a
  `.gitignore`. Used by grep/glob/walk tests that need to verify `.gitignore`
  handling and file-only grep output without any git history.

Both fixtures are plain static trees: tests copy them with
`cp -R` / `fs.cp` into a temp dir, mutate the copy, and never touch the
original. Keep them that way.
