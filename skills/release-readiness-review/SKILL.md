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
- `record-decision` — available only if the user explicitly asks to resolve a
  reported SPEC_CONFLICT. Propose the two ARIs first; never invoke automatically.
- `apply-criteria` — available only if the user asks to fix a missing
  ACCEPTANCE_CRITERIA finding and has reviewed the exact wording.
- `link-spec` — available only if the user supplies a Confluence page id to
  resolve SPEC_MISSING.
- `export-ledger` — render the run's ledger as a Confluence evidence page
  (run summary, events, write diffs, rollback lineage and the
  CC7.2/CC8.1 mapping). Idempotent per run.

## Evidence export

If the user asks for audit evidence for a run, invoke `export-ledger`.
It creates a Confluence page from the run's ledger and is idempotent per
run: re-invoking returns the same page instead of creating a duplicate.
This skill stays read-only unless the user explicitly asks for the evidence
page.

## Recovery

This skill stays read-only by default. If the user asks to resolve a finding,
explain the typed recovery option and hand off to the `land-a-feature` flow;
invoke a recovery tool only after the human has explicitly chosen the source,
criteria or page id. Each action is ledgered and visible in the next ledger read.

## Behaviour

- Start by assembling context; never guess missing context.
- Run pre-flight and report the band, score, and each finding with its evidence and recovery action.
- If the user asks about a previous run, fetch the ledger and summarise verdicts, writes, retries, compensations, and reversals.
- This skill is read-only: do not execute or roll back writes. If execution is requested, hand off to the `land-a-feature` flow.
