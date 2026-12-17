// P9-7 acceptance: compensation rows are keyed by the saga step id, carry the
// recorded inverse, and only ever move PENDING -> APPLIED/SKIPPED.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compensationKey,
  compensationStepId,
  buildRollbackPayload,
  assertCompensationStatus,
  idemKey,
} from './ledger.js';

test('compensation key is derived from the saga step id without colliding', () => {
  const stepId = idemKey('lfl-run-1', 'update-issue-fields', 1, 'ari:issue/PAY-247');
  const key = compensationKey(stepId);
  assert.equal(key, `lf:idem:comp:${stepId}`);
  assert.equal(key, compensationKey(stepId));
  assert.notEqual(key, compensationKey(`${stepId}-other`));
});

test('buildRollbackPayload records the inverse and the plan diff', () => {
  const step = {
    seq: 2,
    type: 'update-page-section',
    target: 'ari:cloud:confluence::page/123',
    inverse: { type: 'restore-page-version' },
    diff: { section: 'Retry semantics' },
  };
  const payload = buildRollbackPayload(step, null);
  assert.deepEqual(payload.inverse, { type: 'restore-page-version' });
  assert.deepEqual(payload.diff, { section: 'Retry semantics' });
  assert.equal(payload.target, step.target);
  assert.equal(payload.before, null);
});

test('a cached before-state is preserved for the rollback reader', () => {
  const payload = buildRollbackPayload(
    { inverse: { type: 'restore-issue-fields' } },
    { before: ['old-label'] }
  );
  assert.deepEqual(payload.before, ['old-label']);
  assert.deepEqual(buildRollbackPayload({}, null), {
    inverse: null, before: null, diff: null, target: null,
  });
});

test('only PENDING, APPLIED and SKIPPED are valid statuses', () => {
  assert.equal(assertCompensationStatus('PENDING'), 'PENDING');
  assert.equal(assertCompensationStatus('APPLIED'), 'APPLIED');
  assert.equal(assertCompensationStatus('SKIPPED'), 'SKIPPED');
  for (const bad of ['COMPLETED', 'FAILED', 'pending', '', null]) {
    assert.throws(() => assertCompensationStatus(bad), /Invalid compensation status/);
  }
});

test('the saga step id fits the 64-character table column exactly', () => {
  const key = idemKey('lfl-run-1', 'update-issue-fields', 1, 'ari:issue/PAY-247');
  assert.equal(key.length, 72, 'the raw saga idem key is too long for the column');
  const stepId = compensationStepId(key);
  assert.equal(stepId.length, 64);
  assert.equal(stepId, compensationStepId(key), 'saga and rollback derive the same id');
  assert.notEqual(stepId, compensationStepId(`${key}-other`));
});
