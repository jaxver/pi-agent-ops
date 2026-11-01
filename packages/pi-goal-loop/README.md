# pi-goal-loop

A persistent `/goal` loop for the [pi](https://pi.dev) coding agent. It is a fork of
[pi-goal](https://github.com/Michaelliv/pi-goal) (MIT, Michael Livshits) whose loop was reworked
to follow the behaviour of OpenAI Codex's goal extension (`codex-rs/ext/goal`, Apache-2.0).

**Status:** works for the author daily; not published to npm. Install from git (see the repository README).

## What this fork adds over upstream pi-goal

| Behaviour | Modelled on |
| --- | --- |
| `update_goal` accepts `complete`, `blocked`, `paused`. `blocked` is allowed only after the same blocker repeats for 3 goal turns (enforced by the prompt); `/goal resume` starts with a fresh audit | Codex prompt and tool spec |
| Host auto-block: a turn error (immediately), 3 runs whose only tool use is failing `bash`, or 5 runs with no tool calls | Codex runtime hard stops (the empty-run rule is raised from 3 to 5 and keyed on tool calls) |
| Waits: no continuation while a background job is live, a wake is queued but undelivered, or a background sub-agent is running; waiting runs count for nothing | Codex "verified wait" |
| Continuation is decided at `agent_settled`, not `agent_end`; Esc skips one continuation | local |
| Budget counts `input + output + cacheWrite` (not cache reads); the budget-limit steer fires once mid-turn | Codex accounting |
| `create_goal` fails while an unfinished goal exists; a mid-run `/goal <new>` steers with the `objective_updated` prompt | Codex |

Loop-guard decisions live in `extensions/pi-goal/loop-guard.ts` as pure state, with unit tests.

Not ported: sub-agent token roll-up into the root goal, and the `usage_limited` status.

## Optional integration with other packages

Wait detection reads two globals if present; without them the loop simply never waits:

- `globalThis.__piBackgroundJobs.{live(), pending()}`, published by `pi-background-jobs`.
- `globalThis[Symbol.for("pi-subagents:manager")].hasRunning()`, published by the
  [pi-subagents-lean](https://www.npmjs.com/package/@ssk_dev/pi-subagents-lean) extension.

## Tests

```bash
node --import ./test/register-stubs.mjs --test test/*.test.mjs
```

The tests run without a pi install (they stub the pi modules).

## Licence

MIT for the fork (upstream copyright retained, modifications by jaxver) and Apache-2.0 for the prompt
templates in `extensions/pi-goal/prompts.ts`. See `LICENSE`, `LICENSE-APACHE` and `NOTICE`.
