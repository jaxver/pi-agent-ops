# pi-compaction-router

Choose how [pi](https://pi.dev) compacts a session, per model. At every compaction the router walks an ordered list of **routes**; the first one that matches takes the compaction, and every route that did not match is recorded with its reason (`/compaction-status`).

**Status:** used daily by the author; not published to npm. The routing, the registry and the sidecar lifecycle are covered by tests; the Bun sidecar was run once end to end on a small payload (see Verification).

## Routes

| Route | Matches | What it does |
| --- | --- | --- |
| `vcc` | `/compact-with vcc`, or `customInstructions` starting with the [pi-vcc](https://www.npmjs.com/package/@sting8k/pi-vcc) marker `__pi_vcc__` | Keeps every other route out of the way so pi-vcc owns the compaction. |
| `defer` | Models matching a rule in your settings | Does nothing and records who owns compaction (native, pi-cc-compact, pi-codex-conversion...). |
| `snapcompact` | Vision-capable models, when the sidecar is set up | Builds an image-frame archive of the compacted history ([@oh-my-pi/snapcompact](https://www.npmjs.com/package/@oh-my-pi/snapcompact)) and re-attaches it to every request. Does not claim the compaction entry. |
| *your own* | whatever you register | See "Writing a route". |

Default order: `vcc`, `defer`, `snapcompact`. If nothing matches, the router does nothing and the compaction stays with whichever other extension owns it.

## Configuration

`<agent-dir>/settings.json`:

```json
{
  "compactionRouter": {
    "order": ["vcc", "defer", "snapcompact"],
    "defer": [
      { "provider": "anthropic", "owner": "native compaction / pi-cc-compact" },
      { "provider": "openai-codex", "owner": "pi-codex-conversion" },
      { "provider": "local-*", "model": "glm-*", "owner": "local prefix-cache compaction" }
    ]
  }
}
```

`provider` and `model` accept `*` and `?` globs; a rule needs an `owner` and at least one of them. Invalid entries are ignored. The file is read at every compaction.

Why defer anthropic and codex in the author's setup: re-attaching a stale archive to a thread whose summary is owned by another compactor re-added old context on every request. Defer rules are how you opt such providers out. The router ships with no rules.

## Commands

- `/compaction-status` — order, registered routes, model, context usage, and the last compaction's route and skips.
- `/compact-with <route> [keep:N] [follow-up]` — compact now and force one route for that compaction only. For `vcc` the pi-vcc marker (and `keep:N`) is passed through.
- `/compact-vcc` — alias for `/compact-with vcc`.

## The `snapcompact` route

The snapcompact route only attaches its archive when the compaction that lands was written by pi-vcc (`details.compactor === "pi-vcc"`). If another compactor lands, the archive is deleted. It needs [Bun](https://bun.sh) and the library installed once:

```bash
cd packages/pi-compaction-router/runner && bun install
```

The route skips itself with a precise reason (`runner missing`, `bun not found`, `run "bun install" in ...`) until that is done. Environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_SNAPCOMPACT_RUNNER_DIR` | `runner/` in this package | Directory containing `run-snapcompact.ts` and its `node_modules`. |
| `BUN` | `~/.bun/bin/bun`, `/usr/bin/bun`, `/usr/local/bin/bun` | Path to Bun. |
| `PI_SNAPCOMPACT_MAX_IMAGES` | `40` | Image cap per request (local models reject requests above their limit). |
| `PI_SNAPCOMPACT_MAX_HISTORY_TOKENS` | `24000` | Token budget for re-injected archive text. |
| `PI_SNAPCOMPACT_MAX_FRAME_BYTES` | `9000000` | Byte budget for re-injected frames. |

Archives are written beside the session file (`<session>.snapcompact/`, mode 0700/0600) and cleaned up when the compaction fails or another compactor wins.

## Writing a route

A route is a plain object. Register it from any extension:

```ts
const registry = (globalThis as any)[Symbol.for("pi-compaction-router:registry")];
registry?.register({
  name: "my-route",
  match: ({ model, event }) => model?.provider === "local" ? true : { skip: "only for local models" },
  run: async ({ model, event }, { pi, piCtx }) => ({
    claim: undefined,         // return a pi compaction result here to own the entry
    label: "my-route",        // shown as the route in /compaction-status
    details: { anything: 1 }, // merged into the status record
  }),
  register: (pi) => { /* optional: attach extra hooks once */ },
});
```

then add `"my-route"` to `compactionRouter.order`. `match` returning anything other than `true` is a skip; a `{ skip: "reason" }` object supplies the reason. A route that throws in `match` is skipped; one that throws in `run` is recorded as a failure and compaction proceeds with whatever else owns it. Load order matters: the router must be loaded before your extension registers.

## Verification

- `npm run test:compaction-router` (from the repository root): the routing core, the registry, the sidecar lifecycle (archive written, marker appended only after pi-vcc, removed otherwise, removed after a failure), the context hook (injects for vision models only, not when superseded) and the commands, against a fake pi. No Bun needed.
- Real sidecar: `bun install` in `runner/` pulled `@oh-my-pi/snapcompact` 18.15.0; a `compact` call on a two-message payload returned a valid archive, and a `history` call returned its blocks. That payload was too small to produce image frames, so frame rendering was not exercised here.
- Not verified in this repository: a live pi session compacting with pi-vcc and the snapcompact route together.

## Licence

MIT. See `NOTICE` for how this relates to OMP's snapcompact and pi-vcc (neither is bundled).
