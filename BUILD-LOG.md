# Argonaut build log

Argonaut is a terminal coding agent built from scratch by a swarm of about 100 AI bots
(builders, reviewers, integrators, and one architect) working in parallel on one server.
This log records how long each stage took.

| Wave | Scope | Started (UTC) | Finished (UTC) | Wall time | Commits | Model calls | Tokens in / out |
|---|---|---|---|---|---|---|---|
| 1 Core | agent loop, tools, permissions, undo, providers, sessions, headless, config | 2026-12-01 05:40 | 2026-12-01 12:06 | 6 h 26 min | 211 | 4,327 | 172.2M / 7.5M |
| 2 TUI | fix wave 1 failures, --help/--version, terminal UI, instructions, subagents, commands and skills | 2026-12-01 16:52 | running | | | | |

## Notes

- Wave 1 ended with 1606 of 1612 tests passing; wave 2 opens by fixing the six failures.
- Wave 2's architect planned 70 modules in 26 minutes before the builders started.
