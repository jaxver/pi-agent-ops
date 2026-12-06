# pi-ttsr

**Time-Traveling Stream Rules** for the [pi](https://pi.dev) coding agent. Rules are regexes kept on disk. While the model streams, a matching rule aborts the generation and injects the rule text so the model retries with the rule in view. Tool-call rules block a call before it runs. Nothing is added to the system prompt, so rules cost no context until they fire.

The semantics follow the TTSR feature of [Oh My Pi](https://github.com/can1357/oh-my-pi) (MIT). This is an independent reimplementation for pi. See `NOTICE`.

**Status:** used daily by the author; not published to npm.

## Rules

Put one Markdown file per rule in `<agent-dir>/ttsr-rules/` (`~/.pi/agent/ttsr-rules/` by default, or `$PI_CODING_AGENT_DIR/ttsr-rules/`).

```markdown
---
name: no-force-push
condition: "git push .*--force"
scope: tool:bash
---
Never force-push. Push normally, or ask the user first.
```

| Frontmatter | Meaning |
| --- | --- |
| `condition` | JavaScript regex source. Required. A rule with no or an invalid condition is skipped (invalid ones log an error). |
| `name` | Rule name. Defaults to the file name. |
| `scope` | `text` (default), `thinking`, `tool` (any tool), `tool:<name>`, or a comma-separated list. Tool scopes match the joined string values of the call arguments. |
| `interruptMode` | `always` or `never`. `never` lets the call or message finish and sends the rule text as a post-hoc reminder. Overrides the global setting. |
| `globs` | Comma- or space-separated path globs; limits the rule to calls whose arguments mention a matching path. |
| `requiresPath` | Comma- or space-separated relative paths. The rule only fires if at least one exists in the session directory or an ancestor. |

The body after the frontmatter is what the model is shown when the rule fires.

## Settings

Read from `<agent-dir>/settings.json` under `ttsr`:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turn the extension off. |
| `interruptMode` | `always` | `always` aborts the stream; `never` only warns. |
| `contextMode` | `discard` | `discard` drops the aborted partial output; `keep` keeps it. |
| `repeatMode` | `once` | `once` per session, or `after-gap`. |
| `repeatGap` | `10` | Turns before a rule may fire again in `after-gap` mode. |
| `disabledRules` | `[]` | Rule names to skip. |
| `toolResultMaxBytes` | `0` (off) | Cap tool results sent to the model; the tail is kept for `bash` and the full output is written to a private temp file. |
| `contextResultTools` | `bash, read, grep, find, ls` | Tools the cap applies to. |

`/ttsr-status` lists the loaded rules and which have fired.

Not ported from Oh My Pi: `astCondition`, the built-in rules, and `mdc`-specific frontmatter fields.

## Tests

From the repository root: `npm run test:ttsr`. The tests run without a pi install.
