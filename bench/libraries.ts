/**
 * Tasks in real Python libraries: a realistic fault is put in, or a feature taken out, and the
 * library's own tests decide. Tests that would give the answer away are not in the agent's copy.
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, tail, type Context, type Task } from './task.ts';

/** Exact versions on PyPI, checked against these hashes. */
export const LIBRARIES: Record<string, string> = {
  'boltons-24.1.0': '4a49b7d57ee055b83a458c8682a2a6f199d263a8aa517098bda9bab813554b87',
  'cachetools-5.5.0': '2cc24fb4cbe39633fb7badd9db9ca6295d766d9c2995f245725a46715d050f2a',
  'humanize-4.11.0': 'e66f36020a2d5a974c504bd2555cf770621dbdbb6d82f94a6857c0b1ea2608be',
  'itsdangerous-2.2.0': 'e0050c0b7da1eea53ffaf149c0cfbb5c6e2e2b69c4bef22c81fa6eb73e5f6173',
  'markdown-3.7': '2ae2471477cfd02dbbf038d5d9bc226d40def84b4fe2986e49b59b6b472bbed2',
  'marshmallow-3.23.2': 'c448ac6455ca4d794773f00bae22c2f351d62d739929f761dce5eacb5c468d7f',
  'mistune-3.0.2': 'fc7f93ded930c92394ef2cb6f04a8aabab4117a91449e72dcc8dfa646a508be8',
  'networkx-3.4.2': '307c3669428c5362aab27c8a1260aa8f47c4e91d3891f48be0141738d8d053e1',
  'tabulate-0.9.0': '0095b12bf5966de529c0feb1fa08671671b3368eec77d7ef7ab114be2c068b3c',
  'werkzeug-3.1.3': '60723ce945c19328679790e3282cc758aa4a6040e4bb330f53d30fa546d44746',
};

/** Tests that start a real server never finish on machines whose requests go through a proxy. */
const LEFT_OUT: Record<string, string> = { 'werkzeug-3.1.3': 'dev_server' };

/** Replace a piece of a file, or cut from one marker up to another. */
type Edit = { file: string; find: string; put: string } | { file: string; from: string; to: string };

interface Fault {
  id: string;
  kind: Task['kind'];
  source: keyof typeof LIBRARIES & string;
  /** Where the package lives, for imports. */
  root?: string;
  edits: Edit[];
  /** Tests that decide, as pytest arguments. */
  tests: string[];
  /** Files the agent does not get, because they name the fault. */
  hide: string[];
  /** Further tests, where the library's own do not cover the fault well. */
  extra?: string;
  prompt: string;
}

const NOTE = 'Run the tests with `python -m pytest`. There is no internet access.';

async function edit(dir: string, change: Edit): Promise<void> {
  const file = join(dir, change.file);
  const text = await readFile(file, 'utf8');
  if ('find' in change) {
    if (text.split(change.find).length !== 2) throw new Error(`${change.file}: expected exactly one: ${change.find.slice(0, 60)}`);
    return writeFile(file, text.replace(change.find, () => change.put));
  }
  const start = text.indexOf(change.from);
  const end = text.indexOf(change.to, start + 1);
  if (start < 0 || end < 0) throw new Error(`${change.file}: markers not found: ${change.from}`);
  return writeFile(file, text.slice(0, start) + text.slice(end));
}

async function place(f: Fault, c: Context, into: string): Promise<void> {
  await cp(join(c.sources, f.source), into, { recursive: true });
  for (const extra of ['PKG-INFO', 'tox.ini', 'setup.cfg', 'tests/conftest.py.orig']) await rm(join(into, extra), { force: true });
  // One plain configuration instead of plugins and settings that need more packages.
  if (f.source.startsWith('boltons')) await rm(join(into, 'tests/conftest.py'), { force: true });
  await writeFile(join(into, 'pytest.ini'), `[pytest]\npythonpath = ${f.root ?? '.'}\naddopts = -q -p no:cacheprovider${LEFT_OUT[f.source] ? ` -m "not ${LEFT_OUT[f.source]}"` : ''}\nfilterwarnings =\n    ignore\n`);
}

