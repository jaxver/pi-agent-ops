---
name: ci-triage
description: Work through open GitHub issues that CI automation escalated for a human decision - list them, show evidence, propose fix options, and implement the one the user picks. Use when the user says "ci triage", "go through CI failures", or asks what CI issues need input.
---

# CI Triage

Issues labelled `ci-failure:needs-input` were diagnosed by an automated CI doctor or failure sweep and escalated because the fix changes product behavior or has several reasonable options. They are assigned to the user. The label names are a convention; if the repository uses different ones, use those.

## Workflow

1. List: `gh issue list --label ci-failure:needs-input --state open --json number,title,createdAt`. Oldest first.
2. For each issue: read the body and comments (`gh issue view N --comments`). Open the linked source run only if the evidence is thin (`gh run view <id> --log-failed`).
3. Before proposing a fix, read the rules that apply to the touched area: `AGENTS.md` or `CONTRIBUTING.md`, the ADR index if the repository has one, and any domain or contract documents the issue links to.
4. Present 1-3 options with the tradeoff and a recommendation. Ask the user to choose; do not pick for them when behavior changes.
5. Implement test-first on a branch, run the narrowest relevant tests, open a PR with `Fixes #N`.
6. If the user decides it is safe and mechanical, relabel to `ci-failure:safe` so an automated sweep can pick it up; if it is not worth fixing, close with a comment.

## Rules

- Never weaken or delete tests to turn a failure green.
- When a contract is defined in more than one place (for example a backend model and a client model), change all of them in the same PR.
