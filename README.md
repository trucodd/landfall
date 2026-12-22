# Landfall

**A governed Rovo delivery agent for Jira, Confluence and Bitbucket.**

Landfall turns a Jira issue into a governed delivery run: assemble Teamwork Graph context, run a deterministic pre-flight gate, let a human resolve conflicts and approve the exact plan, execute reversible writes across Jira, Confluence and Bitbucket, then export the evidence or undo the run in LIFO order.

Codegeist 2026 submission: **Apps for Software Teams**, **Best Agents**, **Best app with Atlassian MCP**.

| Submission link | URL |
|---|---|
| Landfall production install | https://developer.atlassian.com/console/install/a85a52f8-567d-4d1f-9b30-55c1ef8abf21?signature=AYABeH9pAUzuFeRZTtFDz3JyTfkAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB337cKxFRax3w2GJflUU3IwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDE1QzpZzlu%2BZiawB7wIBEIA7RdzUyP5APddVj7tOv72VwWyB7c12diJPPQ6X8AuL6S7qZBeN3wR1AME40SmyD0eVbm%2FlDkDyGk3SalkAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHVNWBuT7EU2eSCKvT6OVPrAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMOCwMSHsHaBs%2BNFhxAgEQgDuk7I88jrIvCFdGSSzyE6KtEPskQ89G04BFmLqMAMwNi5CD2CnkfDTTp5KO8JqfqYVwkD053CzjHn6JkgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAVggQ%2BA9EvU6OO6MdH3sZ8QAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAw9Gb91Ma7j7eirM%2BwCARCAOwj0DN2LYmtbLjBBJuF%2F0hEOUlcmPtDQXcKu8a148TEXtZren%2F2WzKA6GtI%2FWw7YoqvCLhfrVGoNBP3lAgAAAAAMAAAQAAAAAAAAAAAAAAAAADFv%2BEQyx4%2Fgez6PDh1zNhD%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIjmc3njfoDDq5WzRognWRjVHP4zeAOQXD5Gp05q2hQYOQfyw1lmRALPJ2c44C69cbrvQhWAQ%2FNUcyCHaQnWf%2FBFYc%3D&product=confluence&product=jira |
| Bitbucket companion install | https://developer.atlassian.com/console/install/03e90faf-33a9-4bb8-b418-40bbe190b936?signature=AYABeMRo0KfcgcoCblpBaVC8c9sAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBLGVfiKe%2BFPl5pYgD2An%2BnQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAdp%2BNc0tlDPRHKV3QIBEIA76PBCNdaUFfTfahwcaifK4%2BY7ZtNBcjQvYxZfKvPHvRZuH%2FW799mv6lH5exzrjER37yDuOnZIa6adPHoAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHTLf5IPpngHz64%2BCDsVVBiAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMe%2BArTHs4nXp7pW4AAgEQgDu94RUbD9MD%2FWm3rht%2Fq969eDa24rhp2MsatQ7%2F5Bh5zZ44pSWE%2F7JxmbTVaCfjcys4K1%2Fo3%2BZlIZWySgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAfxySNZQB7e0ouTspIQWZJ8AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy%2FaesQO6qAMyMx39ACARCAOyTRKCKJ5g858NwSd%2BuK60rxcYq0u%2BdQwqAfiXgDGe4FT8foFZkYhq3tyWFplEYULsrosc7yiieVG2XjAgAAAAAMAAAQAAAAAAAAAAAAAAAAAC9rHTN64cBD9iyTdTL9Adn%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADI2GMC5X00m5i3a6dVIciAzF4BwHTRf7MPXin0BOr8l6fGDEcdB0bEYKJCk4i47TaToO4P1hKGr4L5WSLpHys%2FkZqg%3D&product=bitbucket |
| Demo video | https://drive.google.com/file/d/1lUheBHr3CANif2r1M8JCw4w6u_VrGsSY/view?usp=sharing |

Companion repo: https://github.com/trucodd/landfall-bitbucket

## Positioning: Mode A (submitted build)