function task(f: Fault): Task {
  return {
    id: f.id,
    kind: f.kind,
    source: f.source,
    prompt: `${f.prompt}\n\n${NOTE}`,
    async setup(c) {
      await place(f, c, c.dir);
      for (const change of f.edits) await edit(c.dir, change);
      for (const file of f.hide) await rm(join(c.dir, file));
    },
    async solve(c) {
      for (const file of new Set(f.edits.map((e) => e.file))) await cp(join(c.sources, f.source, file), join(c.dir, file));
    },
    async check(c) {
      // The agent's code with the library's own tests, in a fresh copy.
      const copy = join(c.scratch, 'judge');
      await mkdir(copy, { recursive: true });
      await place(f, c, copy);
      const code = f.root === 'src' ? 'src' : f.source.split('-')[0]!;
      await rm(join(copy, code), { recursive: true });
      await cp(join(c.dir, code), join(copy, code), { recursive: true });
      for (const path of f.tests.filter((t) => t.startsWith(`${code}/`))) {
        await cp(join(c.sources, f.source, path), join(copy, path), { recursive: true });
      }
      if (f.extra) await writeFile(join(copy, 'test_judge.py'), f.extra);
      const { code: exit, out } = await run(['python', '-m', 'pytest', ...f.tests, ...(f.extra ? ['test_judge.py'] : [])], { cwd: copy, env: c.env });
      return exit === 0 ? { pass: true } : { pass: false, note: tail(out) };
    },
  };
}

