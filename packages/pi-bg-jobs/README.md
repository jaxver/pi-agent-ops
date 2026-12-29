# pi-bg-jobs

Detached shell jobs for the [pi](https://pi.dev) coding agent, with a wake when the job finishes or prints. It brings the `run_in_background` idea to pi, which otherwise has no built-in background shell.

**Origin:** a fork of `extensions/bash-background.ts` from [fl4p/pi-extensions](https://github.com/fl4p/pi-extensions) (MIT, Copyright (c) 2026 Fabian); see `NOTICE` for what was changed. The idea and most of the tool code are Fabian's.

**Status:** used daily by the author; not published to npm. POSIX only (Linux/macOS); not tested on Windows.

## Tools

| Tool | Behaviour |
| --- | --- |
| `bash_background({command, timeout, description?})` | Runs the command detached. Output goes to a logfile in the temp directory (`pi-bg-<id>-<6 hex>.log`). Wakes the agent once, when the job exits or hits its timeout. `timeout` is required (`"30m"`, `"2h"`, `"500ms"`; at most 24 h) — a bare positive number (e.g. `1800`) is normalised to seconds (`"1800s"`). Commands that look like watches (`tail -f`, `watch`, `journalctl -f`, endless loops) are refused with a pointer to `monitor`. |
| `monitor({command, description?})` | Runs the command detached and wakes the agent on new output. Output is batched (not one turn per line), and each batch is capped. The full stream is in the logfile. |
| `background_stop({id})` | Kills the job's process tree. No wake. |
| `background_list()` | Lists live jobs. |

Logfiles older than 24 h are removed on start.

## Wake delivery

A wake is a custom message sent with `deliverAs: "steer"` and `triggerTurn: true`. While a run is active it steers into that run at the next tool-to-LLM boundary; while idle it starts a new turn. The delivery module (`extensions/lib/wake-delivery.ts`) holds wakes during `prompt()` and compaction, retries rejected sends with backoff (dropping after `maxRejectStreak`, default 20, via `diagnostics`), disposes permanently on `session_shutdown` or unrecoverable stale-context errors, and does not treat a user-started run as proof that a wake was accepted. The contract tests in `test/wake-delivery.test.mjs` cover those cases.

A single wake is capped (the tail is kept, the full text goes to a private temp file): default 256 KiB, set `PI_BACKGROUND_WAKE_MAX_BYTES` to change it, `0` disables the cap.

## Configuration

| Variable | Meaning |
| --- | --- |
| `PI_NODE_BIN` | Path to a real `node` binary. The job supervisor is started with `node -e`; this matters when pi runs as a compiled single-file executable where `process.execPath` is not node. |
| `PI_BACKGROUND_WAKE_MAX_BYTES` | Per-wake byte cap. |
| `PI_BG_STRAGGLER_GRACE_MS` | How long (in ms, default `5000`) the supervisor waits for leftover processes in the job's process group after the main command exits before reporting exit. |

Spawned jobs also receive `MSBUILDDISABLENODEREUSE=1` by default (unless overridden in the host environment) so MSBuild worker nodes do not outlive the build and hold output descriptors open.

## Contract for other extensions

The extension publishes `globalThis.__piBackgroundJobs = { live(): number, pending(): number }`: the number of live jobs and the number of wakes queued but not yet accepted by pi. [pi-goal-loop](../pi-goal-loop) reads it so a goal loop can tell the agent is deliberately waiting.

## Tests

From the repository root: `npm run test:bg-jobs`. They run without a pi install.
