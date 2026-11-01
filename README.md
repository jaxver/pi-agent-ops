# pi-extensions

Extensions and skills for the [pi](https://pi.dev) coding agent, extracted from the author's daily setup.

| Package | What it is | Tests |
| --- | --- | --- |
| [pi-ttsr](packages/pi-ttsr) | Regex rules that interrupt the model mid-stream or block tool calls, loaded from disk with no standing context | 6 scenario checks |
| [pi-background-jobs](packages/pi-background-jobs) | Detached shell jobs and output monitors with reliable wake delivery; fork of fl4p/pi-extensions `bash-background.ts` | wake contract (6) + tool behaviour (5) |
| [pi-compaction-router](packages/pi-compaction-router) | Per-model choice of compaction method: ordered, configurable routes (pi-vcc, defer-to-owner, snapcompact image archives) with a plugin registry | routing, sidecar lifecycle, commands |
| [pi-goal-loop](packages/pi-goal-loop) | Persistent `/goal` loop with a host-side loop guard; fork of pi-goal, prompts derived from OpenAI Codex | 21 |
| [pi-engineering-skills](packages/pi-engineering-skills) | `critical-audit` and `ci-triage` skills | n/a (prompt files) |

## Status

These packages are used daily by the author on one setup. They are **not published to npm**; the `private` flag in each `package.json` is deliberate and should be removed when publishing.

Clone the repository, then install one package from its local path or try it for a single run:

```bash
pi install ./packages/pi-ttsr
pi -e ./packages/pi-ttsr/extensions/ttsr.ts     # one-off, no settings change
```

Load check (pi 1.4.0, throwaway agent dir, RPC `get_commands`): `pi-ttsr` registers `/ttsr-status`, `pi-goal-loop` registers `/goal`, `pi-compaction-router` registers `/compaction-status`, `/compact-with` and `/compact-vcc`, and both skills in `pi-engineering-skills` are discovered. `pi-background-jobs` loads without error; its tools are verified by the stubbed tests only.

## Tests

```bash
npm test        # Node >= 22.6, no dependencies, no pi install needed
```

The tests run each extension against small stubs of the pi modules (`testing/`), so they show the extensions' own logic behaves as documented, not that they load in your pi version (see the load check above).

## Licences

MIT unless stated. `pi-goal-loop` is MIT (fork of pi-goal by Michael Livshits) plus Apache-2.0 for prompt templates derived from OpenAI Codex; see its `NOTICE`. `pi-background-jobs` is a fork of `fl4p/pi-extensions` (MIT, © Fabian); see its `NOTICE`. `pi-ttsr` follows Oh My Pi's TTSR semantics (MIT); see its `NOTICE`.
