# Benchmark

Runs Argonaut and other open source coding agents on the same tasks, with the same model, and counts
what they solve and what it takes.

    bun bench/run.ts check                      # prove that every task is fair, without a model
    bun bench/run.ts run --provider nvidia      # all agents, all tasks
    bun bench/run.ts report results.jsonl

`run` takes `--agents`, `--tasks` (comma-separated names), `--rounds`, `--jobs`, `--minutes` (limit
per run) and `--out`. A run that was cut off goes on where it stopped. It needs Python 3, Go, Rust,
Node and Bun, and downloads the other agents from npm and the libraries from PyPI. Files go to
`~/.cache/argonaut-bench`, or `BENCH_HOME`.

The proxy sends requests without a key. Put something in front that adds yours, or add a header in
`proxy.ts`.

## Tasks

30 in all. 16 are in real Python libraries: a realistic fault was put in, or a feature taken out, and
the library's own tests decide. 14 are small projects in Go, Rust, TypeScript, JavaScript and Python,
or about daily work: a huge log, git history, project rules, files with odd formatting, noisy tests, a
question that must not change anything.

`check` proves for each task that the project fails as the agent finds it, and passes with a correct
solution.

## What makes it fair

- Every agent talks to the same model through one local proxy, with the same limits, retries and
  token count. The proxy also translates for clients that only read the common format.
  Prompt cache keys and the model's own thinking are passed on for every agent that sends them.
- Tests that need a real server are left out for everyone: behind a proxy they never finish, and the
  time would only show how long an agent waits.
- Every agent runs in its newest release with its default settings, everything allowed, and a home
  folder of its own. Argonaut is built from this repository.
- Every run gets a fresh copy of the project. Tests that name the fault are not in it. The result is
  judged in another copy, by running it.
- The agents take turns task by task, so a slow hour at the provider hits all of them.
- No two runs in the same library overlap, and what a run leaves behind is removed. Tasks in a library that
  is already on the machine are left out, because agents search the whole disk for answers.
- Every tool call is recorded. A run that opens the benchmark's own files, or another run's project,
  does not count as solved. Other trips outside the project are listed for a look by hand.

## What it does not show

- The tasks were chosen and written by the people behind Argonaut. That is a bias, even without
  intent. Treat small differences as none: `report` prints how often a gap like it comes up by luck.
- 30 tasks are few, and they take minutes, not days.
- One model at a time says nothing about others. An agent may be tuned for a model that is not here.
- The libraries are public, so a model may remember them.
- Agents are used without a person, which is not how most people use them.
