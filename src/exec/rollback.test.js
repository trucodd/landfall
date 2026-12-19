// Unit tests for the pure rollback helpers: stack selection (LIFO, REPLAY
// inclusion, Bitbucket steps never dropped), the Confluence restore version
// fallback, and honest success/failure counting.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  selectRollbackSteps,
  rollbackVersionNumber,
  rollbackSummary,
  shortReason,
} from './rollback.js';

function step(seq, type, product, target = 'ari:cloud:jira::issue/LFL-1') {
  return { seq, type, product, target, inverse: { type: 'test-inverse' } };
}

function event(seq, eventType) {
  return { seq, event_type: eventType };
}

test('Bitbucket steps with an empty target stay in the rollback stack', () => {
  const planWrites = [
    step(1, 'update-issue-fields', 'jira'),
    step(5, 'create-branch', 'bitbucket', ''),
    step(6, 'create-pr-draft', 'bitbucket', ''),
  ];
  const ledgerEvents = [event(1, 'WRITE_OK'), event(5, 'WRITE_OK'), event(6, 'WRITE_OK')];
  const selected = selectRollbackSteps({ planWrites, ledgerEvents });

  // LIFO: 6, 5, 1 - and neither Bitbucket step was filtered out.
  assert.deepEqual(selected.map((item) => item.seq), [6, 5, 1]);
});

test('non-Bitbucket steps without a target are still dropped', () => {
  const planWrites = [
    step(4, 'update-page-section', 'confluence', ''),
    step(1, 'update-issue-fields', 'jira'),
  ];
  const selected = selectRollbackSteps({
    planWrites,
    ledgerEvents: [event(4, 'WRITE_OK'), event(1, 'WRITE_OK')],
  });
  assert.deepEqual(selected.map((item) => item.seq), [1]);
});

test('REPLAY rows are included and deduped by seq in LIFO order', () => {
  const planWrites = [
    step(1, 'update-issue-fields', 'jira'),
    step(2, 'transition-issue', 'jira'),
    step(5, 'create-branch', 'bitbucket'),
  ];
  // Step 5 was applied earlier (REPLAY), step 2 has both a WRITE_OK and a
  // later REPLAY row, step 1 only WRITE_OK.
  const selected = selectRollbackSteps({
    planWrites,
    ledgerEvents: [
      event(1, 'WRITE_OK'),
      event(2, 'WRITE_OK'),
      event(5, 'REPLAY'),
      event(2, 'REPLAY'),
      event(3, 'COMPENSATION_REGISTERED'), // ignored: not an applied step
    ],
  });
  assert.deepEqual(selected.map((item) => item.seq), [5, 2, 1]);
  // Each seq appears exactly once.
  assert.equal(new Set(selected.map((item) => item.seq)).size, selected.length);
});

test('an applied seq with no matching plan step fails loudly', () => {
  assert.throws(
    () => selectRollbackSteps({ planWrites: [step(1, 'a', 'jira')], ledgerEvents: [event(9, 'WRITE_OK')] }),
    /No plan step for seq 9/
  );
});

test('Confluence restore version falls back from before to after/version', () => {
  // Preferred: the version captured before the forward write.
  assert.equal(rollbackVersionNumber({ before: { version: 3 }, after: { version: 4 }, version: 4 }), 3);
  // Older cache without before: the post-write version minus one.
  assert.equal(rollbackVersionNumber({ after: { version: 4 } }), 3);
  // Oldest cache shape: only the summarized version.
  assert.equal(rollbackVersionNumber({ version: 7 }), 6);
  // Nothing usable: null (restorePageVersion then fails with its own 400).
  assert.equal(rollbackVersionNumber({}), null);
  assert.equal(rollbackVersionNumber(null), null);
});

test('shortReason captures the Confluence v1 body.message shape', () => {
  // Confluence v1 errors are { statusCode, message }, not { errorMessages }.
  assert.equal(
    shortReason({ status: 400, body: { statusCode: 400, message: 'Cannot restore the current version' } }),
    'Cannot restore the current version'
  );
  // Existing Jira/Forge shapes still win when present.
  assert.equal(shortReason({ status: 400, body: { errorMessages: ['explicit'] } }), 'explicit');
  assert.equal(shortReason({ status: 500, reason: 'boom' }), 'boom');
  assert.equal(shortReason({ status: 502 }), 'status 502');
  // The reason is capped so a long upstream message cannot flood the ledger.
  assert.equal(shortReason({ status: 400, body: { message: 'x'.repeat(500) } }).length, 200);
});

test('rollbackSummary counts successes, failures and skips honestly', () => {
  const steps = [{ seq: 1 }, { seq: 2 }, { seq: 3 }, { seq: 4 }];
  const partial = rollbackSummary({
    steps,
    outcomes: [
      { seq: 4, state: 'FAILED' },
      { seq: 3, state: 'APPLIED' },
      { seq: 2, state: 'APPLIED' },
      { seq: 1, state: 'SKIPPED' },
    ],
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.reversed, 2); // successes only, not 4 attempts
  assert.equal(partial.failed, 1);
  assert.equal(partial.skipped, 1);
  assert.equal(partial.total, 4);

  const full = rollbackSummary({
    steps,
    outcomes: steps.map((item) => ({ seq: item.seq, state: 'APPLIED' })),
  });
  assert.equal(full.ok, true);
  assert.equal(full.reversed, 4);
  assert.equal(full.failed, 0);
});
