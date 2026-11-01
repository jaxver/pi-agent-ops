# pi-engineering-skills

Two agent skills for [pi](https://pi.dev) (they follow the `SKILL.md` format, so other harnesses that read it can use them too).

| Skill | Use |
| --- | --- |
| `critical-audit` | Audit code, specs, plans or designs for concrete logic faults and downstream failures **before** changing anything. Every finding needs a plausible "then what?" failure chain; speculative concerns are separated from confirmed defects. Ends by asking which fixes to implement. |
| `ci-triage` | Work through open GitHub issues that CI automation escalated for a human decision: list them, show the evidence, propose 1-3 fix options, implement the one the user picks. |

`ci-triage` assumes a labelling convention: `ci-failure:needs-input` (a human decision is needed) and `ci-failure:safe` (an automated sweep may fix it). The labels are produced by CI automation that is not part of this package. Without it, the skill still works as a triage routine over any issues you label that way; adjust the label names in `skills/ci-triage/SKILL.md` to match your repository.

**Status:** used by the author; not published to npm.
