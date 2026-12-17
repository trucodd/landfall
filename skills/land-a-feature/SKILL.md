---
name: land-a-feature
description: Use when the user asks to land a feature, including when the request is vague or the plan is not yet drafted.
---

# land-a-feature

Use when the user asks to land a feature. This skill relies on the same-app tools:

- `assemble-context` â€” fetch the permission-filtered Teamwork Graph bundle and
  snapshot it to KVS. Use the returned run id for every later step.
- `preflight-check` â€” evaluate the plan against the deterministic policy engine.
  A NO_GO must be surfaced with its typed recovery actions, never overridden.
- `draft-criteria` - draft a deterministic, bundle-aware acceptance-criteria list (zero egress) for the human to review before `apply-criteria`.
- `get-plan` â€” build the six-write typed plan from the stored verdict and
  snapshot. Bitbucket steps are deferred to the companion app.
- `approve-plan` â€” sign the single-use, 15-minute approval. Only the requesting
  user may sign, and the signature is bound to this plan's scope.
- `execute-plan` â€” execute only after a valid approval. Without one, the runner
  records a WRITE_BLOCKED audit row and performs no writes.
- `export-ledger` â€” render the latest run's ledger as a Confluence evidence
  page (run summary, events, write diffs, rollback lineage and the
  CC7.2/CC8.1 mapping). Idempotent per run.

## Evidence export

When the user asks for the run's audit evidence, invoke `export-ledger`.
It creates a Confluence page from the run's ledger and is idempotent per
run: re-invoking returns the same page instead of creating a duplicate.

## Recovery

When pre-flight returns a NO_GO, surface the typed recovery actions and let a
human choose. Never auto-invoke these UPDATE tools:

- `record-decision` â€” after the user compares the conflicting ARIs, record the
  canonical source. Re-run pre-flight; SPEC_CONFLICT should be gone and an
  INFO finding should name the person who chose it.
- `apply-criteria` â€” draft criteria from the bundle first, let the human edit
  the wording, then write it to the issue. Re-run pre-flight to clear
  ACCEPTANCE_CRITERIA.
- `link-spec` â€” add the Confluence page id the user confirms, then re-run
  pre-flight to clear SPEC_MISSING.

The loop is: NO_GO â†’ propose â†’ human confirms â†’ recovery action â†’ re-run â†’ GO.

Never mutate product state from the read-only tools. Always show the verdict,
the plan diffs and the approval scope before executing.

