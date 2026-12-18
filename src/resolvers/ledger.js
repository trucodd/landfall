import crypto from 'node:crypto';
import sql from '@forge/sql';
import kvs from '@forge/kvs';
import { runMigration } from './ledger-schema.js';

const CACHE_PREFIX = 'lf:idem:';

export function idemKey(runId, actionType, stepSeq, targetAri = '') {
  const base = `${runId}|${actionType}|${stepSeq}|${targetAri}`;
  return CACHE_PREFIX + crypto.createHmac('sha256', runId).update(base).digest('hex');
}

// P9-7: the compensation table uses one row per saga step. Its KVS idempotency
// key is derived from the step's compensationStepId, so a replay never inserts
// a second row.
export function compensationKey(stepId) {
  return `lf:idem:comp:${stepId}`;
}

/**
 * The saga's idempotency key is `lf:idem:` + 64 hex chars (72 chars), but the
 * lf_compensations.step_id column is VARCHAR(64). Derive a fixed 64-character
 * id from it so the row always fits and stays deterministic across saga and
 * rollback. Hashing also keeps customer content out of the schema viewer.
 */
export function compensationStepId(key) {
  return crypto
    .createHmac('sha256', String(key || ''))
    .update('lf_compensations')
    .digest('hex');
}

/** Shape the recorded reversal intent. Pure so it can be unit-tested. */
export function buildRollbackPayload(step = {}, cached = null) {
  return {
    inverse: step.inverse || null,
    // At registration time the forward write has not happened yet, so the
    // captured before-state is normally null. rollback.js reconstructs the
    // authoritative before-state from the idempotency cache at undo time.
    before: cached?.before ?? null,
    diff: step.diff ?? null,
    target: step.target || null,
  };
}

const COMPENSATION_STATUSES = new Set(['PENDING', 'APPLIED', 'SKIPPED']);

/** Fail closed on an unknown status rather than storing a bogus lifecycle. */
export function assertCompensationStatus(status) {
  if (!COMPENSATION_STATUSES.has(status)) {
    throw new Error(`Invalid compensation status: ${status}`);
  }
  return status;
}

async function loadCached(key) {
  const hit = await kvs.get(key);
  if (hit === undefined || hit === null) return null;
  return typeof hit === 'string' ? JSON.parse(hit) : hit;
}

async function storeResult(key, result) {
  await kvs.set(key, JSON.stringify(result));
}

export async function withIdempotency(key, work) {
  const cached = await loadCached(key);
  if (cached) return { ...cached, replayed: true };

  const result = await work();
  await storeResult(key, result);
  return { ...result, replayed: false };
}

function assertRunId(runId) {
  if (typeof runId !== 'string' || runId.length === 0 || runId.length > 64) {
    throw new Error('runId must be a non-empty string of at most 64 characters');
  }
}

async function withSchemaFallback(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err?.context?.debug?.code === 'ER_NO_SUCH_TABLE') {
      await runMigration();
      return await fn();
    }
    throw err;
  }
}

export async function startRun({ runId, issueAri, state = 'ASSIGNED' } = {}) {
  assertRunId(runId);
  if (typeof issueAri !== 'string' || issueAri.length === 0) {
    throw new Error('issueAri is required');
  }

  const key = idemKey(runId, 'START_RUN', 0, issueAri);
  return withIdempotency(key, async () => {
    await withSchemaFallback(() =>
      sql
        .prepare('INSERT INTO lf_runs (run_id, issue_ari, state) VALUES (?, ?, ?)')
        .bindParams(runId, issueAri, state)
        .execute()
    );

    return { runId, issueAri, state };
  });
}

