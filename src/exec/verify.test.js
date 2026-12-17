// P9-6 acceptance: verification checks are derived from executed steps only,
// and a run can only reach COMPLETED when every check passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVerificationChecks,
  observeCheck,
  allChecksPass,
} from './verify.js';

const plan = {
  runId: 'lfl-run-1',
  issueKey: 'PAY-247',
  writes: [
    {
      seq: 1, type: 'update-issue-fields', target: 'ari:cloud:jira::issue/PAY-247',
      diff: { labels: ['landfall-managed'] },
    },
    {
      seq: 2, type: 'transition-issue', target: 'ari:cloud:jira::issue/PAY-247',
      diff: { to: 'In Progress' },
    },
    {
      seq: 3, type: 'post-comment', target: 'ari:cloud:jira::issue/PAY-247',
      diff: {},
    },
    {
      seq: 4, type: 'update-page-section',
      target: 'ari:cloud:confluence::page/123',
      diff: { section: 'Retry semantics' },
    },
    {
      seq: 5, type: 'create-branch', target: 'bitbucket:demo', deferred: true,
    },
  ],
};

const results = [
  { seq: 1, state: 'OK' },
  { seq: 2, state: 'OK' },
  { seq: 3, state: 'REPLAY' },
  { seq: 4, state: 'OK' },
  { seq: 5, state: 'DEFERRED' },
];

const outcomes = {
  4: { before: { version: 7 }, after: { version: 8 } },
};

test('buildVerificationChecks covers only real, executed effects', () => {
  const checks = buildVerificationChecks({ plan, results, outcomes });
  assert.deepEqual(checks.map((check) => check.name), [
    'ISSUE_LABELS', 'ISSUE_STATUS', 'PAGE_VERSION',
  ]);
  assert.deepEqual(checks[0].expected, ['landfall-managed']);
  assert.equal(checks[1].expected, 'In Progress');
  assert.equal(checks[2].expected, 8);
  assert.equal(checks[2].pageId, '123');
});

test('deferred and non-OK steps are excluded from verification', () => {
  const checks = buildVerificationChecks({
    plan,
    results: [
      { seq: 1, state: 'OK' },
      { seq: 2, state: 'DEFERRED' },
      { seq: 3, state: 'FAILED' },
      { seq: 4, state: 'DEFERRED' },
      { seq: 5, state: 'DEFERRED' },
    ],
    outcomes,
  });
  assert.deepEqual(checks.map((check) => check.name), ['ISSUE_LABELS']);
});

test('a missing cache still derives the expected version from before+1', () => {
  const checks = buildVerificationChecks({
    plan,
    results,
    outcomes: { 4: { before: { version: 2 } } },
  });
  assert.equal(checks.find((check) => check.name === 'PAGE_VERSION').expected, 3);
});

test('observeCheck compares labels, status and page version strictly', () => {
  const labels = observeCheck({ name: 'ISSUE_LABELS', expected: ['landfall-managed'] }, {
    labels: ['landfall-managed', 'other'],
  });
  assert.equal(labels.ok, true);
  assert.deepEqual(labels.actual, ['landfall-managed', 'other']);

  const status = observeCheck({ name: 'ISSUE_STATUS', expected: 'In Progress' }, {
    status: 'Done',
  });
  assert.equal(status.ok, false);
  assert.equal(status.actual, 'Done');

  const page = observeCheck(
    { name: 'PAGE_VERSION', expected: 8, pageId: '123' },
    { pageVersion: 7 }
  );
  assert.equal(page.ok, false);
  assert.equal(page.actual, 7);
  assert.equal(page.pageId, '123');
});

test('unreadable effects fail their checks instead of passing', () => {
  assert.equal(observeCheck({ name: 'ISSUE_STATUS', expected: 'In Progress' }, {}).ok, false);
  assert.equal(observeCheck({ name: 'ISSUE_LABELS', expected: ['x'] }, {}).ok, false);
  assert.equal(observeCheck({ name: 'PAGE_VERSION', expected: 8 }, {}).ok, false);
  assert.equal(observeCheck({ name: 'PAGE_VERSION', expected: null }, { pageVersion: 8 }).ok, false);
});

test('allChecksPass requires at least one check and no mismatches', () => {
  assert.equal(allChecksPass([]), false);
  assert.equal(allChecksPass([{ ok: true }, { ok: false }]), false);
  assert.equal(allChecksPass([{ ok: true }, { ok: true }]), true);
});
