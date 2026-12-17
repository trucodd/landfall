-- Landfall append-only audit ledger schema (Phase 2) [S37][S73].
--
-- Every statement in this file is also declared in src/resolvers/ledger-schema.js
-- as an ordered migrationRunner operation. Keep the two in sync: this file is
-- the human-readable DDL source of truth for reviewers and for the Developer
-- Console schema viewer, while the JS file is what Forge SQL actually executes.
--
-- Design constraints the DDL respects:
--   * Forge SQL allows exactly one statement per call, so each object gets its
--     own migration operation (no multi-statement batches here).
--   * DDL is idempotent (IF NOT EXISTS) because migrationRunner re-runs
--     pending and failed operations after deploy [S37].
--   * Forge SQL isolates each installation into its own database, so there is
--     deliberately no tenant_id column [S42].
--   * Foreign keys are unsupported; the ledger relies on order + idempotence
--     instead of transactions [S37][S42].

CREATE TABLE IF NOT EXISTS lf_runs (
    run_id        VARCHAR(64)  NOT NULL,
    issue_ari     VARCHAR(255) NOT NULL,
    state         VARCHAR(32)  NOT NULL,   -- ASSIGNED..ROLLED_BACK/FAILED
    verdict       VARCHAR(24),             -- GO / CONDITIONAL_GO / NO_GO
    score         INT,
    approved_by   VARCHAR(64),             -- accountId read from context [S31]
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (run_id)
);

CREATE TABLE IF NOT EXISTS lf_ledger_events (
    event_id      BIGINT       NOT NULL AUTO_INCREMENT,
    run_id        VARCHAR(64)  NOT NULL,
    seq           INT          NOT NULL,   -- monotonic per run
    event_type    VARCHAR(48)  NOT NULL,   -- STATE, VERDICT, WRITE_OK,
                                           -- WRITE_FAILED, RETRIED,
                                           -- COMPENSATION_REGISTERED,
                                           -- COMPENSATION_APPLIED, ROLLBACK
    payload       JSON         NOT NULL,   -- diffs, findings, ARIs
    duration_ms   INT,
    outcome       VARCHAR(24),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (event_id)
);

-- Phase 9 / P9-7: this table's write path is now live. saga.js inserts a
-- PENDING row before each forward write (step_id = the saga idempotency key),
-- and rollback.js flips it to APPLIED or SKIPPED as the LIFO stack unwinds.
-- The DDL below is UNCHANGED; this comment only records the new write path so
-- this readable schema stays in sync with src/resolvers/ledger-schema.js.
CREATE TABLE IF NOT EXISTS lf_compensations (
    step_id       VARCHAR(64)  NOT NULL,   -- idempotent compensation key
    run_id        VARCHAR(64)  NOT NULL,
    step_order    INT          NOT NULL,   -- LIFO unwind order
    action_type   VARCHAR(64)  NOT NULL,
    rollback_payload JSON      NOT NULL,   -- recorded BEFORE the forward write
    status        VARCHAR(32)  NOT NULL,   -- PENDING / APPLIED / SKIPPED
    PRIMARY KEY (step_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_run ON lf_ledger_events (run_id, seq);
CREATE INDEX IF NOT EXISTS idx_comp_run ON lf_compensations (run_id, step_order DESC);
