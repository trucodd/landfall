---
name: close-an-epic
description: Use when the user asks to close an epic, including when the epic still has open child issues or unresolved blockers.
---

# close-an-epic

Use this skill to assess whether an epic is safe to close and to handle rollback when a close-out run must be reversed.

## Tools

- `assemble-context` — fetch the permission-filtered Teamwork Graph bundle for the epic/issue context so blockers, linked specs, owners, and recent decisions are visible.
- `preflight-check` — run the deterministic gate. A `NO_GO` (open blockers, missing spec/criteria, permission/policy/budget failures) means the epic is not ready to close; surface the findings and recovery actions.
- `rollback-run` — execute the LIFO compensation stack for a completed run as a new, separately-ledgered run when a close-out execution must be reversed.

## Behaviour

- Assemble context first; do not close based on assumptions.
- Treat open child issues/blockers surfaced by pre-flight as hard stops and report them with evidence.
- Only recommend rollback when there is a specific completed run to reverse; identify the run id and confirm the reversal result from the ledger.
- This skill does not execute new writes; it reviews readiness and performs rollback only when explicitly requested.