Landfall is a **governed Rovo delivery agent**. It ships in **Mode A**: the Rovo agent, actions, skills and MCP tools are declared in this Forge app, and there is no external AI backend. The deterministic gate, the audit ledger and every product write execute inside Forge; Rovo provides the conversational surface.

Mode A is the submitted build because:

- There is no external AI egress. The only `external.fetch` call is the HMAC-SHA256 request to the companion Bitbucket Forge app.
- The gate is a pure function: a model may propose a plan, but code decides `GO` / `CONDITIONAL GO` / `STOP`.
- The ledger and writes are Forge-native, so execution and reversal are auditable and every write maps to a pre-registered inverse.

**Future / Marketplace-scale.** Mode B (`rovo:agentConnector`) would host the agent brain remotely. It is not deployed in this submission: the manifest has no `rovo:agentConnector` module and no `read:app-user-token` scope, so the zero-external-AI-egress build is unchanged.

## Core workflow (5 stages, all live)

### 1. Context and deterministic pre-flight

- `assemble-context` (GET) builds the context bundle from the persisted Teamwork Graph query, runs the data-policy pre-check, falls back to Jira remote links when the graph returns no specs, and - when the Bitbucket companion is connected - adds a bounded Bitbucket summary (default branch, branch names, open pull requests) through the signed bridge. Bitbucket context is optional: a failed read is an `INFO` finding marked unverified, never a blocked run.
- `preflight-check` (GET) runs the pure engine in `src/preflight/engine.js`: no SDK, network or clock access. Hard gates cover blocked dependencies, missing spec, spec conflict, missing acceptance criteria, unverified Jira write permission, the 10-write / 3-product budget, irreversible risk, organisation data-policy blocks and context loss.
- Bands: `GO` at 85+, `CONDITIONAL GO` at 70-84, and `STOP` below 70 or on any hard gate. `STOP` is the UI label for the engine's `NO_GO` band.
- Deductions are itemised with evidence (for example, a stale spec is -20 and each elevated-risk write is -10).
- `preflight-check` never mutates product state. Posting the verdict is a separate CREATE action, `post-verdict`, which builds an ADF comment with findings and typed recovery actions and is idempotent per run/band/score.

### 2. Human resolution and blast radius

- A spec/ADR disagreement raises the `SPEC_CONFLICT` hard gate. Landfall **never auto-picks a winner**: the Safety check tab renders one `Use …` button per conflicting source (for example, `Use Payouts v2 Integration Spec`), and `record-decision` stores the human's choice under `lf:canonical:<issueKey>` with the choosing account and timestamp. The choice is ledgered as `CANONICAL_SET`, clears the gate on the next bundle, and is reported as an auditable INFO finding.
- Other typed recovery paths are live: `draft-criteria` (GET, deterministic draft) feeds `apply-criteria` (UPDATE), and `link-spec` (UPDATE) adds a Confluence remote link. All are idempotent and require human consent.
- Blast radius is summarised as `LOW` / `MEDIUM` / `HIGH` from the bundle's blockers, specs and goals (`HIGH` at four combined items or any goal). It is shown in Safety check and carried into the approval decision.
- Approval policy defaults to `REQUESTER_ONLY`. The opt-in `escalateHighBlastRadius` setting defaults to `false`; when enabled and the blast radius is `HIGH`, the effective policy becomes `INDEPENDENT`.

### 3. Single-use signed approval

- `approve-plan` (UPDATE) builds the six-element approval card: intent, actions, scope, risk, evidence and control. The scope contains the targets, products and a SHA-256 `planHash` of the canonical writes.
- The approval is HMAC-signed, bound to the requesting account from Forge context, expires after 15 minutes, and has one use. It is consumed before the first forward write.
- `execute-plan` refuses without a valid signature and appends an audit row (`WRITE_BLOCKED`); a `NO_GO` verdict produces `NO_GO_BLOCK`. A plan changed after signing is refused as `PLAN_TAMPERED`.

### 4. Cross-product execution and verification