export const libraryTasks: Task[] = [
  {
    id: 'cache-expiry',
    kind: 'fix',
    source: 'cachetools-5.5.0',
    root: 'src',
    edits: [{
      file: 'src/cachetools/__init__.py',
      find: "        else:\n            link.unlink()\n        link.expires = time + self.__ttl\n        link.next = root = self.__root",
      put: "        else:\n            link.expires = time + self.__ttl\n            return\n        link.expires = time + self.__ttl\n        link.next = root = self.__root",
    }],
    tests: ['tests'],
    hide: [],
    extra: `
from cachetools import TTLCache

class Clock:
    now = 0
    def __call__(self):
        return self.now

def test_rewritten_key_does_not_hold_back_others():
    clock = Clock()
    cache = TTLCache(maxsize=10, ttl=10, timer=clock)
    cache["a"] = 1
    clock.now = 2
    cache["b"] = 2
    clock.now = 5
    cache["a"] = 3
    clock.now = 12
    assert cache.expire() == [("b", 2)]
    assert len(cache) == 1 and list(cache) == ["a"]
    clock.now = 14
    assert cache["a"] == 3
    clock.now = 15
    assert len(cache) == 0 and "a" not in cache

def test_order_after_rewrites():
    clock = Clock()
    cache = TTLCache(maxsize=3, ttl=10, timer=clock)
    for i, key in enumerate("abcab"):
        clock.now = i
        cache[key] = i
    clock.now = 12
    assert cache.expire() == [("c", 2)]
    assert cache.currsize == 2
`,
    prompt: 'We use `TTLCache` for sessions. When a key is written again and so gets a new expiry time, other keys that have already expired stay in the cache: `len(cache)` still counts them and `expire()` does not return them. Find the cause and fix it.',
  },
  {
    id: 'cache-custom-expiry',
    kind: 'build',
    source: 'cachetools-5.5.0',
    root: 'src',
    edits: [
      { file: 'src/cachetools/__init__.py', from: 'class TLRUCache(_TimedCache):', to: '_CacheInfo = collections.namedtuple(' },
      { file: 'src/cachetools/__init__.py', find: '    "TLRUCache",\n', put: '' },
    ],
    tests: ['tests'],
    hide: ['tests/test_tlru.py'],
    prompt: 'The documentation in `docs/index.rst` describes a `TLRUCache` class, but the package does not have it. Add it so that it does what the documentation says and behaves like the other caches in everything else, including `expire()`, `popitem()`, iteration, `getsizeof` and nested timers.',
  },
  {
    id: 'schema-field-name',
    kind: 'fix',
    source: 'marshmallow-3.23.2',
    root: 'src',
    edits: [{ file: 'src/marshmallow/schema.py', find: 'key = field_obj.attribute or attr_name\n                    set_value', put: 'key = field_obj.attribute or field_name\n                    set_value' }],
    tests: ['tests', '--ignore=tests/mypy_test_cases', '--deselect=tests/test_version_attributes.py'],
    hide: [],
    prompt: 'Loading data through a schema whose field has a `data_key` gives a result under the wrong name. With `user_name = fields.Str(data_key="userName")`, `load({"userName": "a"})` returns `{"userName": "a"}`, but it has to be `{"user_name": "a"}`. Dumping is right. Fix it.',
  },
  {
    id: 'schema-nested-exclude',
    kind: 'fix',
    source: 'marshmallow-3.23.2',
    root: 'src',
    edits: [{ file: 'src/marshmallow/fields.py', find: '                    original = self._schema.exclude\n                    self._schema.exclude = set_class(self.exclude) | set_class(original)', put: '                    self._schema.exclude = set_class(self.exclude)' }],
    tests: ['tests', '--ignore=tests/mypy_test_cases', '--deselect=tests/test_version_attributes.py'],
    hide: [],
    prompt: 'A field leaks. Our `UserSchema(exclude=("password",))` hides the password, but as soon as another schema nests it and hides something else as well, with `fields.Nested(UserSchema(exclude=("password",)), exclude=("email",))`, the password is in the output again. Fix it.',
  },
  {
    id: 'schema-pluck',
    kind: 'build',
    source: 'marshmallow-3.23.2',
    root: 'src',
    edits: [
      { file: 'src/marshmallow/fields.py', from: 'class Pluck(Nested):', to: 'class List(Field):' },
      { file: 'src/marshmallow/fields.py', find: '    "Pluck",\n', put: '' },
    ],
    tests: ['tests', '--ignore=tests/mypy_test_cases', '--deselect=tests/test_version_attributes.py'],
    hide: ['tests/test_deserialization.py', 'tests/test_schema.py'],
    prompt: '`docs/nesting.rst` and `docs/upgrading.rst` describe `fields.Pluck`, which replaces a nested object with one of its fields, but it does not exist. Add it. It must dump and load, work with `many=True` and with `"self"`, dump `None` as `None`, respect the `data_key` of the plucked field, pass `partial` on, and report errors the way `Nested` does.',
  },
  {
    id: 'markdown-table-pipe',
    kind: 'fix',
    source: 'mistune-3.0.2',
    root: 'src',
    edits: [{ file: 'src/mistune/plugins/table.py', find: "CELL_SPLIT = re.compile(r' *' + PREVENT_BACKSLASH + r'\\| *')", put: "CELL_SPLIT = re.compile(r' *\\| *')" }],
    tests: ['tests'],
    hide: ['tests/fixtures/table.txt', 'tests/test_plugins.py'],
    extra: String.raw`
import mistune

def render(text):
    return mistune.create_markdown(plugins=["table"])(text)

def test_escaped_pipe():
    for text in ["| a | b |\n|---|---|\n| x \\| y | z |\n", "a | b\n--- | ---\nx \\| y | z\n"]:
        html = render(text)
        assert html.count("<td") == 2 and "x | y" in html and ">z<" in html, html

def test_escaped_pipe_in_header():
    html = render("| a \\| b | c |\n|---|---|\n| 1 | 2 |\n")
    assert html.count("<th>") == 2 and "a | b" in html, html
`,
    prompt: 'With the `table` plugin, a table is not recognised as a table, and comes out as plain text, when one of its cells has an escaped pipe in it, such as `a \\| b`. Fix it.',
  },
  {
    id: 'markdown-loose-list',
    kind: 'fix',
    source: 'mistune-3.0.2',
    root: 'src',
    edits: [{ file: 'src/mistune/list_parser.py', find: "                if prev_blank_line:\n                    token['tight'] = False\n                next_group = (", put: '                next_group = (' }],
    tests: ['tests'],
    hide: ['tests/fixtures/commonmark.json', 'tests/test_commonmark.py'],
    prompt: 'Lists come out wrong when their items are separated by blank lines. `- a\\n\\n- b\\n` has to give items with paragraphs, `<li><p>a</p>\\n</li>`, as CommonMark says, but it gives `<li>a</li>`, the same as without the blank line. Fix it.',
  },
  {
    id: 'router-fallback',
    kind: 'fix',
    source: 'werkzeug-3.1.3',
    root: 'src',
    edits: [{ file: 'src/werkzeug/routing/matcher.py', find: '                rv = _match(state.static[part], parts[1:], values)\n                if rv is not None:\n                    return rv\n', put: '                return _match(state.static[part], parts[1:], values)\n' }],
    tests: ['tests/test_routing.py', 'tests/test_urls.py', 'tests/test_wrappers.py'],
    hide: ['tests/test_routing.py'],
    prompt: 'Some URLs give a 404 although a rule matches them. With the rules `/users/me` and `/<section>/settings`, the URL `/users/settings` is not found. It has to match the second rule. Fix it without changing which rule wins when several match.',
  },
  {
    id: 'http-range',
    kind: 'fix',
    source: 'werkzeug-3.1.3',
    root: 'src',
    edits: [{ file: 'src/werkzeug/http.py', find: '                try:\n                    end = _plain_int(end_str) + 1\n                except ValueError:\n                    return None\n\n                if begin >= end:', put: '                try:\n                    end = _plain_int(end_str)\n                except ValueError:\n                    return None\n\n                if begin >= end:' }],
    tests: ['tests/test_http.py', 'tests/test_send_file.py', 'tests/test_datastructures.py'],
    hide: ['tests/test_http.py'],
    prompt: 'Clients that fetch a file in parts get broken files from us: every part is one byte too short, and a request for a single byte (`Range: bytes=0-0`) fails. The code that sends the file is fine as far as we can tell. Find the cause and fix it.',
  },
  {
    id: 'number-rollover',
    kind: 'fix',
    source: 'humanize-4.11.0',
    root: 'src',
    edits: [{ file: 'src/humanize/number.py', from: '            powers_difference = powers[ordinal_] / powers[ordinal_ - 1]\n', to: '            singular, plural = human_powers[ordinal_ - 1]\n' }],
    tests: ['tests'],
    hide: ['tests/test_number.py'],
    prompt: '`intword("999999999")` gives "1000.0 million". It has to be "1.0 billion", and the same goes for every other step. Fix it.',
  },
  {
    id: 'set-positions',
    kind: 'fix',
    source: 'boltons-24.1.0',
    edits: [{ file: 'boltons/setutils.py', find: '            if real_index < d_start:\n                break\n            real_index += d_stop - d_start', put: '            if index < d_start:\n                break\n            real_index += d_stop - d_start' }],
    tests: ['tests/test_setutils.py', 'tests/test_listutils.py'],
    hide: ['tests/test_setutils.py'],
    extra: `
import random
from boltons.setutils import IndexedSet

def test_positions():
    for seed in range(60):
        rng = random.Random(seed)
        s, plain = IndexedSet(range(400)), list(range(400))
        for _ in range(rng.randrange(2, 12)):
            gone = rng.choice(plain)
            s.remove(gone)
            plain.remove(gone)
        assert [s[i] for i in range(len(plain))] == plain
        assert [s.index(x) for x in plain] == list(range(len(plain)))
        assert s[-1] == plain[-1]
`,
    prompt: '`IndexedSet` sometimes gives the wrong element, or a "missing" marker, for `s[i]` after several elements have been removed from it. Iterating over it is right. Find the cause and fix it.',
  },
  {
    id: 'number-ranges',
    kind: 'build',
    source: 'boltons-24.1.0',
    edits: [
      { file: 'boltons/strutils.py', from: 'def complement_int_list(', to: 'class MultiReplace:' },
      { file: 'boltons/strutils.py', find: "'int_ranges_from_int_list'", put: "'format_int_list'" },
    ],
    tests: ['tests/test_strutils.py'],
    hide: ['tests/test_strutils.py'],
    extra: `
from boltons.strutils import complement_int_list as c, int_ranges_from_int_list as r

def test_complement():
    s = "1,3,5-8,10-11,15"
    assert c(s) == "0,2,4,9,12-14"
    assert c(s, range_start=-1) == "0,2,4,9,12-14"
    assert c(s, range_end=20) == "0,2,4,9,12-14,16-19"
    assert c(s, range_start=5) == "9,12-14"
    assert c(s, range_start=20, range_end=10) == ""
    assert c(s, range_end=-1) == "" and c("") == "" and c("0-3") == ""
    assert c("1;3..4", range_end=7, delim=";", range_delim="..") == "0;2;5..6"

def test_ranges():
    assert r("1,3,5-8") == ((1, 1), (3, 3), (5, 8))
    assert r("") == ()
    assert r("5-8,1,2,7-10,3") == ((1, 3), (5, 10))
    assert r("4;1..2", delim=";", range_delim="..") == ((1, 2), (4, 4))
`,
    prompt: `Add two functions to \`boltons/strutils.py\`, next to \`parse_int_list\` and \`format_int_list\`:

- \`complement_int_list(range_string, range_start=0, range_end=None, delim=',', range_delim='-')\` returns the numbers that are not in \`range_string\`, as a range string: from \`range_start\` (inclusive) to \`range_end\` (exclusive; by default up to the largest number given). \`'1,3,5-8,10-11,15'\` gives \`'0,2,4,9,12-14'\`, and with \`range_end=20\` it gives \`'0,2,4,9,12-14,16-19'\`. Negative or crossed limits never fail: \`range_start=-1\` acts like 0, \`range_end=-1\` gives \`''\`, and so does an empty string.
- \`int_ranges_from_int_list(range_string, delim=',', range_delim='-')\` returns a tuple of (start, end) tuples, both inclusive: \`'1,3,5-8'\` gives \`((1, 1), (3, 3), (5, 8))\`, and \`''\` gives \`()\`. Overlapping, unsorted and touching ranges are merged.`,
  },
  {
    id: 'signature-rotation',
    kind: 'fix',
    source: 'itsdangerous-2.2.0',
    root: 'src',
    edits: [{ file: 'src/itsdangerous/signer.py', find: 'for secret_key in reversed(self.secret_keys):', put: 'for secret_key in self.secret_keys[-1:]:' }],
    tests: ['tests'],
    hide: ['tests/test_itsdangerous/test_signer.py', 'tests/test_itsdangerous/test_timed.py', 'tests/test_itsdangerous/test_serializer.py', 'tests/test_itsdangerous/test_url_safe.py'],
    prompt: 'After we added a new secret key to the end of the list, all existing users were signed out: values signed with the previous key are rejected, although it is still in the list. Fix it in the library.',
  },
  {
    id: 'contents-nesting',
    kind: 'fix',
    source: 'markdown-3.7',
    edits: [{ file: 'markdown/extensions/toc.py', find: "if current_level <= p['level']:", put: "if current_level < p['level']:" }],
    tests: ['tests/test_syntax/extensions/test_toc.py', 'tests/test_extensions.py'],
    hide: ['tests/test_syntax/extensions/test_toc.py', 'tests/test_extensions.py'],
    prompt: 'The table of contents (`toc` extension) nests headings wrongly when the text goes back up a level. For `# A`, `## B`, `### C`, `## D`, the entry for D lands inside B, but it has to be next to B. Fix it.',
  },
  {
    id: 'graph-parallel-edges',
    kind: 'fix',
    source: 'networkx-3.4.2',
    edits: [
      { file: 'networkx/algorithms/dag.py', find: 'indegree_map[child] -= len(G[node][child]) if multigraph else 1', put: 'indegree_map[child] -= 1' },
      { file: 'networkx/algorithms/dag.py', find: '    multigraph = G.is_multigraph()\n    indegree_map', put: '    indegree_map' },
    ],
    tests: ['networkx/algorithms/tests/test_dag.py'],
    hide: ['networkx/algorithms/tests/test_dag.py'],
    prompt: 'Our build tool orders its steps with networkx. When two steps are connected twice (we use `MultiDiGraph`), it says "Graph contains a cycle", although there is none. Fix it in networkx.',
  },
  {
    id: 'table-header-width',
    kind: 'build',
    source: 'tabulate-0.9.0',
    edits: [
      { file: 'tabulate/__init__.py', find: '    maxheadercolwidths=None,\n', put: '' },
      { file: 'tabulate/__init__.py', from: '    if maxheadercolwidths is not None:', to: '    # empty values in the first column of RST tables' },
    ],
    tests: ['test/test_output.py', 'test/test_api.py', 'test/test_input.py', 'test/test_regression.py'],
    hide: ['test/test_output.py', 'test/test_api.py'],
    extra: `
from tabulate import tabulate

ROWS = [["a", "b", "c"]]
HEAD = ["one two", "three four", "five six"]

def lines(**kw):
    return [l.rstrip() for l in tabulate(ROWS, headers=HEAD, tablefmt="plain", **kw).splitlines()]

def test_all():
    assert lines(maxheadercolwidths=5) == ["one    three    five", "two    four     six", "a      b        c"]

def test_list():
    assert lines(maxheadercolwidths=[5]) == ["one    three four    five six", "two", "a      b             c"]
    assert lines(maxheadercolwidths=[None, 5]) == ["one two    three    five six", "           four", "a          b        c"]

def test_with_body_width():
    out = tabulate([["x y z", "b"]], headers=["one two", "h"], tablefmt="plain", maxcolwidths=3, maxheadercolwidths=3)
    assert [l.rstrip() for l in out.splitlines()] == ["one    h", "two", "x y    b", "z"]
`,
    prompt: 'Add a `maxheadercolwidths` option to `tabulate()`, as its last parameter. It wraps long header cells the way `maxcolwidths` wraps the cells below them: one number for all columns, or a list with a number or `None` per column, where missing entries at the end mean no limit.',
  },
].map((f) => task(f as Fault));
