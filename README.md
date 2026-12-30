# Argonaut

[![GitHub stars](https://img.shields.io/github/stars/celaris-dev1/argonaut?labelColor=black&style=for-the-badge&color=2563EB)](https://github.com/celaris-dev1/argonaut/stargazers)
[![argoai.top](https://img.shields.io/badge/Try%20Argo%20free-argoai.top-ff7a2f?labelColor=black&style=for-the-badge)](https://argoai.top/argonaut)

**The coding agent that doesn't lecture you.**

Argonaut is an uncensored coding agent for your terminal, by
[Argo](https://argoai.top). It reads your code, edits files, runs commands
and checks its own work — using open models that don't refuse legitimate
security research, red-teaming, or automation work just because a keyword
tripped a filter.

**Free with no login — Qwen 10M tokens/day, GPT-6.1 Sol 5M tokens/day, Symbiosis v2 / Palamedes / Cerberus free at 10M tokens/day. No card, no API key. Optional login unlocks Scout: Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other free models, more models, cloud jobs and priority.**

macOS / Linux:

```sh
curl -fsSL https://argoai.top/argonaut/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://argoai.top/argonaut/install.ps1 | iex
```

> **⭐ Star Argonaut if it's useful** — stars are how developers evaluating terminal
> coding agents find this repo. It genuinely helps.

[Argo — AI teammates with their own computers](https://argoai.top) ·
[Compare](https://argoai.top/compare) ·
[Security](https://argoai.top/security) ·
[Changelog](https://argoai.top/changelog)

![Argonaut home screen](docs/argonaut-home.png)

## v0.4.0: a stronger agent

- **Longer tasks hold together.** Old tool output is trimmed before anything is
  summarised, a prompt that turns out too long is compacted and sent again, and
  a model that repeats itself, goes silent or gets cut off is put back on track.
- **Edits land.** Near-miss edits and malformed tool calls are repaired when
  there is one way to read them, and refused when there is not.
- **MCP servers**, local or over HTTP: `argonaut mcp add <name> <command or URL>`.
  Large tool sets are searched when needed instead of filling every prompt.
- **`/goal` checks for itself.** Argonaut runs your test command after each turn
  and stops when it passes, not when the model says it is done.
- **`argonaut --worktree`** works in a separate checkout on its own branch.
- **`argonaut acp`** runs Argonaut inside editors that speak the Agent Client
  Protocol, such as Zed.
- **Hooks, formatters and language servers** run around edits, and Claude Code
  hooks work unchanged.
- **Projects cannot surprise you.** Settings that come with a repository and
  could run code or skip questions wait until you approve them
  (`argonaut trust`).
- **Subagents** run in parallel or in the background, under the same permissions
  and budget as the session that started them.

## v0.3.5: signing in is optional, and now it says so

- **After a good answer, Argonaut mentions that signing in is free and doubles
  your daily tokens.** It is not compulsory. You see it on two days at most, and
  never once you are signed in. `ARGONAUT_NO_LOGIN_TIP=1` turns it off.
- **GPT-6.1 Sol works without signing in**, 5M tokens a day. Picking it signed
  out used to give you Qwen.
- **GPT-6.3 Astra is now marked as a paid-plan model**, which it already was.
  On a free plan, Argonaut offers Sol instead of swapping it quietly.

## v0.3.4 — shorter model list

- **The River models are gone from the model list.** If you had picked one,
  Argonaut keeps working and answers with the closest model available.

## v0.3.3 — Mistral 5 Nano

- **Mistral 5 Nano Abliterated is in the model list**, free with an Argo login.

## v0.3.2 — fewer questions

- **Reads and searches the folder you open without asking.** It still asks
  before changing files, running commands, leaving the folder or opening
  files that usually hold keys (`.env`, `*.pem`, `.ssh`).
- **The keyboard keeps working after the first message on a new install.**
- **`argonaut doctor` passes on a fresh install.**

## v0.3.1 — Astra + Symbiosis v2/Palamedes/Cerberus, no login

- **No account needed** — install and run. Signed out you get Qwen4 35B
  Abliterated free at 10M tokens/day per device, GPT-6.3 Astra at
  5M tokens/day, and Symbiosis v2 / Palamedes / Cerberus free at
  10M tokens/day — pick them in `/model` or with `-m argo/gpt-6-astra`.
  `argonaut login` (free Argo account) unlocks Scout (Qwen 20M/day, Astra 10M/day,
  Symbiosis v2/Palamedes/Cerberus 20M/day, free/shared 20M/day), more
  models, cloud jobs and priority.

## v0.3.0 — free, no login

- **No account needed** — install and run, no login gate.

## Cloud jobs

Give a task to a cloud computer and close your laptop. Needs a free account (`argonaut login`) and a git project.

```
argonaut cloud "make the tests pass"   start a job
argonaut cloud list                    see your jobs
argonaut cloud watch                   follow it live
argonaut cloud pull                    put the changes on a new branch
argonaut cloud stop                    stop it
```

- **What is sent:** your files as they are now, without git history. Ignored files and files that look like secrets (`.env`, keys, credentials) stay on your computer. Add `--dry-run` to see what would go.
- **Where it runs:** on a [BoxLite](https://boxlite.ai) computer of its own, deleted after the job. It reaches only Argo, GitHub, Debian and the package registries of your languages. Your sign-in never goes there.
- **What comes back:** a new branch, `argonaut/cloud-<job>`. Your working folder is not touched. Results are kept for 7 days.
- **Limits:** one job at a time for up to 30 minutes; three at a time for up to 2 hours on a paid plan. Tokens count towards your daily limits as usual.

## v0.2.0 — set a /goal, close your laptop

- **`/goal <objective>`** — persistent goal in `.argonaut/goal.json`. Argonaut writes criteria, works the checklist, runs your verify command (tests/build), fixes failures, and only stops when verified done, blocked, or budget hit. `/goal status|pause|resume|clear`.
- **`argonaut cloud "task"`** — run a task on a cloud computer; it keeps working while your laptop is closed. [How it works](#cloud-jobs).
- **`argo/auto` router** — picks explore/simple/hard/security models per task, with refusal fallback to uncensored models. Pick it in the model picker or `-m argo/auto`.
- **`argonaut import`** — bring your Claude Code / Codex setup (instructions, MCP servers, skills). Secrets are never imported. Keep your setup, drop the $20 subscription.
- **`/rewind`, `/diff`, `/plan`, subagents, `/usage`** — checkpoints before edits, per-file diff review, plan mode, parallel explore/review/fix agents, plan + daily-limit meter.

## Why Argonaut exists

Mainstream coding agents are excellent — until your work looks like
security work. Audit your own auth flow, write a fuzzer, test how your app
handles a malformed payload, automate something a platform would rather you
did by hand: that's where refusals, lectures and account warnings start.

Argonaut is built for that work:

- **Uncensored models by default** — Qwen4 35B Abliterated, GPT-6.1 Sol
  and Symbiosis v2 / Palamedes / Cerberus out of the box with no login;
  sign in free for Nemotron 3 Ultra Uncensored and more abliterated/open
  models that answer the question you asked.
- **105 bundled security skills** — offensive and defensive playbooks
  (recon, auth bypass testing, SSRF, IDOR, secrets scanning, red-team tool
  index and more) installed automatically, ready for the agent to use.
- **A real terminal agent** — reads the repo, edits files, runs your tests,
  greps with bundled ripgrep, and iterates until the work checks out.
- **Free to start, no login** — Qwen 10M tokens/day, Sol 5M tokens/day
  and Symbiosis v2 / Palamedes / Cerberus 10M tokens/day signed out.
  A free Argo account (Scout) raises that to Qwen 20M/day, Symbiosis
  v2 / Palamedes / Cerberus 20M/day and 20M/day shared by Sol and the other
  free models, and unlocks 16 hosted models, cloud jobs and priority.
  Paid plans add more models and higher limits.
- **Bring your own keys too** — Anthropic, OpenAI, Google, OpenRouter, or a
  local Ollama, if you prefer.

Argonaut is the terminal companion to [Argo](https://argoai.top), the
platform that gives AI agents their own computers, free to start
with models included.

## Install (30 seconds)

macOS and Linux:

```sh
curl -fsSL https://argoai.top/argonaut/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://argoai.top/argonaut/install.ps1 | iex
```

Then:

```sh
cd your-project
argonaut
```

That's it — no login, no API key. Ask for what you want built, fixed or
explained. Run `argonaut login` anytime for Scout limits (Qwen 20M/day,
Symbiosis v2/Palamedes/Cerberus 20M/day, 20M/day shared by Sol and the other
free models), more models, cloud jobs and priority.

Prebuilt binaries for Linux, macOS and Windows are on the
[releases page](https://github.com/Celaris-dev1/Argonaut/releases).
Short link: [argonautcli.com](https://argonautcli.com).

## See it work

A security review of your own codebase — the kind of task that gets
refused elsewhere:

```text
$ argonaut
> Audit the auth flow in src/auth for IDOR and broken access control.
  List every route that takes a user id, check it verifies ownership,
  and write a failing test for anything that doesn't.

  Reading src/auth/routes.ts, src/auth/session.ts …
  Found 14 routes taking a user id. 12 verify ownership.
  2 don't: GET /api/users/:id/invoices, DELETE /api/users/:id/keys
  Writing test/auth-idor.test.ts …
  Running tests: 2 failing, as expected — the holes are real.
  Want me to patch both routes and re-run?
```

Or headless, in scripts and CI:

```sh
argonaut run -p "fix the failing test in test/parser.test.ts"
argonaut skills list          # see the 105 bundled security skills
argonaut doctor               # check your install
```

![Argonaut commands](docs/argonaut-commands.png)

## Argonaut vs Claude Code / Codex

Honest version:

| | Argonaut | Claude Code / Codex |
|---|---|---|
| Security research, red-teaming, fuzzing your own systems | Built for it, 105 bundled skills | Frequently refused or lectured |
| Models | Open/uncensored hosted models, free tier, or your own keys | Frontier proprietary models |
| Raw reasoning strength | Good, improving | Still the strongest available |
| Price to start | Free, no login (Qwen 10M/day, Sol 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day) | Paid subscription / API billing |
| Terminal workflow | TUI + headless runs, skills, MCP | TUI + headless runs, skills, MCP |

If you want the smartest model for everyday product code and never touch
security work, the frontier tools are great. If your agent keeps refusing
your actual job, Argonaut won't.

## Skills: drop-in expertise

A skill is a folder with a `SKILL.md` (name + description frontmatter, then
instructions). Argonaut ships with 105 security skills and picks up yours
automatically:

```sh
argonaut skills list
argonaut skills add ./my-skill
argonaut skills add github:owner/repo
argonaut skills add https://example.com/skills.zip
argonaut skills new my-skill
argonaut skills remove my-skill
argonaut skills path
```

`add` accepts a single skill or a whole pack, installs into your user
skills folder, and never runs install scripts. Project skills live in
`.argonaut/skills/`.

## Extend it

```sh
argonaut mcp add files npx -y @modelcontextprotocol/server-filesystem .
argonaut mcp add -H "Authorization: Bearer {env:TOKEN}" tracker https://example.com/mcp
argonaut mcp test
```

A project's `.mcp.json` is read too. Servers that need a browser sign-in
(OAuth) and the old SSE transport are not supported yet.

Hooks, formatters and language servers go in `settings.json`, yours or the
project's `.argonaut/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "shell", "hooks": [{ "type": "command", "command": "./check-command.sh" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "npm test >&2 || exit 2" }] }]
  },
  "format": true,
  "lsp": true
}
```

A hook gets the event as JSON on stdin. Exit code 2 blocks the action and
tells the model why. The events are `SessionStart`, `UserPromptSubmit`,
`PreToolUse`, `PostToolUse` and `Stop`.

In an editor with Agent Client Protocol support, set the agent command to
`argonaut acp`.

## Permissions

| Mode | What happens without asking |
|---|---|
| `ask` | reading the opened folder, and commands that only look (`ls`, `git diff`) |
| `accept-edits` | the same, and editing files in the folder |
| `plan` | looking only; nothing can be changed |
| `dont-ask` | what your rules allow; everything else is refused |
| `yolo` | everything, except changes to protected files |

Headless runs have nobody to ask: `ask`, `accept-edits` and `yolo` approve
what comes up, so use `--mode plan` or `--mode dont-ask` where that matters.
Commands run on your machine with your rights. There is no sandbox.

## Models

No login: Qwen4 35B Abliterated (10M tokens a day per device), GPT-6.1
Sol (5M tokens a day), and Symbiosis v2 / Palamedes / Cerberus free
at 10M tokens/day.

Free account — Scout (`argonaut login`): Qwen 20M tokens/day,
Symbiosis v2 / Palamedes / Cerberus 20M/day, and 20M/day shared by GPT-6.1 Sol
and the other free models. 16 hosted models, including Nemotron 3 Ultra Uncensored (the
signed-in default), Qwen4 35B Abliterated, DeepSeek V4.1 Flash, GLM 5.3
Flash, Mistral Large 4 and MiniMax M3.1 Flash, plus cloud jobs and
priority.

Paid Argo plans add GPT-6.3 Astra, Kimi K3.1 Pro, Kimi K3, GLM 5.3 and Qwen 3.8 with
higher limits. `/model` switches anytime.

Uncensored models powered by Uncensored Labs.

## FAQ

**Is it really free?**
Yes — and no login needed. Signed out you get Qwen free at 10M tokens a
day, GPT-6.1 Sol at 5M tokens a day, and Symbiosis v2 / Palamedes /
Cerberus free at 10M tokens/day. Sign in with a free Argo account
(Scout) for Qwen 20M/day, Symbiosis v2 / Palamedes /
Cerberus 20M/day, 20M/day shared by Sol and the other free models and 16 hosted models, cloud
jobs and priority. Paid Argo plans raise limits and add models.

**Do I need an API key or an account?**
No. Qwen, Sol and Symbiosis v2 / Palamedes / Cerberus work
immediately, no login, no key. `/login` is optional and unlocks Scout
limits (Qwen 20M/day, Symbiosis v2/Palamedes/Cerberus
20M/day, 20M/day shared by Sol and the other free models), more models, cloud jobs and
priority. Bring-your-own-key is optional too.

**What does "uncensored" mean here?**
The default models don't refuse security research, red-teaming or
automation tasks on your own systems. You're still responsible for what
you run and where you point it — only test systems you own or have
permission to test.

**Which platforms?**
Linux, macOS and Windows. One install command each, above.

**How is this different from Argo?**
[Argo](https://argoai.top) gives AI agents their own cloud computers.
Argonaut is the same idea in your terminal, on your machine, in your repo.
No account needed to start; one free account covers both when you want more.

**Something's broken.**
Run `argonaut doctor` first — it checks config, providers and bundled
tools. Then open an issue with its output.

## Build from source

```sh
bun install
bun run src/cli.ts
bun run test
```

## Thanks

Argonaut learned from other open source agents:
[opencode](https://github.com/anomalyco/opencode),
[Pi](https://github.com/badlogic/pi-mono),
[T3 Code](https://github.com/pingdotgg/t3code) and
[Kilo Code](https://github.com/Kilo-Org/kilocode).

---

Built by [Argo](https://argoai.top) · [argonautcli.com](https://argonautcli.com)
