// Phase 2 - Ledger schema migration.
//
// Forge SQL provisions one database per installation. DDL is applied by
// migrationRunner, which tracks each operation by name and re-runs pending or
// failed operations. That is why the function is wired to an hourly scheduled
// trigger in the manifest: Forge checks installations hourly and converges the
// schema, including after the major version upgrade caused by adding SQL [S37].
//
// The statements below mirror sql/ledger.sql exactly. Each operation is a
// single, idempotent statement because Forge SQL accepts one statement per
// call and may retry any operation [S37][S42]. Never edit an operation name or
// its SQL after it has shipped - append a new operation instead.

import { migrationRunner } from '@forge/sql';

const CREATE_RUNS_TABLE = `CREATE TABLE IF NOT EXISTS lf_runs (
    run_id        VARCHAR(64)  NOT NULL,
    issue_ari     VARCHAR(255) NOT NULL,
    state         VARCHAR(32)  NOT NULL,
    verdict       VARCHAR(24),
    score         INT,
    approved_by   VARCHAR(64),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (run_id)
)`;

const CREATE_LEDGER_EVENTS_TABLE = `CREATE TABLE IF NOT EXISTS lf_ledger_events (
    event_id      BIGINT       NOT NULL AUTO_INCREMENT,
    run_id        VARCHAR(64)  NOT NULL,
    seq           INT          NOT NULL,
    event_type    VARCHAR(48)  NOT NULL,
    payload       JSON         NOT NULL,
    duration_ms   INT,
    outcome       VARCHAR(24),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (event_id)
)`;

const CREATE_COMPENSATIONS_TABLE = `CREATE TABLE IF NOT EXISTS lf_compensations (
    step_id       VARCHAR(64)  NOT NULL,
    run_id        VARCHAR(64)  NOT NULL,
    step_order    INT          NOT NULL,
    action_type   VARCHAR(64)  NOT NULL,
    rollback_payload JSON      NOT NULL,
    status        VARCHAR(32)  NOT NULL,
    PRIMARY KEY (step_id)
)`;

const CREATE_LEDGER_RUN_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_ledger_run ON lf_ledger_events (run_id, seq)';

const CREATE_COMPENSATION_RUN_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_comp_run ON lf_compensations (run_id, step_order DESC)';

// Enqueue in order: tables before indexes. migrationRunner remembers which
// operations each installation has already applied, so this is safe to call
// on every scheduled invocation.
const ledgerMigrations = migrationRunner
  .enqueue('v001_create_lf_runs', CREATE_RUNS_TABLE)
  .enqueue('v002_create_lf_ledger_events', CREATE_LEDGER_EVENTS_TABLE)
  .enqueue('v003_create_lf_compensations', CREATE_COMPENSATIONS_TABLE)
  .enqueue('v004_create_idx_ledger_run', CREATE_LEDGER_RUN_INDEX)
  .enqueue('v005_create_idx_comp_run', CREATE_COMPENSATION_RUN_INDEX);

/**
 * Scheduled-trigger entry point. The manifest maps
 * `landfall-ledger-schema` to this function.
 *
 * We do not catch errors: letting the invocation fail keeps the operation in
 * Forge SQL's pending/failed queue, and the next hourly run retries it.
 */
export async function runMigration() {
  const applied = await ledgerMigrations.run();

  // Operation status is useful in app logs when diagnosing a slow rollout.
  // Names only: never log row contents or customer data [S18].
  const status = await migrationRunner.list();
  console.log('Landfall ledger schema: applied migrations', applied);
  status.forEach((migration) => {
    console.log(`Landfall ledger schema: ${migration.name}`);
  });

  return { appliedCount: status.length };
}
