---
name: critical-audit
description: Critically audit code, specifications, plans, or designs for concrete logic faults and downstream failures before any changes are made. Use when the user asks to stress-test correctness, assumptions, contradictions, edge cases, failure modes, or overengineering and wants evidence-backed fixes rather than speculative concerns.
---

# Critical Audit

Audit the supplied target before editing it.

Check for faulty logic, hidden assumptions, contradictions, blind spots, edge cases, realistic failure modes, and overengineering. For every candidate issue, ask **“then what?”** until it reaches a concrete downstream user, data, operational, or maintenance consequence.

Only report an issue when the failure scenario is plausible and supported by available evidence. Distinguish:

- confirmed defects or contract gaps;
- bounded risks that depend on an explicitly named condition;
- speculative concerns that should not drive changes.

Prefer leaving correct code and decisions unchanged. Do not treat implementation effort alone as a defect, invent hypothetical scale requirements, or recommend abstractions without a demonstrated failure they prevent.

For each confirmed problem, present:

1. the faulty logic or contradiction and its evidence;
2. the “then what?” failure chain;
3. the resulting impact;
4. the smallest recommended solution;
5. a focused way to verify the fix when useful.

Do not make changes during the audit. End by asking which confirmed fixes the user wants implemented.
