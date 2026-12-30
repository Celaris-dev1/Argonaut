/**
 * box-script — what runs inside the cloud computer: fetch the project, let Argonaut work,
 * send back the changes. `Bearer job` is replaced by the real key outside the computer.
 */

/** BoxLite's limit on how many places a computer may reach. */
const MAX_HOSTS = 10;
const ALWAYS = ['argoai.top', 'github.com', '*.githubusercontent.com', 'deb.debian.org'];
const BY_LANGUAGE: Record<string, string[]> = {
  node: ['registry.npmjs.org', 'nodejs.org', 'registry.yarnpkg.com'],
  python: ['pypi.org', 'files.pythonhosted.org'],
  rust: ['*.crates.io', 'static.rust-lang.org'],
  go: ['proxy.golang.org'],
  ruby: ['rubygems.org'],
  java: ['repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org'],
  php: ['repo.packagist.org', 'codeload.github.com'],
};

/** The places a job may reach: the site, and where code for its languages is downloaded from. */
export function hostsFor(languages: string[]): string[] {
  const own = languages.flatMap((l) => (Object.hasOwn(BY_LANGUAGE, l) ? BY_LANGUAGE[l]! : []));
  return [...new Set([...ALWAYS, ...own, ...Object.values(BY_LANGUAGE).flat()])].slice(0, MAX_HOSTS);
}

const NOTE =
  'You are working on a cloud copy of the project, on Debian with python3, git and sudo. Nobody can answer questions: decide, finish the task and run its tests. ' +
  'Only GitHub, Debian packages and the package registries for its languages can be reached. The changed files are sent back when you stop; end with a short summary.';

/** Starts the job and returns at once. Reads JOB, MODEL, PROMPT and SECONDS_LEFT from the environment. */
export const START = `mkdir -p "$HOME/job" && cd "$HOME/job" && cat > main.sh <<'MAIN'
api="https://argoai.top/cli/cloud/jobs/$JOB"; auth='Authorization: Bearer job'
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt GIT_TERMINAL_PROMPT=0 PATH="$HOME/.argonaut/bin:$HOME/node/bin:$PATH"
finish() { python3 finish.py "$1" "$2"; for i in 1 2 3 4 5; do curl -fsS -m 120 -X POST -H "$auth" -H "X-Argonaut-Result: $(cat head)" -H 'content-type: application/octet-stream' --data-binary @result "$api/result" && exit 0; sleep $((i*5)); done; exit 1; }
printf '%s\\n' node_modules/ __pycache__/ '*.pyc' .venv/ venv/ .pytest_cache/ .DS_Store > ignore; git config --global core.excludesFile "$PWD/ignore"
git config --global user.name Argonaut; git config --global user.email cloud@argonaut.invalid; git config --global advice.detachedHead false
curl -fsS --retry 4 -m 300 -H "$auth" -o project.bundle "$api/project" && git init -q -b main project && git -C project fetch -q ../project.bundle "$(git bundle list-heads project.bundle | cut -d' ' -f2)" && git -C project reset -q --hard FETCH_HEAD && rm project.bundle || finish failed 'The project could not be opened.'
git -C project rev-parse HEAD > base
if [ -f project/package.json ]; then f=$(curl -fsS --retry 3 https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-x64.tar.gz' | head -1); mkdir -p ~/node; curl -fsS --retry 3 "https://nodejs.org/dist/latest-v22.x/$f" | tar xz -C ~/node --strip-components 1; fi
curl -fsSL --retry 4 https://argoai.top/argonaut/install.sh | sh >/dev/null 2>&1; command -v argonaut >/dev/null || finish failed 'Argonaut could not be installed.'
cd project; echo 'Project ready.'
[ -n "$MODEL" ] && set -- --model "$MODEL"
ARGONAUT_TOKEN=job timeout -k 10 "$SECONDS_LEFT" argonaut run -p "$PROMPT" --mode yolo --append-system-prompt "$NOTE" "$@" < /dev/null; code=$?; cd ..
case $code in 0) finish done '';; 124|137) finish time '';; *) finish failed '';; esac
MAIN
cat > finish.py <<'PY'
import base64, json, re, subprocess, sys
state, why = sys.argv[1:3]
git = lambda *a: subprocess.run(['git', '-C', 'project', *a], capture_output=True).stdout
patch, files = b'', 0
try:
    base = open('base').read().strip()
    git('add', '-A')
    patch = git('diff', '--cached', '--binary', '--no-color', '--no-ext-diff', base)
    files = len(git('diff', '--cached', '--name-only', '-z', base).split(b'\\0')) - 1
except OSError:
    pass
if len(patch) > 10_000_000:
    patch, state, why = b'', 'failed', 'The changes are over 10 MB, which is too large to send back.'
log = open('log', errors='replace').read()
said = re.split(r'(?m)^\\[tool[^\\n]*$|^Project ready\\.$', log)[-1].strip()
summary = why or said[-4000:]
open('result', 'wb').write(json.dumps({'summary': summary}).encode() + b'\\n' + patch)
open('head', 'w').write(base64.b64encode(json.dumps({'state': state, 'files': files, 'summary': summary[:600]}).encode()).decode())
PY
NOTE=${JSON.stringify(NOTE)} setsid nohup bash main.sh > log 2>&1 < /dev/null & echo started`;

/** The latest lines of a running job. */
export const TAIL = 'tail -c 6000 "$HOME/job/log" 2>/dev/null';
