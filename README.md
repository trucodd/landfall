# Forge Hello World

This project contains a Forge app written in Javascript that displays `Hello World!` in a Jira command palette. 

See [developer.atlassian.com/platform/forge/](https://developer.atlassian.com/platform/forge) for documentation and tutorials explaining Forge.

## Requirements

See [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/) for instructions to get set up.

## Quick start

- Modify your app frontend by editing the `src/frontend/index.jsx` file.

- Build and deploy your app by running:
```
forge deploy
```

- Install your app in an Atlassian site by running:
```
forge install
```

- Develop your app by running `forge tunnel` to proxy invocations locally:
```
forge tunnel
```

### Notes
- Use the `forge deploy` command when you want to persist code changes.
- Use the `forge install` command when you want to install the app on a new site.
- Once the app is installed on a site, the site picks up the new app changes you deploy without needing to rerun the install command.

## Phase 2 - Forge SQL audit ledger

Phase 2 adds the durable ledger that later phases write to:

- `manifest.yml` declares a `sql` module (`landfall-ledger-db`, `engine: mysql`)
  and an hourly `scheduledTrigger` that applies schema migrations. Adding SQL
  to an already-installed app is a **major version upgrade**: admins must
  consent when the new version is installed, and Forge applies pending DDL on
  the next hourly migration run.
- `sql/ledger.sql` is the readable DDL source of truth. The same statements are
  registered as ordered, idempotent `migrationRunner` operations in
  `src/resolvers/ledger-schema.js`. They create `lf_runs`, `lf_ledger_events`,
  `lf_compensations` and their indexes.
- `src/resolvers/ledger.js` is the write path: `startRun`,
  `appendLedgerEvent`, `updateRun` and `getLedger`. Every value is bound as a
  SQL parameter, and each logical operation's outcome is cached in Forge KVS
  under an HMAC-SHA256 idempotency key, so a retry replays instead of
  double-writing.

### Verify P2-1 and P2-2

1. `forge lint`, then `forge deploy --non-interactive -e development`.
2. Upgrade the installed app (`forge install --non-interactive --upgrade ...`)
   and accept the major-version/admin-consent prompt.
3. Wait for the hourly migration run (or check the Developer Console schema
   viewer). The three tables and two indexes should exist.
4. Open the Landfall Mission Control panel on a Jira issue and click
   **Run ledger self-test** twice. The Developer Console logs show
   `replayed: false` then `replayed: true`.
5. In the schema viewer, `lf_runs` has one `lfl-synthetic-1` row and
   `lf_ledger_events` has exactly three rows for it. The second click did not
   add rows - that is the idempotency proof.

Dependencies `@forge/sql` and `@forge/kvs` were installed with npm. No new
scopes were needed: `storage:app` was already present, and there are still no
remotes or egress rules (zero egress).

## Phase 3 - Teamwork Graph context bundle and policy pre-check

Phase 3 makes `assemble-context` real. It registers a persisted Cypher query,
assembles a typed, permission-filtered bundle as the signed-in user, snapshots
it to KVS, and runs the tenant's data-security-policy pre-check [S30][S35][S60].

### P3-1 - Register the persisted query (one-time setup)

1. The query text is `src/context/landfall-dependency-closure.cypher`. It is
   never sent at runtime; only its `queryKey` is.
2. Open the [TWG Query Builder](https://teamwork-graph.atlassian.com/query-builder)
   (you must be a contributor on the Forge app), validate the query with a
   `userId` ARI parameter, and fix any relationship names the live schema
   rejects. Record the final names here. Alternatively submit it to
   `POST https://<site>.atlassian.net/gateway/api/twg/cypher-queries` with
   `appId` taken from `manifest.yml`, `name: landfall-dependency-closure`, the
   Cypher text, and `paramsSchema: [{ "name": "userId", "type": "ARI", "required": true }]`.
3. Copy the returned `queryKey` into app config:
   `forge variables set -e development TWG_QUERY_KEY <queryKey>`
4. Wait about a minute for propagation. `QUERY_NOT_FOUND` during that window
   is expected; the wrapper surfaces it as an unverified bundle finding.
5. **Redeploy after setting the variable.** Forge snapshots variable values at
   deploy time, so `forge variables set` alone is not picked up by an already
   deployed function. If you are testing under `forge tunnel`, set it locally
   instead with `$env:FORGE_USER_VAR_TWG_QUERY_KEY = '<queryKey>'` before
   starting the tunnel - `forge variables set` does not reach the local
   process. Without this, assembly reports `TWG_QUERY_KEY is not configured`
   and every section shows zero rows.

### P3-2 - Bundle assembly

`src/context/twg.js` calls `customQuery` through
`api.asUser().requestTeamworkGraph()` with operation name
`lfl_DependencyClosureQuery`, 25-row pages, a four-page cap, and ~300 ms pacing.
`src/context/bundle.js` merges the typed sections (blockers, specs, goals, PRs,
work item, user), snapshots them to KVS as `lf:bundle:<runId>`, and records
findings. The accountId is read from invocation context only; an empty result
with no errors is reported as **unverified**, never as "no matches". Selecting
only stable `id`/`__typename` fields avoids guessing object schemas; richer
fields will be added after confirming them in the GraphQL explorer.

### P3-3 - Data policy pre-check

`src/context/data-policies.js` queries Confluence
`/wiki/api/v2/data-policies/metadata` and `/spaces`, plus Jira
`/rest/api/3/data-policy` (and `/project`), falling back to the plural
`/data-policies` paths documented in the developer guide. The Jira guide and
the live REST API disagree on singular vs plural, so both are tried. Blocked
spaces/projects become a typed `DATA_POLICY` finding and Mission Control shows
a warning that results may be incomplete because of organisation policy.

### Verify

1. Register the query, set `TWG_QUERY_KEY`, wait for propagation, then deploy
   and install as in Phase 2. No new scopes were needed: the four
   `read:graph:*` scopes and the existing product read scopes were already in
   the manifest.
2. Open Mission Control on a Jira issue and click **Assemble context**. The
   panel lists row counts per section, cited source ARIs and the capture time.
3. If the graph reports `Permission checks are temporarily unavailable`, the
   wrapper retries transient errors three times with backoff (about 6 s in
   total). If it still fails, check `forge logs` for the TWG trace and retry
   after a short delay: this is a platform-side read failure, not an empty
   bundle.
4. Confirm rows reflect the calling user's permissions: a second user with
   less access should see fewer or no rows, and the panel should say the
   bundle is unverified rather than silently showing nothing.
5. If a data security policy blocks a space or project, the panel shows the
   policy warning and the log contains a `DATA_POLICY` finding.

## Phase 4 - Deterministic pre-flight and verdict comment

Phase 4 is the separation of powers. The model proposes a plan; a **pure**
TypeScript engine disposes. `src/preflight/engine.js` has no SDK, network or
clock calls, so every check can be unit-tested against a fixture [S73][S67].

- Hard gates: open dependency, missing spec, spec conflict, missing acceptance
  criteria, unverified Jira write permission, budget cap (10 writes / 3
  products), irreversible risk, organisation data-policy block and bundle
  loss. Each carries a typed recovery action where the spec defines one.
- Deductions: stale spec (-20), duplicate work (-20), elevated-risk writes
  (-10 each). Bands follow the spec: GO >= 85, CONDITIONAL GO 70-84, NO_GO on
  any hard gate or below 70. `planApproved` stays false until phase 5.
- `src/preflight/facts.js` is the I/O boundary: it reads the live issue,
  blocker statuses and `mypermissions` as the signed-in user. Unreadable facts
  become `UNVERIFIED` info findings and write permissions fail closed.
  Acceptance criteria come from the description unless `LANDFALL_AC_FIELD`
  names a custom field. Every product REST path is built with `route` from
  `@forge/api`, as Forge requires for both static and interpolated paths.
  Spec freshness is currently reported as unverified:
  the graph query returns spec ids but not `lastUpdatedAt`, and reading the
  page REST API would need an extra `read:page:confluence` scope. The engine's
  -20 stale-spec deduction is unit-tested and ready for that field.
- `preflight-check` is a GET action: it evaluates and stores the verdict under
  `lf:verdict:<runId>`. Posting it is a separate CREATE-verb action,
  `post-verdict`, which builds an ADF comment with itemised findings and typed
  recovery actions and is idempotent per run/band/score [S70][S73].

### Verify

1. `npm test` - 18 tests cover every hard gate, each deduction, the 85/70
   boundaries and hard-gate override. This is P4-1.
2. Deploy and open Mission Control on an issue. Click **Assemble context**,
   then **Run pre-flight**. The panel shows band, score, findings and recovery
   actions, and automatically posts the verdict comment to the issue (P4-2).
3. Click **Run pre-flight** again: the comment is not duplicated. Check the
   issue for a "Landfall pre-flight" heading with a findings list.
4. No new scopes were needed: the existing `write:jira-work` covers the
   comment and the graph/read scopes cover the facts. `preflight-check` stays
   GET, so automation rules cannot write to an issue through it.

## Phase 5 - Approval-gated bounded execution

Phase 5 turns the typed plan into writes that cannot run without a human.

- `src/exec/approval.js` builds an approval card with all six elements the spec
  requires (intent, actions, scope, risk, evidence, control). It is single-use,
  expires in 15 minutes, and its HMAC signature is bound to the requesting
  user's accountId from Forge context **and** to the plan scope [S31][S73].
- `approve-plan` signs the stored plan. `execute-plan` verifies the signature;
  with no valid signature it performs **no writes** but appends a `WRITE_BLOCKED`
  audit row (a NO_GO verdict produces `NO_GO_BLOCK`) [P5-1].
- `src/exec/saga.js` enforces the per-state allowlist from Section 5.3: only
  the `EXECUTING` state may invoke a write primitive, deferred steps are
  ledger-only bookkeeping in that state, and no state may mutate the plan
  after `COMPLETED`. It also registers each inverse in the ledger before the
  forward write, derives one HMAC idempotency key per logical step above the
  retry loop, replays stored outcomes instead of double-writing, and records
  every retriable 429/502/503/504 attempt with the same key [S36][S73].
- `src/exec/writes.js` re-checks the run state before dispatching each write
  primitive (defense in depth behind the saga allowlist). It implements the
  site-scoped writes: Jira field update, transition, execution-summary
  comment, and Confluence spec-section update with a version bump. The
  Confluence update uses the v2 API
  (`PUT /wiki/api/v2/pages/{id}` with `version.number = current + 1`)
  because the v1 content PUT has been removed (HTTP 410). The read prefers
  the v2 API (`GET /wiki/api/v2/pages/{id}?body-format=storage`) and falls
  back to the v1 content GET, which still works on some sites. Each uses
  `asUser()` + `route`.
- The full six-write plan includes Bitbucket branch and draft PR steps, but
  they are marked **deferred**: Forge forbids Bitbucket workspace scopes in a
  manifest that also has Jira/Confluence site scopes, so they belong in the
  separate companion app [S73]. They appear in the plan and ledger as
  `WRITE_DEFERRED`, not as silent omissions.

### Verify

1. `npm test` - 26 tests, including approval expiry, wrong user, consumption,
   scope tampering and the per-state allowlist.
2. Assemble context, run pre-flight, then click **Approve plan** and
   **Execute plan**. A plan executed without approval shows `AWAITING_APPROVAL`
   and a `WRITE_BLOCKED` row in `lf_ledger_events`.
3. Re-click **Execute plan**: stored outcomes replay (`REPLAY` rows), so no
   duplicate comments, field updates or page versions are created [P5-3].
4. To reproduce the demo's rate-limit beat, set
   `forge variables set -e development LANDFALL_FORCE_429_STEP update-page-section`,
   redeploy, and execute. The first Confluence attempt returns a simulated
   429; the saga retries with the same key and the ledger shows `RETRIED` with
   the attempt number and `WRITE_OK` afterwards [S65][P5-4]. Unset the variable
   and redeploy when finished.
5. No new scopes were added in Phase 5. If the spec page id is not present in
   the bundle, pass `pageId` to `get-plan` (or set the companion repo with
   `repo`); otherwise that step is reported as deferred.

## Phase 6 - Rollback and merge check

Phase 6 makes failed or unwanted execution reversible.

- `src/exec/inverses.js` implements the inverse primitives for the four
  site-scoped writes: restore Jira fields, revert a transition, delete the
  execution-summary comment, and restore the prior Confluence page version
  via the v1 "Restore content version" operation. Each call uses `asUser()` +
  `route`.
- `src/exec/rollback.js` (`rollback-run`) reads the original run's ledger,
  selects the `WRITE_OK` rows in reverse sequence order (LIFO), and applies
  the matching inverse for each step. It appends `ROLLED_BACK` rows to the
  **original** run's ledger and records `COMPENSATION` rows in a new
  rollback run (`<runId>-rb`) so the reversal is auditable without erasing
  history [S73].
- Mission Control exposes a **Rollback run** button; the dispatcher routes
  `rollback-run` to the saga.

### P6-2 (merge check) note

The blueprint's P6-2 is a Bitbucket custom merge check that blocks a PR
until pre-flight evidence is recorded. Bitbucket workspace scopes cannot be
mixed with Jira/Confluence site scopes in one manifest, so this check belongs
in the separate Bitbucket companion app (and requires a workspace admin to
enable Custom merge checks). It is intentionally not added to this manifest.

### Verify

1. Execute an approved plan (Phase 5) so the run has `WRITE_OK` rows.
2. Click **Rollback run** (or call `rollback-run` with the run id). The
   rollback creates a new run `<runId>-rb` with `COMPENSATION` rows, and the
   original run's ledger gains `ROLLED_BACK` rows in LIFO order.
3. Confirm the issue fields/transition/comment and the Confluence spec page
   are restored to their pre-run state.

## Phase 7 - Skills review and Mode B (documented only)

Phase 7 hardens the Rovo packaging without changing the zero-egress runtime.

- **P7-1 (skills):** three `rovo:skill` modules are declared in
  `manifest.yml` (`land-a-feature`, `release-readiness-review`,
  `close-an-epic`). Each has a `SKILL.md` under `skills/<name>/` with
  frontmatter `name`/`description`, is well under the 500-line body limit,
  and the skill name is <= 55 characters. `app.rovo` metadata is set (tag,
  description, keywords) as required for apps that define `rovo:skill`.
- **P7-2 (Mode B, not deployed):** Landfall ships as Mode A (in-product
  `rovo:agent` + actions + skills, zero egress). Mode B would host the agent
  brain remotely via `rovo:agentConnector`; it is **not** added to the
  submitted manifest so the zero-egress build is unchanged.

### Mode B manifest snippet (illustrative, not deployed)

```yaml
modules:
  rovo:agentConnector:
    - key: landfall-connector
      name: Landfall Connector
      description: Remote agent brain for Landfall (Mode B only).
      # endpoint/prompt/callback configuration per Forge agentConnector docs.
      # Requires a remote backend; adds egress and user-token handling.
permissions:
  scopes:
    - read:app-user-token   # Mode B only: pass user token to remote backend
```

### Mode B timeout envelope (documented)

| Surface | Limit |
|---|---:|
| Agent connector sync invocation | 55 s hard stop |
| Agent connector streaming | 900 s |
| Chat session | 30 min |
| Work item | 60 min |

The submitted build remains Mode A only: no `rovo:agentConnector` module, no
`read:app-user-token` scope, and no external egress.

## Phase 8 - Judge install/demo packaging (operational + helpers)

Phase 8 covers submission mechanics. Code changes are limited to judge/demo
helpers; production deploy/distribution and the video/write-up are operational.

- **P8-1 (production install link, operational):** deploy with
  `forge deploy -e production`, configure Distribution/Sharing, and do **not**
  select "Sharing within organization" (outside orgs cannot install). Share the
  production install link and any setup steps with judges. Not executed here.
- **P8-2 (seed/purge demo data):** Mission Control provides **Seed demo data**
  and **Purge demo data** buttons (dispatcher hooks `seed-demo-data` /
  `purge-demo-data`, not Rovo actions). Seed creates a clearly labelled Jira
  issue (`[Landfall Demo] ...`, label `landfall-demo-seed`) in the current
  project and stores its id in KVS; Purge deletes only the stored seeded
  issue(s) and clears the marker.
- **P8-3 (video/write-up, operational):** record a public <5 min demo video and
  a write-up mapping the technology requirement to modules. Not created here.

## Phase 9 / Wave 1 (P9-1, P9-2, P9-3, P9-6, P9-7)

Wave 1 activates the promises the earlier phases already described, without
touching the protected implementations or adding DDL/scopes.

- **P9-1:** `src/context/conflict.js` and `src/preflight/freshness.js` are pure
  helpers that feed the previously dormant `SPEC_CONFLICT` gate and `SPEC_STALE`
  deduction. `assembleBundle()` reads each linked page's Confluence v2
  `version.when` and a visible "Last reviewed" declaration through the existing
  `read:page:confluence` scope. No engine band math changed.
- **P9-2:** **Seed demo data** now creates the main issue, an open blocker with
  a `Blocks` issue link, a stale spec page, a newer ADR-014 page and two remote
  links. **Purge demo data** deletes the issues and remote links.
  **Honest fallback:** Confluence page *deletion* would require the new
  `delete:page:confluence` scope and an admin re-consent prompt, so pages are
  instead overwritten with a visible "Purged by Landfall demo" note. No new
  scope was added. Page creation uses v2 `POST /wiki/api/v2/pages` (the v1
  `POST /wiki/rest/api/content` endpoint returns 410 Gone). Its numeric
  `spaceId` comes from `LANDFALL_DEMO_SPACE_ID` when set, otherwise from a
  `GET /wiki/api/v2/pages?limit=25` read using the existing page scope,
  preferring a `current` page that has a `spaceId`; every distinct candidate
  and its source page id are logged. If the first space rejects creation with
  404 "Could not create content with type page", seed tries the next candidate
  before failing with an actionable message. Because purge overwrites rather
  than deletes pages, titles include the main issue key
  (`[Landfall Demo · <issue key>] ...`), so re-seeding never collides with a
  previous run's title in the same space. Remote links use the page URL from
  the v2 create response (`_links.base` + `_links.webui`), falling back to
  `LANDFALL_DEMO_CONFLUENCE_BASE_URL`; Jira rejects a relative `object.url`,
  so the payload always carries a full `https://...` url and a non-empty
  title, and only POSTs that return `res.ok` count as created links.
  Non-OK create/link responses include the error body (first 200 chars) in
  the UI status and app logs. Set
  `LANDFALL_DEMO_SPACE_KEY` only to adjust the remote-link URL when the space
  key differs from the Jira project key.
- **P9-3:** three human-consented UPDATE actions — `record-decision`,
  `apply-criteria`, `link-spec` — implement the typed recovery kinds. Each
  stores an `lf:` KVS record, appends a specific ledger event and is idempotent
  per issue. A recorded canonical ARI clears the conflict on the next bundle
  and is reported as an auditable INFO finding.
- **P9-6:** after execution, `src/exec/verify.js` re-reads the issue labels,
  status and page version and appends `VERIFY` rows. The run moves to
  `COMPLETED` only when all checks pass; a mismatch stays `VERIFYING` with an
  escalation row.
- **P9-7:** `lf_compensations` is now written: the saga registers `PENDING`
  rows before each forward write and rollback flips them to `APPLIED`/`SKIPPED`
  in LIFO order. DDL is unchanged.

Verification: `npm test` (68 tests), `npm run lint` and `forge lint` all pass.

## Support

See [Get help](https://developer.atlassian.com/platform/forge/get-help/) for how to get help and provide feedback.

## P9-8 / P9-9 / P10-B notes (Wave 3)

- Kill switch (P9-8): LANDFALL_HALT=1 env or Mission Control Halt toggle (KVS lf:halt:<installationId>) refuses execution before any product write and records a HALTED ledger event; ledger state preserved.
- SoD/rubber-stamp (P9-8): default REQUESTER_ONLY (solo testers/judges not hard-blocked). LANDFALL_APPROVAL_POLICY=INDEPENDENT makes self-approval a hard block. Signals recorded as APPROVAL_SIGNALS and surfaced via deductions (SELF_APPROVAL / RUBBER_STAMP).
- Plan-freeze TOCTOU (10.1): approval scope carries SHA-256 planHash of canonical plan.writes; execution refuses with PLAN_TAMPERED on mismatch.
- Draft criteria (P9-9): draft-criteria (GET) returns a deterministic bundle-aware criteria draft (zero egress).
- MCP forward path (P10-B): this Forge CLI version rejected Preview rovo:mcp schema (description/tool-ref mismatch); block removed to keep deploy green. Re-add when supported:
