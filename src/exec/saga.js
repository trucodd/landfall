// Stage 4 - bounded saga runner (P5-1, P5-3, P5-4).
//
// Three rules from the spec are enforced here, in this order:
//   1. Approval: no signature from the authenticated user => no writes, but
//      an audit row is still appended so the refusal is verifiable [S70][S73].
//   2. Compensation before execution: the inverse is durably recorded in the
//      ledger before the forward write is attempted [S36].
//   3. Idempotency: one HMAC key per logical step, derived above the retry
//      loop; a replay returns the stored outcome instead of writing twice
//      [S73]. Retries are visible in the ledger with their key and status.
//
// Execution stays synchronous here (six steps fit inside a function), while
// the ledger remains the source of truth for the later rollback run.

import kvs from '@forge/kvs';
import {
  startRun,
  appendLedgerEvent,
  updateRun,
  idemKey,
  recordCompensation,
  buildRollbackPayload,
  compensationStepId,
} from '../resolvers/ledger.js';
import {
  loadApproval,
  isApprovalValid,
  consumeApproval,
  saveApproval,
} from './approval.js';
import { performWrite } from './writes.js';
import { verifyRun } from './verify.js';
import {
  approvalLatencyMs,
  computePlanHash,
  isHalted,
  rubberStamp,
  sodViolation,
  haltKey,
  RUBBER_STAMP_MS,
} from './controls.js';

const MAX_STEPS = 10;
const BACKOFF_MS = [250, 500, 1000, 2000, 4000];
const RETRIABLE = new Set([429, 502, 503, 504]);

// Per-state allowlist (spec Section 5.3). Only the EXECUTING state may
// invoke a write primitive; deferred steps are ledger-only bookkeeping in
// that state, and no state may mutate the plan after COMPLETED.
const STATE_ALLOWLIST = {
  AWAITING_APPROVAL: new Set(['ledger-only']),
  EXECUTING: new Set(['write', 'defer']),
  FAILED: new Set(['ledger-only']),
  VERIFYING: new Set(['verify']),
  COMPLETED: new Set(),
};

