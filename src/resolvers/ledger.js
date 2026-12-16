import crypto from 'node:crypto';
import sql from '@forge/sql';
import kvs from '@forge/kvs';
import { runMigration } from './ledger-schema.js';

const CACHE_PREFIX = 'lf:idem:';

export function idemKey(runId, actionType, stepSeq, targetAri = '') {
  const base = `${runId}|${actionType}|${stepSeq}|${targetAri}`;
  return CACHE_PREFIX + crypto.createHmac('sha256', runId).update(base).digest('hex');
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

export async function getLedger({ runId } = {}) {
  assertRunId(runId);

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
          ORDER BY seq ASC, event_id ASC`
      )
      .bindParams(runId)
      .execute()
  );

  return {
    run: runs.rows[0] || null,
    events: events.rows.map((event) => ({
      ...event,
      payload: typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload,
    })),
  };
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
