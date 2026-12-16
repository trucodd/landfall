// P5-1 acceptance: approval gating is scoped, single-use, expiring and signed
// by the requesting user. Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildApproval,
  signApproval,
  isApprovalValid,
  consumeApproval,
  APPROVAL_TTL_MS,
} from './approval.js';

const now = Date.parse('2026-12-16T12:00:00.000Z');
const verdict = { band: 'GO', score: 92 };
const plan = {
  writes: [
    { seq: 1, type: 'update-issue-fields', target: 'ari:issue/1', risk: 'LOW', evidence: ['ari:spec/1'] },
    { seq: 2, type: 'update-page-section', target: 'ari:page/2', risk: 'MEDIUM', evidence: [] },
  ],
  products: ['jira', 'confluence'],
};

function pending() {
  return buildApproval({
    runId: 'lfl-run-1',
    issueKey: 'LFL-1',
    accountId: 'acc-123',
    verdict,
    plan,
    now,
  });
}

test('approval card explains all six elements and is single-use with 15-minute expiry', () => {
  const approval = pending();
  assert.equal(approval.state, 'pending');
  assert.equal(typeof approval.intent, 'string');
  assert.equal(approval.actions.length, 2);
  assert.deepEqual(approval.scope.targets, ['ari:issue/1', 'ari:page/2']);
  assert.equal(approval.risk.score, 92);
  assert.ok(approval.evidence.includes('ari:spec/1'));
  assert.equal(approval.control.singleUse, true);
  assert.equal(approval.control.usesRemaining, 1);
  assert.equal(Date.parse(approval.control.expiresAt) - now, APPROVAL_TTL_MS);
});

test('only the requesting user can sign a pending approval', () => {
  assert.throws(() => signApproval(pending(), 'acc-999', now), /requesting user/);
  const signed = signApproval(pending(), 'acc-123', now);
  assert.equal(signed.state, 'approved');
  assert.ok(signed.signature);
});

test('signature is valid only for the signed user and plan', () => {
  const signed = signApproval(pending(), 'acc-123', now);
  assert.equal(isApprovalValid(signed, 'acc-123', now), true);
  assert.equal(isApprovalValid(signed, 'acc-999', now), false);
  assert.equal(isApprovalValid(signed, 'acc-123', now + APPROVAL_TTL_MS + 1), false);
});

test('a consumed approval cannot authorise a second execution', () => {
  const signed = signApproval(pending(), 'acc-123', now);
  const used = consumeApproval(signed);
  assert.equal(used.state, 'used');
  assert.equal(used.control.usesRemaining, 0);
  assert.equal(isApprovalValid(used, 'acc-123', now), false);
});

test('tampered or pending approvals are rejected', () => {
  const signed = signApproval(pending(), 'acc-123', now);
  const tampered = { ...signed, scope: { ...signed.scope, targets: ['ari:evil'] } };
  assert.equal(isApprovalValid(tampered, 'acc-123', now), false); // signature also binds scope
  assert.equal(isApprovalValid(pending(), 'acc-123', now), false);
  assert.equal(isApprovalValid({ ...signed, state: 'denied' }, 'acc-123', now), false);
});
