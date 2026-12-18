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
  restorePageVersion,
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

// Collect the executed writes (WRITE_OK ledger rows) for a run, in LIFO
// order (descending seq). Each row's payload carries the step type, the
// idempotency key and the step diff; the step's target comes from the plan.
async function buildRollbackSteps(runId) {
  const plan = await readJson(`lf:plan:${runId}`);
  if (!plan || !Array.isArray(plan.writes)) {
    throw new Error('No plan for this runId; call get-plan first');
  }
  const stepBySeq = new Map(plan.writes.map((step) => [step.seq, step]));

  const ledger = await getLedger({ runId });
  const writeOkEvents = ledger.events
    .filter((event) => event.event_type === 'WRITE_OK')
    .sort((a, b) => b.seq - a.seq); // LIFO

  return writeOkEvents
    .map((event) => {
      const step = stepBySeq.get(event.seq);
      if (!step) throw new Error(`No plan step for seq ${event.seq}`);
      return step;
    })
    .filter((step) => step.target);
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
        fn: restorePageVersion,
        args: {
          pageId: pageIdFromTarget(step.target),
          versionNumber: cached.before?.version,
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
      await setCompensationStatus({ stepId, status: 'SKIPPED' });
      await appendLedgerEvent({
        runId: rollbackRunId,
        seq: rollbackSeq++,
        eventType: 'COMPENSATION',
        payload: { step: step.seq, type: step.type, skipped: true, reason: inverse.reason },
        outcome: 'SKIPPED',
      });
      continue;
    }

    // 3. Execute the inverse and record the outcome in the rollback run.
    let result;
    try {
      result = await inverse.fn(inverse.args);
    } catch (error) {
      result = { ok: false, status: 500, body: { errorMessages: [error.message] } };
    }
    await setCompensationStatus({
      stepId,
      status: result.ok ? 'APPLIED' : 'SKIPPED',
    });
    await appendLedgerEvent({
      runId: rollbackRunId,
      seq: rollbackSeq++,
      eventType: 'COMPENSATION',
      payload: { step: step.seq, type: step.type, ok: result.ok, status: result.status },
      outcome: result.ok ? 'APPLIED' : 'FAILED',
    });
  }

  await updateRun({ runId: rollbackRunId, state: 'VERIFYING' });
  return {
    ok: true,
    runId: rollbackRunId,
    reversed: steps.length,
    results: steps.map((step) => ({ seq: step.seq, type: step.type })),
  };
}