- The plan has six reversible cross-product writes spanning Jira, Confluence and Bitbucket: three Jira writes (labels, transition, execution-summary comment), one Confluence section update with a version bump, and two Bitbucket writes (branch, draft PR).
- Bitbucket steps execute through the signed companion bridge when an administrator has configured it. Otherwise they are explicitly ledgered as `WRITE_DEFERRED`, never silently omitted.
- The saga enforces a per-state write allowlist, registers the inverse in the ledger before each forward write, derives one HMAC idempotency key per logical step, retries 429/502/503/504 with the same key, and replays stored outcomes instead of double-writing.
- `lf_compensations` rows start `PENDING` and become `APPLIED` or `SKIPPED` as the undo stack unwinds.
- Post-execution verification re-reads issue labels, status and page version, appends `VERIFY` rows, and moves the run to `COMPLETED` only when every check passes. A mismatch stays `VERIFYING` with an escalation row.

### 5. Evidence, ledger integrity and LIFO undo

- The audit ledger is Forge SQL (`lf_runs`, `lf_ledger_events`, `lf_compensations`) with a **zero-DDL SHA-256 hash chain**: `prevHash` / `eventHash` travel inside the existing JSON `payload` column, so the chain needs no schema change.
- `Verify integrity` (`verify-ledger-integrity`, read-only) replays the run in order and reports `verified`, the root hash and the chained/legacy split. Rows written with the opt-in stamp carry both hashes and are fully verified; legacy rows are chained deterministically and counted as legacy, not claimed as stamped proof. The built-in ledger self-test writes a fully stamped run.
- `export-ledger` creates a Confluence evidence page with the run summary, event rows, write diffs, rollback lineage, the SOC 2 CC7.2/CC8.1 mapping, and a Cryptographic Integrity block containing the root hash. The page URL is persisted with the idempotency record, so a replay renders the same clickable link. Export is idempotent per run.
- `rollback-run` executes the compensation stack in LIFO order as a new `<runId>-rb` run. The original ledger gains `ROLLED_BACK` rows; the rollback run keeps `COMPENSATION` rows; history is never erased.
- Mission Control exposes `Undo all N changes` and a side-by-side Undo Lineage viewer (`View rollback lineage`; columns Applied / Reversed / Status). Double-undo protection disables the undo action once every applied step is reversed, and rollback selection is de-duplicated by step sequence so a retry cannot re-run successful inverses.

## Architecture

| Module | Key | Purpose |
|---|---|---|
| `rovo:agent` | `landfall-orchestrator` | Rovo agent prompt plus 13 actions and 3 skills |
| `rovo:mcp` | `landfall-mcp` | MCP endpoint definition exposing 8 actions as tools |
| `action` | 13 actions | Typed GET / CREATE / UPDATE operations (`assemble-context` through `draft-criteria`) |
| `rovo:skill` | `land-a-feature`, `release-readiness-review`, `close-an-epic` | Rovo skills with declared tool dependencies |
| `jira:issuePanel` | `landfall-mission-control` | Mission Control: Safety check, Preview & approve, Timeline & Undo, Admin & Demo |
| `jira:adminPage` | `landfall-admin-page` | Landfall Settings: Bitbucket companion connection |
| `confluence:contentAction` | `landfall-spec-sync` | Spec Sync: export the latest ledger or pre-flight linked issues |
| `sql` + `scheduledTrigger` | `landfall-ledger-db` | Ledger database; hourly migration convergence |
| `function` | `landfall-dispatch`, `landfall-ledger-schema` | Shared dispatcher and schema migration entry point |

## Security and setup

### Egress

`external.fetch.backend` is limited to:

- `*.webtrigger.atlassian.app`
- `*.hello.atlassian-dev.net`

These hosts are used only for HMAC-SHA256 calls to the companion Bitbucket Forge app's webtrigger. There is no external AI backend, no model API call, and no other external host in the code.

The bridge signs the exact JSON body with HMAC-SHA256 and sends the bare hex digest in `x-landfall-signature`. The companion verifies it with `crypto.timingSafeEqual`; a `sha256=` prefix would be rejected.

### Zero-CLI setup

Bitbucket writes live in a separate Forge app (`landfall-bitbucket`): Bitbucket workspace scopes cannot be mixed with Jira/Confluence site scopes in one manifest.

