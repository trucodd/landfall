---
name: land-a-feature
description: Use when the user asks to land a feature, including when the request is vague or the plan is not yet drafted.
---

# land-a-feature

Use when the user asks to land a feature. This skill relies on the same-app tools:

- `assemble-context` — fetch the permission-filtered Teamwork Graph bundle and
  snapshot it to KVS. Use the returned run id for every later step.
- `preflight-check` — evaluate the plan against the deterministic policy engine.
  A NO_GO must be surfaced with its typed recovery actions, never overridden.
- `get-plan` — build the six-write typed plan from the stored verdict and
  snapshot. Bitbucket steps are deferred to the companion app.
- `approve-plan` — sign the single-use, 15-minute approval. Only the requesting
  user may sign, and the signature is bound to this plan's scope.
- `execute-plan` — execute only after a valid approval. Without one, the runner
  records a WRITE_BLOCKED audit row and performs no writes.

Never mutate product state from the read-only tools. Always show the verdict,
the plan diffs and the approval scope before executing.