export function assertStateAction(state, action) {
  const allowed = STATE_ALLOWLIST[state];
  if (!allowed || !allowed.has(action)) {
    throw new Error(`Invalid transition: state ${state} cannot ${action}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJson(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

// Store a small, non-sensitive outcome summary. Full product bodies can
// contain customer content and must not be copied into the cache or logs [S18].
function summarize(outcome) {
  return {
    status: outcome.status,
    commentId: outcome.body?.id || null,
    version: outcome.after?.version ?? null,
    simulated: Boolean(outcome.simulated),
    // Keep the before/after state diffs so the rollback run can replay
    // the inverse of each executed write [S73].
    before: outcome.before ?? null,
    after: outcome.after ?? null,
    // Bitbucket step identifiers needed by rollback. `url` is the public PR
    // link returned by the companion, never the webtrigger URL or secret.
    branch: outcome.branch || null,
    prId: outcome.prId ?? null,
    url: outcome.url || null,
  };
}

async function refuse(runId, reason, eventType, payload) {
  await appendLedgerEvent({
    runId,
    seq: 0,
    eventType,
    payload: { reason, ...payload },
    outcome: 'NO_OP',
  });
  await updateRun({ runId, state: 'AWAITING_APPROVAL' });
  return { ok: false, runId, state: 'AWAITING_APPROVAL', reason, audit: eventType };
}

/**
 * Execute an approved plan. `accountId` must come from Forge context; it is
 * used both for the signature check and the ledger's approved_by column [S31].
 */
export async function executePlan({ runId, plan, accountId, bitbucketBridge } = {}) {
  if (!runId || !plan) throw new Error('runId and plan are required');
  if (plan.writes.length > MAX_STEPS) throw new Error('plan over budget');

  await startRun({
    runId,
    issueAri: `ari:cloud:jira::issue/${plan.issueKey || 'UNKNOWN'}`,
  });

  // The run starts in AWAITING_APPROVAL; write primitives are only
  // reachable once the approval has been consumed and the run is
  // moved to EXECUTING.
  let runState = 'AWAITING_APPROVAL';

  const verdict = await readJson(`lf:verdict:${runId}`);
  if (!verdict?.verdict) {
    // Defensive: a plan without a stored verdict cannot be executed.
    return refuse(runId, 'No stored verdict for this run', 'NO_VERDICT', {});
  }
  if (verdict.verdict.band === 'NO_GO') {
    return refuse(runId, 'Pre-flight verdict is NO_GO', 'NO_GO_BLOCK', {
      band: 'NO_GO',
      score: verdict.verdict.score,
    });
  }

  const approval = await loadApproval(runId);
  if (!accountId || !isApprovalValid(approval, accountId)) {
    return refuse(runId, 'No valid human approval signature', 'WRITE_BLOCKED', {
      approvalState: approval?.state || 'none',
    });
  }

  // P9-8: kill switch. Checked before consuming approval / any product write.
  // The refusal is ledgered and the run stays in a non-executing state.
  let halted = false;
  try {
    const haltFlag = await kvs.get(haltKey());
    halted = isHalted(process.env.LANDFALL_HALT, haltFlag === true || haltFlag === 'true');
  } catch (error) {
    // Fail closed on halt-read errors only when an env halt is set; otherwise
    // proceed (KVS unavailable should not silently brick normal runs).
    halted = isHalted(process.env.LANDFALL_HALT, false);
  }
  if (halted) {
    await appendLedgerEvent({
      runId,
      seq: 0,
      eventType: 'HALTED',
      payload: { reason: 'Landfall is halted by an administrator', runId },
      outcome: 'NO_OP',
      targetAri: `ari:cloud:jira::issue/${plan.issueKey || 'UNKNOWN'}`,
    });
    await updateRun({ runId, state: 'AWAITING_APPROVAL' });
    return { ok: false, runId, state: 'AWAITING_APPROVAL', reason: 'Landfall is halted by an administrator', audit: 'HALTED' };
  }

  // P9-8/10.1: TOCTOU plan-freeze. The signed approval binds planHash; if the
  // plan changed after signing, refuse before any write primitive.
  const expectedPlanHash = approval?.scope?.planHash || null;
  const actualPlanHash = computePlanHash(plan.writes || []);
  if (expectedPlanHash && expectedPlanHash !== actualPlanHash) {
    await appendLedgerEvent({
      runId,
      seq: 0,
      eventType: 'PLAN_TAMPERED',
      payload: { reason: 'Plan hash mismatch after approval', expectedPlanHash, actualPlanHash },
      outcome: 'NO_OP',
      targetAri: `ari:cloud:jira::issue/${plan.issueKey || 'UNKNOWN'}`,
    });
    await updateRun({ runId, state: 'AWAITING_APPROVAL' });
    return { ok: false, runId, state: 'AWAITING_APPROVAL', reason: 'Plan changed after approval (hash mismatch)', audit: 'PLAN_TAMPERED' };
  }

  // P9-8: record approval latency and SoD/rubber-stamp signals (deterministic).
  const latencyMs = approvalLatencyMs({ approvedAt: approval.approvedAt, createdAt: approval.createdAt });
  const selfApproval = sodViolation({ requestedBy: approval.requestedBy, approvedBy: approval.approvedBy });
  const rubber = rubberStamp({
    approvedAt: approval.approvedAt,
    createdAt: approval.createdAt,
    maxTier: approval?.risk?.maxTier,
  });
  const approvalSignals = {
    approvalLatencyMs: latencyMs,
    selfApproval,
    rubberStamp: rubber,
    thresholdMs: RUBBER_STAMP_MS,
    policy: approval.policy || null,
  };
  await appendLedgerEvent({
    runId,
    seq: 0,
    eventType: 'APPROVAL_SIGNALS',
    payload: approvalSignals,
    outcome: 'OK',
    targetAri: `ari:cloud:jira::issue/${plan.issueKey || 'UNKNOWN'}`,
  });
  // Persist for preflight's existing deductions channel (no engine math change).
  try {
    await kvs.set(`lf:signals:${runId}`, JSON.stringify({
      deductions: [
        ...(selfApproval ? [{ check: 'SELF_APPROVAL', points: 10, evidence: [approval.approvedBy || 'unknown'], summary: 'Requester and approver are the same identity (recorded; policy may allow).' }] : []),
        ...(rubber ? [{ check: 'RUBBER_STAMP', points: 10, evidence: [String(latencyMs)], summary: `Approval granted in ${latencyMs}ms (< ${RUBBER_STAMP_MS}ms) on an elevated-risk plan.` }] : []),
      ],
      approvalLatencyMs: latencyMs,
    }));
  } catch (error) {
    // Signal persistence is best-effort; the ledger event above is authoritative.
  }

  // Single use: consume before any forward write, so a crash cannot leave a
  // reusable approval behind [S51].
  await saveApproval(consumeApproval(approval));
  await updateRun({
    runId,
    state: 'EXECUTING',
    verdict: verdict?.verdict?.band || null,
    score: verdict?.verdict?.score ?? null,
    approvedBy: accountId,
  });
  runState = 'EXECUTING';

  const results = [];
  const forwardStack = [];
  const context = {
    runId,
    issueKey: plan.issueKey,
    verdict: verdict?.verdict,
    sources: verdict?.verdict?.evidence || [],
    runState,
    // Offline test hook only; production writes use the signed bridge client.
    bitbucketBridge,
  };

  for (const step of plan.writes) {
    // Per-state allowlist: only the EXECUTING state may invoke write
    // primitives (deferred steps are ledger-only bookkeeping in it).
    assertStateAction(runState, step.deferred ? 'defer' : 'write');

    const key = idemKey(runId, step.type, step.seq, step.target);

    // A deferred step is part of the plan but executed by the companion app.
    if (step.deferred) {
      await appendLedgerEvent({
        runId,
        seq: step.seq,
        eventType: 'WRITE_DEFERRED',
        payload: { type: step.type, key, reason: step.deferReason || 'deferred' },
        outcome: 'DEFERRED',
      });
      results.push({ seq: step.seq, type: step.type, state: 'DEFERRED' });
      continue;
    }

    // Replay stored outcome: no second write, but the replay is recorded.
    const cached = await readJson(key);
    if (cached) {
      await appendLedgerEvent({
        runId,
        seq: step.seq,
        eventType: 'REPLAY',
        payload: { type: step.type, key },
        outcome: 'REPLAY',
      });
      results.push({ seq: step.seq, type: step.type, state: 'REPLAY', ...cached });
      continue;
    }

    // Durably register the inverse BEFORE the forward call [S36].
    await appendLedgerEvent({
      runId,
      seq: step.seq,
      eventType: 'COMPENSATION_REGISTERED',
      payload: { type: step.type, inverse: step.inverse, key, target: step.target },
    });
    // P9-7: mirror the registration into the dedicated table the schema
    // viewer exposes. step_id is the same idem key rollback will use, so the
    // PENDING row is flipped to APPLIED/SKIPPED by the rollback run.
    await recordCompensation({
      stepId: compensationStepId(key),
      runId,
      stepOrder: step.seq,
      actionType: step.type,
      rollbackPayload: buildRollbackPayload(step, await readJson(key)),
    });
    forwardStack.push(step);

    const started = Date.now();
    let outcome;
    try {
      for (let attempt = 0; attempt < BACKOFF_MS.length; attempt++) {
        outcome = await performWrite(step, context);
        if (outcome.ok) break;

        if (RETRIABLE.has(outcome.status)) {
          // Same key on every retry; unique target keeps each ledger row
          // distinct so retry lineage is visible rather than deduplicated.
          await appendLedgerEvent({
            runId,
            seq: step.seq,
            eventType: 'RETRIED',
            payload: { type: step.type, key, status: outcome.status, attempt: attempt + 1 },
            targetAri: `${step.target}|attempt-${attempt + 1}`,
            outcome: 'RETRY',
          });
          if (attempt < BACKOFF_MS.length - 1) {
            await sleep(BACKOFF_MS[attempt] + Math.random() * 100);
            continue;
          }
        }
        const reason = outcome?.reason || outcome?.body?.errorMessages?.[0] || `status ${outcome?.status}`;
        throw Object.assign(
          new Error(`Write failed: ${step.type} (${outcome?.status}): ${reason}`),
          { outcome, reason }
        );
      }

      await kvs.set(key, JSON.stringify(summarize(outcome)));
      await appendLedgerEvent({
        runId,
        seq: step.seq,
        eventType: 'WRITE_OK',
        payload: { type: step.type, key, diff: step.diff || null },
        durationMs: Date.now() - started,
        outcome: 'OK',
      });
      results.push({ seq: step.seq, type: step.type, state: 'OK', status: outcome.status });
    } catch (error) {
      const reason = error.reason || error.outcome?.reason || error.outcome?.body?.errorMessages?.[0] || error.message;
      console.error('[bb-bridge] WRITE_FAILED', step.type, reason);
      await appendLedgerEvent({
        runId,
        seq: step.seq,
        eventType: 'WRITE_FAILED',
        payload: { type: step.type, key, message: error.message, reason },
        durationMs: Date.now() - started,
        outcome: 'FAILED',
      });

      // LIFO unwind of registered inverses. Phase 6 turns these rows into
      // actual compensating writes; here we record the intent durably so a
      // failed run never loses its reversal plan [S73].
      for (const inverseStep of forwardStack.reverse()) {
        await appendLedgerEvent({
          runId,
          seq: inverseStep.seq,
          eventType: 'COMPENSATION_APPLIED',
          payload: { type: inverseStep.type, inverse: inverseStep.inverse },
          outcome: 'UNWOUND',
        });
      }
      await updateRun({ runId, state: 'FAILED' });
      runState = 'FAILED';
      return {
        ok: false,
        runId,
        state: 'FAILED',
        failedStep: step.type,
        reason: error.reason || error.outcome?.reason || error.outcome?.body?.errorMessages?.[0] || error.message,
        results,
      };
    }
  }

  // P9-6: this is the only user of the state allowlist's VERIFYING:['verify']
  // entry. The write loop, retry logic and allowlist table above are unchanged.
  runState = 'VERIFYING';
  await updateRun({ runId, state: 'VERIFYING' });
  assertStateAction(runState, 'verify');

  const verification = await verifyRun({ plan, results });
  for (let index = 0; index < verification.length; index++) {
    const check = verification[index];
    // targetAri keeps each VERIFY row distinct under the HMAC idempotency key.
    await appendLedgerEvent({
      runId,
      seq: index,
      eventType: 'VERIFY',
      targetAri: check.name,
      payload: {
        name: check.name,
        expected: check.expected,
        actual: check.actual,
        ...(check.pageId ? { pageId: check.pageId } : {}),
      },
      outcome: check.ok ? 'OK' : 'MISMATCH',
    });
  }

  // An empty or partially failing check set never becomes a fabricated
  // success: the run stays VERIFYING and the mismatch is ledgered.
  if (verification.length > 0 && verification.every((check) => check.ok)) {
    await updateRun({
      runId,
      state: 'COMPLETED',
      verdict: verdict?.verdict?.band || null,
      score: verdict?.verdict?.score ?? null,
      approvedBy: accountId,
    });
    runState = 'COMPLETED';
    return { ok: true, runId, state: 'COMPLETED', results, verification };
  }

  const failed = verification.filter((check) => !check.ok).map((check) => check.name);
  await appendLedgerEvent({
    runId,
    seq: verification.length,
    eventType: 'VERIFY_ESCALATION',
    payload: {
      reason: 'Post-execution verification did not pass',
      failed,
      checks: verification.length,
    },
    outcome: 'MISMATCH',
  });
  return {
    ok: true,
    runId,
    state: 'VERIFYING',
    results,
    verification,
    escalation: 'Verification mismatch; run stays VERIFYING for human review',
  };
}
