# pi-agent-ops

[![CI](https://github.com/jaxver/pi-agent-ops/actions/workflows/ci.yml/badge.svg)](https://github.com/jaxver/pi-agent-ops/actions/workflows/ci.yml)

Part of [agentic-dev-stack](https://github.com/jaxver/agentic-dev-stack).

Extensions and skills for the [pi](https://pi.dev) coding agent, extracted from the author's daily setup.

| Package | What it is | Tests |
| --- | --- | --- |
| [pi-ttsr](packages/pi-ttsr) | Time-traveling stream rules: regex rules that interrupt the model mid-stream, or block a tool call, and inject the rule text so the model retries. Rules load from disk and cost no context until they fire | 6 scenarios |
| [pi-bg-jobs](packages/pi-bg-jobs) | Detached shell jobs and output monitors with reliable wake delivery; fork of fl4p/pi-extensions `bash-background.ts` | 11 wake-delivery + 9 tool scenarios |
| [pi-compaction-router](packages/pi-compaction-router) | Picks how a session is compacted, per model, from an ordered list of routes: hand off to the [pi-vcc](https://www.npmjs.com/package/@sting8k/pi-vcc) extension, defer to whichever extension owns the provider, or keep an image archive of the old history with [snapcompact](https://www.npmjs.com/package/@oh-my-pi/snapcompact). Other extensions can register routes | 6 routing + 11 extension scenarios, plus helper checks |
| [pi-goal-loop](packages/pi-goal-loop) | Persistent `/goal` loop with a host-side loop guard; fork of pi-goal, prompts derived from OpenAI Codex | 21 |
| [pi-engineering-skills](packages/pi-engineering-skills) | `critical-audit` and `ci-triage` skills | n/a (prompt files) |

## Status

These packages are used daily by the author on one setup. They are **not published to npm**; the `private` flag in each `package.json` is deliberate and should be removed when publishing.

Developed and load-checked against pi 1.4.0. Clone the repository, then install one package from its local path or try it for a single run:

```bash
pi install ./packages/pi-ttsr
pi -e ./packages/pi-ttsr/extensions/ttsr.ts     # one-off, no settings change
```

Load check (pi 1.4.0, throwaway agent dir, RPC `get_commands`): `pi-ttsr` registers `/ttsr-status`, `pi-goal-loop` registers `/goal`, `pi-compaction-router` registers `/compaction-status`, `/compact-with` and `/compact-vcc`, and both skills in `pi-engineering-skills` are discovered. `pi-bg-jobs` loads without error; its tools are verified by the stubbed tests only.

## Tests

```bash
npm test        # Node >= 22.6, no dependencies, no pi install needed
```

The tests run each extension against small stubs of the pi modules (`testing/`), so they show the extensions' own logic behaves as documented, not that they load in your pi version (see the load check above).

## Related

- [agentic-dev-stack](https://github.com/jaxver/agentic-dev-stack) — umbrella manifest and architecture guide for the 9-repo stack
- [orca-factory](https://github.com/jaxver/orca-factory) — label-driven issue-to-PR factory lanes
- [orca-chief-of-staff](https://github.com/jaxver/orca-chief-of-staff) — 90/9/1 triage daemon supervising idle and stalled workers
- [symbolgraph-mcp](https://github.com/jaxver/symbolgraph-mcp) — local-first code retrieval over MCP stdio and CLI

## Licences

[MIT](LICENSE) unless stated. `pi-goal-loop` is MIT (fork of pi-goal by Michael Livshits) plus Apache-2.0 for prompt templates derived from OpenAI Codex; see its `NOTICE`. `pi-bg-jobs` is a fork of `fl4p/pi-extensions` (MIT, © Fabian); see its `NOTICE`. `pi-ttsr` follows Oh My Pi's TTSR semantics (MIT); see its `NOTICE`.