export async function appendLedgerEvent({
  runId,
  seq,
  eventType,
  payload = {},
  durationMs = null,
  outcome = null,
  targetAri = '',
} = {}) {
  assertRunId(runId);
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error('seq must be a non-negative integer');
  }
  if (typeof eventType !== 'string' || eventType.length === 0) {
    throw new Error('eventType is required');
  }

  const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const key = idemKey(runId, eventType, seq, targetAri);

  return withIdempotency(key, async () => {
    await withSchemaFallback(() =>
      sql
        .prepare(
          `INSERT INTO lf_ledger_events
             (run_id, seq, event_type, payload, duration_ms, outcome)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bindParams(runId, seq, eventType, payloadJson, durationMs, outcome)
        .execute()
    );

    return { runId, seq, eventType };
  });
}

export async function updateRun({
  runId,
  state,
  verdict = null,
  score = null,
  approvedBy = null,
} = {}) {
  assertRunId(runId);
  if (typeof state !== 'string' || state.length === 0) {
    throw new Error('state is required');
  }

  await withSchemaFallback(() =>
    sql
      .prepare(
        `UPDATE lf_runs
            SET state = ?, verdict = ?, score = ?, approved_by = ?,
                updated_at = CURRENT_TIMESTAMP
          WHERE run_id = ?`
      )
      .bindParams(state, verdict, score, approvedBy, runId)
      .execute()
  );

  return { runId, state };
}

/**
 * P9-7: record a PENDING compensation before the forward write. Idempotent by
 * step_id via the KVS cache, and protected by the same schema fallback as the
 * rest of the ledger. No DDL change: lf_compensations already exists [S37].
 */
export async function recordCompensation({
  stepId,
  runId,
  stepOrder,
  actionType,
  rollbackPayload = {},
} = {}) {
  assertRunId(runId);
  if (typeof stepId !== 'string' || stepId.length === 0) {
    throw new Error('stepId is required');
  }
  if (!Number.isInteger(stepOrder) || stepOrder < 0) {
    throw new Error('stepOrder must be a non-negative integer');
  }
  if (typeof actionType !== 'string' || actionType.length === 0) {
    throw new Error('actionType is required');
  }
  const payload = typeof rollbackPayload === 'string'
    ? rollbackPayload
    : JSON.stringify(rollbackPayload);

  return withIdempotency(compensationKey(stepId), async () => {
    await withSchemaFallback(() =>
      sql
        .prepare(
          `INSERT INTO lf_compensations
             (step_id, run_id, step_order, action_type, rollback_payload, status)
           VALUES (?, ?, ?, ?, ?, 'PENDING')`
        )
        .bindParams(stepId, runId, stepOrder, actionType, payload)
        .execute()
    );
    return { stepId, runId, stepOrder, status: 'PENDING' };
  });
}

/** Flip a recorded compensation to APPLIED or SKIPPED when rollback runs. */
export async function setCompensationStatus({ stepId, status } = {}) {
  assertCompensationStatus(status);
  if (typeof stepId !== 'string' || stepId.length === 0) {
    throw new Error('stepId is required');
  }
  await withSchemaFallback(() =>
    sql
      .prepare('UPDATE lf_compensations SET status = ? WHERE step_id = ?')
      .bindParams(status, stepId)
      .execute()
  );
  return { stepId, status };
}

/** Pure cap helper for chat-friendly ledger responses. */
export function capEvents(rows = [], limit) {
  const max = (Number.isInteger(limit) && limit > 0) ? limit : null;
  const list = Array.isArray(rows) ? rows : [];
  const truncated = max ? list.length > max : false;
  return {
    events: truncated ? list.slice(0, max) : list,
    truncated,
    totalEvents: list.length,
    cap: max,
  };
}

export async function getLedger({ runId, limit } = {}) {
  assertRunId(runId);
  const capped = Number.isInteger(limit) && limit > 0;
  const max = capped ? limit : null;

  const runs = await withSchemaFallback(() =>
    sql.prepare('SELECT * FROM lf_runs WHERE run_id = ?').bindParams(runId).execute()
  );
  const events = await withSchemaFallback(() =>
    sql
      .prepare(
        `SELECT event_id, run_id, seq, event_type, payload, duration_ms,
                outcome, created_at
           FROM lf_ledger_events
          WHERE run_id = ?
          ORDER BY seq ASC, event_id ASC${max ? ' LIMIT ?' : ''}`
      )
      .bindParams(...(max ? [runId, max + 1] : [runId]))
      .execute()
  );

  const rows = events.rows.map((event) => ({
    ...event,
    payload: typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload,
  }));
  const limited = capEvents(rows, max);
  return {
    run: runs.rows[0] || null,
    events: limited.events,
    totalEvents: limited.truncated ? limited.totalEvents : limited.events.length,
    truncated: limited.truncated,
  };
}

// Pure trust rules over lf_runs rows. Rollback runs (run_id ending in -rb)
// are excluded from the completed count and are reported separately, so a
// rollback never inflates guided autonomy.
export function summarizeTrust(rows = []) {
  const all = Array.isArray(rows) ? rows : [];
  // Main runs are everything that is not a rollback run.
  const mainRuns = all.filter((row) => !String(row?.run_id || '').endsWith('-rb'));
  const rollbacks = all.length - mainRuns.length;
  const completed = mainRuns.filter((row) => row?.state === 'COMPLETED').length;

  let level = 'SHADOW';
  if (completed >= 1) level = 'SUPERVISED';
  if (completed >= 5 && rollbacks === 0) level = 'GUIDED_AUTONOMY_ELIGIBLE';
  return { level, completed, rollbacks, totalRuns: mainRuns.length };
}

// Read-only trust summary over the existing lf_runs table. No DDL, no writes.
// `rowsOverride` is a test seam: when supplied it is used instead of the SQL
// read, so Node unit tests can exercise the level rules without a database.
export async function getTrustSummary(rowsOverride = null) {
  if (Array.isArray(rowsOverride)) {
    return summarizeTrust(rowsOverride);
  }
  return withSchemaFallback(async () => {
    const result = await sql.prepare('SELECT run_id, state FROM lf_runs').execute();
    return summarizeTrust(result?.rows || []);
  });
}

export async function seedSyntheticRun({
  runId = 'lfl-synthetic-1',
  issueAri = 'ari:cloud:jira::issue/DEMO-1',
} = {}) {
  const started = await startRun({ runId, issueAri });

  const events = [];
  events.push(await appendLedgerEvent({
    runId,
    seq: 1,
    eventType: 'STATE',
    payload: { from: null, to: 'ASSIGNED' },
    targetAri: issueAri,
  }));
  events.push(await appendLedgerEvent({
    runId,
    seq: 2,
    eventType: 'VERDICT',
    payload: { band: 'NO_GO', score: 0, synthetic: true },
    targetAri: issueAri,
  }));
  events.push(await appendLedgerEvent({
    runId,
    seq: 3,
    eventType: 'WRITE_OK',
    payload: { step: 'synthetic', diff: null },
    outcome: 'OK',
    targetAri: issueAri,
  }));

  return {
    runId,
    runReplayed: started.replayed,
    events,
    replayed: started.replayed && events.every((event) => event.replayed),
  };
}
