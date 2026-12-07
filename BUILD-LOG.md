# Argonaut build log

Argonaut is a terminal coding agent built from scratch by a swarm of about 100 AI bots
(builders, reviewers, integrators, and one architect) working in parallel on one server.
This log records how long each stage took.

| Wave | Scope | Started (UTC) | Finished (UTC) | Wall time | Commits | Model calls | Tokens in / out |
|---|---|---|---|---|---|---|---|
| 1 Core | agent loop, tools, permissions, undo, providers, sessions, headless, config | 2026-12-01 05:40 | 2026-12-01 12:06 | 6 h 26 min | 211 | 4,327 | 172.2M / 7.5M |
| 2 TUI | fix wave 1 failures, --help/--version, terminal UI, instructions, subagents, commands and skills | 2026-12-01 16:52 | paused | about 1 h 40 min of building | 142 | about 1,100 | |

## Notes

- Wave 1 ended with 1606 of 1612 tests passing; wave 2 opens by fixing the six failures.
- Wave 2's architect planned 70 modules in 26 minutes before the builders started.
- 18:32: wave 2 moved from a paid provider to a free private Qwen 3.8 27B model to save credit; 50 builders instead of 70.
- 19:04: restarted from the saved wave 2 plan after the new model failed to produce a plan in one long reply.
- 20:00: paused when the free model's hosts stopped answering; it resumes on its own when they return.
- 2026-12-07: completion pass. Suite now 3189 pass, 0 fail (was 3135 pass, 16 fail). Added term-buffer, term-virtual, tuiconfig, SlashRegistry, fuzzyFilter. Still missing: core agent loop (src/core/loop.ts), snapshot store, keychain (referenced by src but never committed), so tui client, subagent tool and tui-exit test are blocked.
- Completion pass, builder notes: keychain (encrypted file backend), snapshot store, agent loop, TUI client, screen, subagent tools, tui.jsonc hot reload and headless `run -p` are in. Suite: 3189 pass before, 3262 pass and 0 fail after. The TUI exit test and the headless end-to-end test run offline against a fake provider and a loopback stub.
- Open after this pass: OS keychain backends are not wired (file backend only). Snapshot restore does not warn about external shell changes. Undo and redo cover code only; rewind supports code mode only. Questions from the question tool get the default answer in the TUI because the loop has no question channel yet. Subagents run in the foreground unless `background` is set. A tui.jsonc theme change reaches the status and prompt chrome but not the timeline until restart. The repo still has about 357 strict-mode type errors in files this pass did not touch.
