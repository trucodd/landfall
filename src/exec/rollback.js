// Phase 6 - P6-1: the one-click Rollback Run.
//
// A rollback is itself a governed run: it gets its own run ID, its own
// ledger entries, its own idempotency keys, and it executes the
// compensation stack in LIFO order (reverse seq order). The original
// run's ledger is never erased; a reversal row is appended for each
// reversed write so the audit trail shows both the action and its
// reversal [S73].
//
// The inverse for each executed write is reconstructed from the write's
// idempotency cache (the before/after state diffs captured at execution
// time) via the inverse primitives in inverses.js.

import kvs from '@forge/kvs';
import {
  getLedger,
  startRun,
  appendLedgerEvent,
  updateRun,
  idemKey,
  setCompensationStatus,
  compensationStepId,
} from '../resolvers/ledger.js';
import {
  restoreIssueFields,
  revertTransition,
  deleteOwnComment,
  restorePage,
  deleteBranch,
  declinePr,
} from './inverses.js';

// Extract the Jira issue key from an ARI target like
// "ari:cloud:jira::issue/LFL-1".
function issueKeyFromTarget(target) {
  const match = String(target || '').match(/issue\/([^/?#]+)/);
  return match ? match[1] : null;
}

// Extract the Confluence page id from a target like
// "ari:cloud:confluence::page/123".
function pageIdFromTarget(target) {
  const match = String(target || '').match(/page\/(\d+)/);
  return match ? match[1] : null;
}

function parseKvs(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function readJson(key) {
  const value = await kvs.get(key);
  return value ? parseKvs(value) : null;
}

/**
 * Pure: choose the plan steps that need an inverse, in LIFO order.
 *
 * A step counts as applied when the ledger has WRITE_OK (it ran) or REPLAY
 * (its idempotency cache was hit, so the effect already exists). Rows are
 * deduped by seq so one step is rolled back once, then sorted descending: the
 * last write is undone first.
 *
 * The final filter keeps any step that has a target, and ALWAYS keeps
 * Bitbucket steps: their target can legitimately be empty (the repository may
 * only live in the companion settings), yet their inverse needs only the
 * branch/PR identifiers cached by the saga.
 */
export function selectRollbackSteps({ planWrites = [], ledgerEvents = [] } = {}) {
  const stepBySeq = new Map(
    (Array.isArray(planWrites) ? planWrites : []).map((step) => [step.seq, step])
  );

  const appliedBySeq = new Map();
  for (const event of Array.isArray(ledgerEvents) ? ledgerEvents : []) {
    if (event?.event_type !== 'WRITE_OK' && event?.event_type !== 'REPLAY') continue;
    // A later row for the same seq is the most recent outcome for that step.
    appliedBySeq.set(event.seq, event);
  }

  return [...appliedBySeq.values()]
    .sort((a, b) => b.seq - a.seq) // LIFO
    .map((event) => {
      const step = stepBySeq.get(event.seq);
      if (!step) throw new Error(`No plan step for seq ${event.seq}`);
      return step;
    })
    .filter((step) => step.target || step.product === 'bitbucket');
}

// Collect the steps to undo for a run from its stored plan and ledger.
async function buildRollbackSteps(runId) {
  const plan = await readJson(`lf:plan:${runId}`);
  if (!plan || !Array.isArray(plan.writes)) {
    throw new Error('No plan for this runId; call get-plan first');
  }
  const ledger = await getLedger({ runId });
  return selectRollbackSteps({ planWrites: plan.writes, ledgerEvents: ledger.events });
}

/**
 * Pure: the Confluence version number the restore inverse should target.
 *
 * `before.version` is the page version captured before the forward write and
 * is preferred. Older caches may only carry the post-write version (`after`)
 * or the summarized `version`, so both are accepted as `- 1` fallbacks. A
 * missing number stays null and lets restorePageVersion fail with its own
 * explicit 400 instead of restoring a random version.
 */
export function rollbackVersionNumber(cached = {}) {
  return cached?.before?.version
    ?? (cached?.after?.version ? cached.after.version - 1 : null)
    ?? (cached?.version ? cached.version - 1 : null);
}

/**
 * Pure: honest counters for a rollback run. `reversed` counts successful
 * inverses only; attempts that failed or were skipped are reported separately
 * so a partial rollback can never look like a full success.
 */
export function rollbackSummary({ steps = [], outcomes = [] } = {}) {
  const list = Array.isArray(outcomes) ? outcomes : [];
  const reversed = list.filter((item) => item.state === 'APPLIED').length;
  const failed = list.filter((item) => item.state === 'FAILED').length;
  const skipped = list.filter((item) => item.state === 'SKIPPED').length;
  return {
    ok: failed === 0,
    reversed,
    failed,
    skipped,
    total: Array.isArray(steps) ? steps.length : 0,
  };
}

// Short, safe failure text for the ledger and logs. Never a secret or a full
// upstream body: one error message, capped.
//
// Confluence v1 errors use `{ statusCode, message }` while Jira/Forge shapes
// use `errorMessages`, so both are read - otherwise a real 400 collapses to
// the useless "status 400" we saw on the live rollback.
export function shortReason(result) {
  const raw = result?.body?.errorMessages?.[0]
    || result?.body?.message
    || result?.reason
    || `status ${result?.status}`;
  return String(raw).slice(0, 200);
}

// Map a plan step to its inverse primitive and the arguments required to
// call it, using the before/after state captured in the idempotency cache.
async function inverseForStep(runId, step, bridge) {
  // Load the cached outcome for this step.
  const key = idemKey(runId, step.type, step.seq, step.target);
  const cached = await readJson(key);
  if (!cached) {
    return { skipped: true, reason: 'No idempotency cache for this step' };
  }

  switch (step.inverse?.type) {
    case 'restore-issue-fields':
      return {
        skipped: false,
        fn: restoreIssueFields,
        args: { issueKey: issueKeyFromTarget(step.target), labels: cached.before },
      };
    case 'revert-transition':
      return {
        skipped: false,
        fn: revertTransition,
        args: { issueKey: issueKeyFromTarget(step.target), to: cached.before },
      };
    case 'delete-own-comment':
      return {
        skipped: false,
        fn: deleteOwnComment,
        args: { issueKey: issueKeyFromTarget(step.target), commentId: cached.commentId },
      };
    case 'restore-page-version':
      return {
        skipped: false,
        // restorePage prefers the cached old body (v2 PUT) and only uses the
        // v1 version restore when that body is missing.
        fn: restorePage,
        args: {
          pageId: pageIdFromTarget(step.target),
          cached,
          // Prefer the captured before-version; fall back to the post-write
          // version (or the summarized version) minus one for older caches.
          targetVersion: rollbackVersionNumber(cached),
        },
      };
    // The forward Bitbucket writes cached the created branch/PR id in their
    // `after` summary. Those identifiers are the only rollback inputs, and
    // both inverses go through the signed bridge client.
    case 'delete-branch':
      return {
        skipped: false,
        fn: deleteBranch,
        args: {
          branch: cached.after?.branch || step.diff?.branch || null,
          bridge,
        },
      };
    case 'decline-pr':
    case 'decline-and-delete-pr':
      return {
        skipped: false,
        fn: declinePr,
        args: {
          prId: cached.after?.prId ?? null,
          bridge,
        },
      };
    default:
      return { skipped: true, reason: `Unknown inverse for step ${step.seq}` };
  }
}

/**
 * Execute the LIFO compensation stack for a completed run as a new run.
 * `accountId` comes from Forge context for the ledger's operator identity.
 */
export async function executeRollback({ runId, bitbucketBridge } = {}) {
  if (!runId) throw new Error('runId is required');

  const steps = await buildRollbackSteps(runId);
  if (steps.length === 0) {
    throw new Error('No executed writes found for this runId');
  }

  // The rollback is a new run with its own id, so a crash mid-rollback
  // cannot corrupt the original run's ledger.
  const rollbackRunId = `${runId}-rb`;
  if (rollbackRunId.length > 64) {
    throw new Error('runId too long for rollback run id');
  }

  const ledger = await getLedger({ runId });
  await startRun({ runId: rollbackRunId, issueAri: ledger.run?.issue_ari || 'ari:cloud:jira::issue/UNKNOWN' });

  // Track sequence numbers independently for the rollback run and for
  // the reversal rows appended to the original run.
  let rollbackSeq = 0;
  let originalSeq = (ledger.events.length > 0 ? Math.max(...ledger.events.map((e) => e.seq)) : 0) + 1;
  const outcomes = [];

  for (const step of steps) {
    // P9-7: the same idem key the saga used at registration is the step_id
    // of the lf_compensations row we now update.
    const stepId = compensationStepId(
      idemKey(runId, step.type, step.seq, step.target)
    );

    // 1. Record the reversal intent on the ORIGINAL run's ledger.
    await appendLedgerEvent({
      runId,
      seq: originalSeq,
      eventType: 'ROLLED_BACK',
      payload: { step: step.seq, type: step.type, target: step.target },
    });
    originalSeq += 1;

    // 2. Load the inverse for this step (LIFO order = reverse seq).
    const inverse = await inverseForStep(runId, step, bitbucketBridge);
    if (inverse.skipped) {
      // Truly skipped: no inverse could be built (e.g. no cached identifiers).
      await setCompensationStatus({ stepId, status: 'SKIPPED' });
      await appendLedgerEvent({
        runId: rollbackRunId,
        seq: rollbackSeq++,
        eventType: 'COMPENSATION',
        payload: { step: step.seq, type: step.type, skipped: true, reason: inverse.reason },
        outcome: 'SKIPPED',
      });
      outcomes.push({ seq: step.seq, type: step.type, state: 'SKIPPED', reason: inverse.reason });
      continue;
    }

    // 3. Execute the inverse and record the outcome in the rollback run.
    let result;
    try {
      result = await inverse.fn(inverse.args);
    } catch (error) {
      result = { ok: false, status: 500, body: { errorMessages: [error.message] } };
    }
    // A deliberate skip (e.g. the version to restore is no longer older than
    // the current one) is not a failure: record it as SKIPPED.
    const state = result.ok ? 'APPLIED' : result.skipped ? 'SKIPPED' : 'FAILED';
    if (result.ok) {
      await setCompensationStatus({ stepId, status: 'APPLIED' });
    } else if (result.skipped) {
      await setCompensationStatus({ stepId, status: 'SKIPPED' });
    } else {
      // lf_compensations only allows PENDING/APPLIED/SKIPPED, so a failed
      // inverse stays PENDING instead of being mislabelled as skipped. The
      // failure itself is recorded (with a reason) in the ledger below.
      console.error('[rollback]', step.type, result.status, shortReason(result));
    }
    const reason = result.ok ? null : shortReason(result);
    await appendLedgerEvent({
      runId: rollbackRunId,
      seq: rollbackSeq++,
      eventType: 'COMPENSATION',
      payload: {
        step: step.seq,
        type: step.type,
        ok: result.ok,
        status: result.status,
        ...(result.skipped ? { skipped: true } : {}),
        // A 404 on the comment delete proves the resource is already gone;
        // record that in the audit trail instead of a bare skip.
        ...(result.alreadyGone ? { alreadyGone: true } : {}),
        ...(reason ? { reason } : {}),
      },
      outcome: state,
    });
    outcomes.push({
      seq: step.seq,
      type: step.type,
      state,
      status: result.status,
      ...(reason ? { reason } : {}),
    });
  }

  await updateRun({ runId: rollbackRunId, state: 'VERIFYING' });
  // ok is false when any inverse failed; reversed counts successes only.
  return {
    ...rollbackSummary({ steps, outcomes }),
    runId: rollbackRunId,
    results: outcomes,
  };
}
