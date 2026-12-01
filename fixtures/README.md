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
