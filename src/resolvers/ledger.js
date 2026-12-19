import crypto from 'node:crypto';
import sql from '@forge/sql';
import kvs from '@forge/kvs';
import { runMigration } from './ledger-schema.js';
import {
  computeEventHash,
  parsePayloadObject,
  verifyLedgerChain,
} from './ledger-chain.js';

// Re-export the pure hash-chain helpers so callers (and the dispatcher) can
// import everything ledger-related from one module. They live in a separate
// file only so unit tests never need to load the Forge SQL client.
export { computeEventHash, verifyLedgerChain } from './ledger-chain.js';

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

/**
 * Find the head of a run's hash chain so a new event can link to it.
 *
 * Rather than cache a head in KVS (which could drift from the SQL rows), we
 * replay the chain from the table and take the verified root hash. That also
 * handles the mixed case where older rows are legacy (unstamped): the replay
 * chains them deterministically and gives us the exact hash a new stamped row
 * must reference. If the existing chain is broken we fail closed instead of
 * silently extending it.
 */
async function chainHeadForRun(runId) {
  const result = await withSchemaFallback(() =>
    sql
      .prepare(
        `SELECT event_id, run_id, seq, event_type, payload, duration_ms,
                outcome, created_at
           FROM lf_ledger_events
          WHERE run_id = ?
          ORDER BY seq ASC, event_id ASC`
      )
      .bindParams(runId)
      .execute()
  );
  const rows = (result?.rows || []).map((event) => ({
    ...event,
    payload: parsePayloadObject(event.payload),
  }));
  const verification = verifyLedgerChain(rows);
  if (!verification.verified) {
    throw new Error(
      `Cannot extend a broken ledger chain for run ${runId}: ${verification.reason}`
    );
  }
  return verification.rootHash;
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
  // Opt-in: stamp prevHash/eventHash inside the existing JSON payload column.
  // No DDL is involved. Callers that leave this off continue to write exactly
  // the payload they did before; verifyLedgerChain() chains those legacy rows
  // deterministically so old runs still produce a reproducible root hash.
  chainHashes = false,
} = {}) {
  assertRunId(runId);
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error('seq must be a non-negative integer');
  }
  if (typeof eventType !== 'string' || eventType.length === 0) {
    throw new Error('eventType is required');
  }

  const key = idemKey(runId, eventType, seq, targetAri);

  return withIdempotency(key, async () => {
    // Everything below happens inside the idempotency gate: a replay returns
    // the cached result and never re-reads the chain or re-inserts a row.
    let payloadJson;
    let stamp = {};
    if (chainHashes) {
      const prevHash = await chainHeadForRun(runId);
      const basePayload = parsePayloadObject(payload);
      // Build the hash from the business fields only. `created_at` and
      // `event_id` are assigned by the INSERT, so they cannot be part of a
      // hash computed before insertion (see ledger-chain.js).
      const candidate = {
        run_id: runId,
        seq,
        event_type: eventType,
        payload: basePayload,
        duration_ms: durationMs,
        outcome,
      };
      const eventHash = computeEventHash(prevHash, candidate);
      payloadJson = JSON.stringify({ ...basePayload, prevHash, eventHash });
      stamp = { prevHash, eventHash };
    } else {
      payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
    }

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

    return { runId, seq, eventType, ...stamp };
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

// Event types that mean "a plan step was actually attempted" on the original
// run. They are the left-hand side of the undo lineage viewer. The saga writes
// WRITE_DEFERRED for deferred steps; DEFERRED is kept for older rows.
const APPLIED_STEP_TYPES = new Set([
  'WRITE_OK',
  'WRITE_FAILED',
  'REPLAY',
  'DEFERRED',
  'WRITE_DEFERRED',
]);

/**
 * Normalise a rollback-run event into the short undo outcome shown in the UI.
 * rollback.js writes event_type COMPENSATION with outcome APPLIED/SKIPPED/
 * FAILED on the `${runId}-rb` run, so APPLIED becomes COMPENSATION_APPLIED.
 * Anything unrecognised (or a missing event) is 'none'.
 */
function undoOutcomeOf(event) {
  if (!event) return 'none';
  const type = String(event.event_type || '').toUpperCase();
  const outcome = String(event.outcome || '').toUpperCase();
  if (type.includes('COMPENSATION')) {
    if (outcome === 'APPLIED') return 'COMPENSATION_APPLIED';
    if (outcome === 'SKIPPED') return 'SKIPPED';
    if (outcome === 'FAILED') return 'FAILED';
    return 'none';
  }
  if (outcome === 'APPLIED') return 'COMPENSATION_APPLIED';
  if (outcome === 'SKIPPED' || outcome === 'FAILED') return outcome;
  return 'none';
}

/**
 * Pair each executed step of a run with its undo event from the linked
 * rollback run. Pure: no SQL, no KVS, no clock.
 *
 * Pairing key: rollback.js writes the ORIGINAL plan step number as
 * `payload.step` on every rollback event (its own `seq` restarts at 0 on the
 * rollback run), so that field - not the rollback row's seq - is the link.
 *
 * Returns:
 *   { runId, rollbackRunId, hasRollback, totalApplied, totalReversed,
 *     pairs: [{ seq, action, applyOutcome, applyTime, undoOutcome, undoTime }] }
 */
export function pairUndoLineage({ runId = null, events = [], rollbackEvents = [] } = {}) {
  const appliedEvents = (Array.isArray(events) ? events : [])
    .filter((event) => APPLIED_STEP_TYPES.has(String(event?.event_type || '').toUpperCase()));

  // One undo event per original step. LIFO execution order does not matter
  // because the map is keyed by the original step seq.
  const undoByStep = new Map();
  for (const event of Array.isArray(rollbackEvents) ? rollbackEvents : []) {
    const payload = parsePayloadObject(event?.payload);
    const step = Number(payload.step);
    if (Number.isInteger(step)) undoByStep.set(step, event);
  }

  const pairs = appliedEvents
    .map((event) => {
      const undo = undoByStep.get(Number(event.seq)) || null;
      const payload = parsePayloadObject(event.payload);
      const undoPayload = parsePayloadObject(undo?.payload);
      // WRITE_DEFERRED is normalized so the UI can render a clean DEFERRED
      // status instead of treating it as a pending reversal.
      const applyOutcome = String(event.event_type || '').toUpperCase() === 'WRITE_DEFERRED'
        ? 'DEFERRED'
        : event.event_type || null;
      return {
        seq: Number(event.seq),
        // The write action (e.g. post-comment) when the payload records it;
        // otherwise the event type is the most honest label available.
        action: payload.type || event.event_type || 'unknown',
        applyOutcome,
        applyTime: event.created_at || null,
        undoOutcome: undoOutcomeOf(undo),
        undoTime: undo?.created_at || null,
        // Short failure text recorded by the rollback run (never a secret).
        undoReason: undoPayload.reason || null,
      };
    })
    .sort((a, b) => a.seq - b.seq);

  const hasRollback = (Array.isArray(rollbackEvents) ? rollbackEvents : []).length > 0;
  return {
    runId,
    rollbackRunId: hasRollback && runId ? `${runId}-rb` : null,
    hasRollback,
    totalApplied: pairs.length,
    totalReversed: pairs.filter((pair) => pair.undoOutcome === 'COMPENSATION_APPLIED').length,
    pairs,
  };
}

/**
 * Load a run's ledger plus (when it exists) its rollback run's ledger and
 * build the side-by-side lineage. Read-only: no writes, no DDL.
 */
export async function getUndoLineage({ runId } = {}) {
  assertRunId(runId);
  const ledger = await getLedger({ runId });

  // The rollback run id is deterministic; skip the second read when it would
  // exceed the 64-character run id column and return an empty lineage instead.
  const rollbackRunId = `${runId}-rb`;
  let rollbackEvents = [];
  if (rollbackRunId.length <= 64) {
    const rollbackLedger = await getLedger({ runId: rollbackRunId });
    rollbackEvents = rollbackLedger.events || [];
  }

  return pairUndoLineage({ runId, events: ledger.events || [], rollbackEvents });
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
  // The self-test is the one built-in path that opts in to hash stamping, so
  // operators can see a fully chained run (and verify it from the UI) without
  // changing any production execution path.
  events.push(await appendLedgerEvent({
    runId,
    seq: 1,
    eventType: 'STATE',
    payload: { from: null, to: 'ASSIGNED' },
    targetAri: issueAri,
    chainHashes: true,
  }));
  events.push(await appendLedgerEvent({
    runId,
    seq: 2,
    eventType: 'VERDICT',
    payload: { band: 'NO_GO', score: 0, synthetic: true },
    targetAri: issueAri,
    chainHashes: true,
  }));
  events.push(await appendLedgerEvent({
    runId,
    seq: 3,
    eventType: 'WRITE_OK',
    payload: { step: 'synthetic', diff: null },
    outcome: 'OK',
    targetAri: issueAri,
    chainHashes: true,
  }));

  return {
    runId,
    runReplayed: started.replayed,
    events,
    replayed: started.replayed && events.every((event) => event.replayed),
  };
}
