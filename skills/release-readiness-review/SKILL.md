---
name: release-readiness-review
description: Use when the user asks for a release readiness review, release gate check, or GO/NO-GO summary for an issue or release.
---

# release-readiness-review

Use this skill to produce a release-readiness review grounded in live context and the deterministic gate.

## Tools

- `assemble-context` — fetch the permission-filtered Teamwork Graph bundle for the issue (goals, specs, dependency closure, repos/PRs, owners, decisions). Use the returned run id for later steps.
- `preflight-check` — evaluate the deterministic policy engine against the bundle and return `GO`, `CONDITIONAL_GO`, or `NO_GO` with itemised findings and typed recovery actions.
- `get-ledger` — read the append-only ledger for a run to report what was attempted, what wrote, what retried, and what was rolled back.

## Behaviour

- Start by assembling context; never guess missing context.
- Run pre-flight and report the band, score, and each finding with its evidence and recovery action.
- If the user asks about a previous run, fetch the ledger and summarise verdicts, writes, retries, compensations, and reversals.
- This skill is read-only: do not execute or roll back writes. If execution is requested, hand off to the `land-a-feature` flow.