1. **Bitbucket side:** open `Workspace Settings → Forge Apps → Landfall Bridge` (`bitbucket:workspaceSettingsMenuPage`). Copy the web trigger URL and generate or rotate the shared secret. The secret is shown once.
2. **Jira side:** open `Settings → Apps → Landfall Settings` (`jira:adminPage`). Paste the webtrigger URL, the `workspace/repo` identifier and the shared secret, then save.
3. Both sides use encrypted Forge KVS (`kvs.setSecret`). The Jira page never returns the stored secret; a blank field means "keep the existing secret". On the Jira side, every admin action re-checks the `ADMINISTER` permission with a live `asUser()` read before touching configuration.
4. A CLI-configured `LANDFALL_BRIDGE_SECRET` environment variable is still honoured by the companion as a fallback.

### Admin & Demo controls

The Mission Control `Admin & Demo` tab keeps these site-wide controls reachable for evaluation:

- **Emergency Kill Switch:** KVS flag `lf:halt:<installationId>` (plus `LANDFALL_HALT`). Execution is refused before any product write and a `HALTED` ledger row is written; ledger state is preserved.
- **Approval Controls:** `REQUESTER_ONLY` by default, with `escalateHighBlastRadius: false` by default. Flipping the toggle stores the opt-in immediately.
- **Sandbox Demo & Diagnostics:** `Seed demo data`, `Purge demo data`, ledger self-test and trust level.

This placement is for evaluation. In a production Marketplace deployment, site-wide controls belong exclusively in `jira:adminPage`; the issue panel is a per-issue surface.

## Teamwork Graph and MCP

### Teamwork Graph

- The saved query lives at `src/context/landfall-dependency-closure.cypher`. It is registered once in the TWG Query Builder; at runtime Landfall sends only `TWG_QUERY_KEY` and the parameter, never the Cypher text.
- `userId` is passed as an ARI: `ari:cloud:identity::user/{accountId}`. The account id comes from invocation context, never from caller input.
- Reads use `asUser().requestTeamworkGraph()`, 25-row pages, a four-page cap and ~300 ms pacing, with bounded retries for transient permission errors and rate limits.
- When the graph returns no specs, `src/context/bundle.js` falls back to Jira remote links and enriches each spec with its Confluence version timestamp, labels and authority class.
- `LANDFALL_DEMO_SPACE_ID` is optional. When unset, `resolveSpaceIds()` auto-detects candidate space ids from the first 25 Confluence pages and tries the next candidate on a retryable 404; set it to override.

### MCP

The `rovo:mcp` module (`landfall-mcp`) exposes these actions as MCP tools: `assemble-context`, `preflight-check`, `get-plan`, `approve-plan`, `execute-plan`, `rollback-run`, `get-ledger`, `export-ledger`. There is no separate MCP server in this repository; the module is the endpoint definition.

## Verification

Current checkout:

| Check | Result |
|---|---|
| `npm test` on `landfall` | **180/180** tests passing |
| `npm test` on `landfall-bitbucket` | **37/37** tests passing |
| `npm run lint` on `landfall` | Clean |
| `forge lint` on both apps | No issues found |
| SQL DDL | Only `v001`-`v005` (three tables, two indexes); later features are zero-DDL |

The ledger schema is exactly the five ordered migrations in `src/resolvers/ledger-schema.js` / `sql/ledger.sql`: `lf_runs`, `lf_ledger_events`, `lf_compensations`, and the two run indexes.

## Known boundaries

- Bitbucket writes require the companion app to be configured; otherwise the two steps stay `WRITE_DEFERRED` in the plan and ledger.
- `Purge demo data` does not delete Confluence pages. Page deletion would require the `delete:page:confluence` scope, so purge removes issues and remote links and overwrites seeded page bodies with a visible "Purged by Landfall demo" note.
- Spec freshness depends on a Confluence version timestamp or a declared "Last reviewed" date in the page body. When neither is readable, freshness is reported as unverified rather than guessed.

## Roadmap

- **Semantic Replay Guard (ACRFence)** - planned future work; not implemented in this build.
