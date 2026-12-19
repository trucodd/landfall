// Plan tests for the bbConfigured switch: the two Bitbucket steps must be
// DEFERRED on Jira-only installs and executable once a companion is saved.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionPlan, LANDFALL_BRANCH } from './plan.js';

function base() {
  return {
    bundle: {
      runId: 'run-1',
      issueKey: 'LFL-1',
      sections: { specs: [{ id: 'ari:cloud:confluence::page/12345' }] },
    },
    verdict: { band: 'GO', score: 95 },
    issueKey: 'LFL-1',
  };
}

function bitbucketSteps(plan) {
  return plan.writes.filter((step) => step.product === 'bitbucket');
}

test('Jira-only installs defer both Bitbucket steps exactly as before', () => {
  const plan = buildExecutionPlan(base());
  const [branch, pr] = bitbucketSteps(plan);
  assert.equal(plan.writes.length, 6);
  assert.equal(branch.type, 'create-branch');
  assert.equal(pr.type, 'create-pr-draft');
  assert.equal(branch.deferred, true);
  assert.equal(pr.deferred, true);
  assert.ok(branch.deferReason);
  assert.ok(pr.deferReason);
  assert.equal(pr.inverse.type, 'decline-and-delete-pr');
  assert.equal(plan.summary, 'Prepared 6 writes (2 deferred)');
});

test('a configured companion makes both Bitbucket steps executable', () => {
  const plan = buildExecutionPlan({ ...base(), bbConfigured: true });
  const [branch, pr] = bitbucketSteps(plan);
  assert.equal(branch.deferred, false);
  assert.equal(pr.deferred, false);
  assert.equal(branch.deferReason, undefined);
  assert.equal(pr.deferReason, undefined);
  assert.equal(branch.diff.branch, LANDFALL_BRANCH);
  assert.equal(pr.diff.branch, LANDFALL_BRANCH);
  // LIFO: decline the PR first, then delete the branch created by step 5.
  assert.equal(pr.inverse.type, 'decline-pr');
  assert.equal(branch.inverse.type, 'delete-branch');
  assert.equal(plan.summary, 'Prepared 6 writes (0 deferred)');
});

test('the four site-scoped steps do not change with bbConfigured', () => {
  const before = buildExecutionPlan(base()).writes.slice(0, 4);
  const after = buildExecutionPlan({ ...base(), bbConfigured: true }).writes.slice(0, 4);
  assert.deepEqual(after, before);
});

test('Bitbucket step targets fall back to the saved companion repo', () => {
  const saved = buildExecutionPlan({ ...base(), bbConfigured: true, bbRepo: 'acme/widgets' });
  const [branch, pr] = bitbucketSteps(saved);
  // A readable target is what the rollback stack uses to keep the steps.
  assert.equal(branch.target, 'bitbucket:acme/widgets');
  assert.equal(pr.target, 'bitbucket:acme/widgets');

  // An explicit repo argument still wins over the saved setting.
  const explicit = buildExecutionPlan({
    ...base(),
    bbConfigured: true,
    bbRepo: 'acme/widgets',
    repo: 'other/repo',
  });
  assert.equal(bitbucketSteps(explicit)[0].target, 'bitbucket:other/repo');
});
