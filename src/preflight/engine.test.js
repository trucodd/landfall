// P4-1 acceptance: every hard gate fires on its fixture, and the score bands
// produce GO / CONDITIONAL_GO / NO_GO at their exact boundaries.
// Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, GO_SCORE, CONDITIONAL_SCORE } from './engine.js';

function bundle(overrides = {}) {
  return {
    runId: 'lfl-test-run',
    issueKey: 'LFL-1',
    capturedAt: '2026-12-16T00:00:00.000Z',
    conflict: null,
    sections: {
      blockers: [],
      specs: [{ id: 'ari:cloud:confluence::page/123' }],
      goals: [],
      pullRequests: [],
      workItem: [{ id: 'ari:cloud:jira::issue/LFL-1' }],
      user: [],
    },
    findings: [],
    ...overrides,
  };
}

function facts(overrides = {}) {
  return {
    blockers: [],
    acceptanceCriteria: ['The retry is idempotent'],
    duplicates: [],
    specStale: false,
    specEvidence: [],
    userCanWriteJira: true,
    elevatedWrites: 0,
    unverified: [],
    ...overrides,
  };
}

function plan(overrides = {}) {
  return { writes: [], products: [], draftCriteria: [], ...overrides };
}

function checks(verdict) {
  return verdict.findings.map((item) => item.check);
}

test('band constants match the spec', () => {
  assert.equal(GO_SCORE, 85);
  assert.equal(CONDITIONAL_SCORE, 70);
});

test('GO: clean inputs produce GO with an unsigned plan', () => {
  const verdict = evaluate({ bundle: bundle(), facts: facts(), plan: plan() });
  assert.equal(verdict.band, 'GO');
  assert.equal(verdict.score, 100);
  assert.equal(verdict.planApproved, false);
  assert.equal(verdict.findings.length, 0);
});

test('hard gate: open dependency with RESOLVE_BLOCKER recovery', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ blockers: [{ id: 'BLOCK-1', done: false }] }),
    plan: plan(),
  });
  assert.equal(verdict.band, 'NO_GO');
  const found = verdict.findings.find((item) => item.check === 'DEPENDENCY');
  assert.equal(found.severity, 'HARD_GATE');
  assert.deepEqual(found.evidence, ['BLOCK-1']);
  assert.equal(found.recovery.kind, 'RESOLVE_BLOCKER');
});

test('hard gate: missing spec with LINK_SPEC recovery', () => {
  const verdict = evaluate({
    bundle: bundle({ sections: { ...bundle().sections, specs: [] } }),
    facts: facts(),
    plan: plan(),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.equal(verdict.findings.find((item) => item.check === 'SPEC_MISSING').recovery.kind, 'LINK_SPEC');
});

test('hard gate: spec conflict with RESOLVE_CONFLICT recovery', () => {
  const verdict = evaluate({
    bundle: bundle({ conflict: { sources: ['ari:a', 'ari:b'] } }),
    facts: facts(),
    plan: plan(),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.equal(verdict.findings.find((item) => item.check === 'SPEC_CONFLICT').recovery.kind, 'RESOLVE_CONFLICT');
});

test('hard gate: missing acceptance criteria with APPLY_CRITERIA recovery', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ acceptanceCriteria: [] }),
    plan: plan({ draftCriteria: ['Given X, when Y, then Z'] }),
  });
  assert.equal(verdict.band, 'NO_GO');
  const found = verdict.findings.find((item) => item.check === 'ACCEPTANCE_CRITERIA');
  assert.equal(found.recovery.kind, 'APPLY_CRITERIA');
  assert.deepEqual(found.recovery.payload.draft, ['Given X, when Y, then Z']);
});

test('hard gate: unverified Jira write permission', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ userCanWriteJira: false }),
    plan: plan({ writes: [{ product: 'jira', target: 'LFL-1', risk: 'LOW' }] }),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.ok(checks(verdict).includes('PERMISSION'));
});

test('hard gate: budget cap rejects, never truncates', () => {
  const writes = Array.from({ length: 11 }, (_, index) => ({
    product: 'jira', target: `LFL-${index}`, risk: 'LOW',
  }));
  const verdict = evaluate({ bundle: bundle(), facts: facts(), plan: plan({ writes }) });
  assert.equal(verdict.band, 'NO_GO');
  assert.ok(checks(verdict).includes('BUDGET'));
});

test('hard gate: irreversible write is never plannable', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts(),
    plan: plan({ writes: [{ product: 'jira', target: 'LFL-1', risk: 'IRREVERSIBLE' }] }),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.ok(checks(verdict).includes('RISK'));
});

test('hard gate: organisation data policy blocks the plan', () => {
  const verdict = evaluate({
    bundle: bundle({ findings: [{ check: 'DATA_POLICY', anyContentBlocked: true, evidence: ['space-1'] }] }),
    facts: facts(),
    plan: plan(),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.ok(checks(verdict).includes('DATA_POLICY'));
});

test('hard gate: bundle loss is not trusted as an empty result', () => {
  const verdict = evaluate({
    bundle: bundle({ findings: [{ check: 'BUNDLE_LOSS', evidence: ['specs'] }] }),
    facts: facts(),
    plan: plan(),
  });
  assert.equal(verdict.band, 'NO_GO');
  assert.ok(checks(verdict).includes('BUNDLE_LOSS'));
});

test('deductions: stale spec removes 20 points', () => {
  const verdict = evaluate({ bundle: bundle(), facts: facts({ specStale: true }), plan: plan() });
  assert.equal(verdict.score, 80);
  assert.equal(verdict.band, 'CONDITIONAL_GO');
  assert.equal(verdict.findings.find((item) => item.check === 'SPEC_STALE').points, 20);
});

test('deductions: duplicate work removes 20 points and cites evidence', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ duplicates: ['ari:pr/1'] }),
    plan: plan(),
  });
  assert.equal(verdict.score, 80);
  assert.deepEqual(verdict.findings.find((item) => item.check === 'DUPLICATE').evidence, ['ari:pr/1']);
});

test('band boundary: 85 is GO', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ deductions: [{ check: 'STALE', points: 15 }] }),
    plan: plan(),
  });
  assert.equal(verdict.score, 85);
  assert.equal(verdict.band, 'GO');
});

test('band boundary: 70 is CONDITIONAL_GO', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ deductions: [{ check: 'STALE', points: 30 }] }),
    plan: plan(),
  });
  assert.equal(verdict.score, 70);
  assert.equal(verdict.band, 'CONDITIONAL_GO');
});

test('band boundary: below 70 is NO_GO without a hard gate', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ deductions: [{ check: 'STALE', points: 31 }] }),
    plan: plan(),
  });
  assert.equal(verdict.score, 69);
  assert.equal(verdict.band, 'NO_GO');
});

test('a hard gate overrides an otherwise high score', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({
      specStale: true,
      blockers: [{ id: 'BLOCK-1', done: false }],
    }),
    plan: plan(),
  });
  assert.equal(verdict.score, 80);
  assert.equal(verdict.band, 'NO_GO');
});

test('unverified reads appear as INFO findings without changing the score', () => {
  const verdict = evaluate({
    bundle: bundle(),
    facts: facts({ unverified: ['Spec freshness not verified'] }),
    plan: plan(),
  });
  assert.equal(verdict.score, 100);
  assert.equal(verdict.band, 'GO');
  assert.equal(verdict.findings.find((item) => item.check === 'UNVERIFIED').severity, 'INFO');
});
