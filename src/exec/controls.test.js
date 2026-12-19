import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHalted,
  approvalPolicy,
  sodViolation,
  rubberStamp,
  approvalLatencyMs,
  computePlanHash,
  haltKey,
  escalationKey,
  escalateFlag,
  blastRadiusFacts,
  resolveEffectivePolicy,
  RUBBER_STAMP_MS,
} from './controls.js';

test('isHalted respects env override and kvs flag', () => {
  assert.equal(isHalted('1', false), true);
  assert.equal(isHalted('true', false), true);
  assert.equal(isHalted('0', true), false); // env override wins
  assert.equal(isHalted(undefined, true), true);
  assert.equal(isHalted(undefined, false), false);
  assert.equal(isHalted('', 'true'), true);
});

test('approvalPolicy defaults to REQUESTER_ONLY', () => {
  assert.equal(approvalPolicy(undefined), 'REQUESTER_ONLY');
  assert.equal(approvalPolicy('nope'), 'REQUESTER_ONLY');
  assert.equal(approvalPolicy('INDEPENDENT'), 'INDEPENDENT');
  assert.equal(approvalPolicy('independent'), 'INDEPENDENT');
});

test('sodViolation detects same identity', () => {
  assert.equal(sodViolation({ requestedBy: 'u1', approvedBy: 'u1' }), true);
  assert.equal(sodViolation({ requestedBy: 'u1', approvedBy: 'u2' }), false);
  assert.equal(sodViolation({ requestedBy: null, approvedBy: 'u2' }), false);
});

test('rubberStamp flags fast approval on elevated risk only', () => {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const fast = new Date(base + 1000).toISOString();
  const slow = new Date(base + 20000).toISOString();
  const created = new Date(base).toISOString();
  assert.equal(rubberStamp({ approvedAt: fast, createdAt: created, maxTier: 'MEDIUM' }), true);
  assert.equal(rubberStamp({ approvedAt: fast, createdAt: created, maxTier: 'IRREVERSIBLE' }), true);
  assert.equal(rubberStamp({ approvedAt: slow, createdAt: created, maxTier: 'MEDIUM' }), false);
  assert.equal(rubberStamp({ approvedAt: fast, createdAt: created, maxTier: 'LOW' }), false);
  assert.equal(rubberStamp({ approvedAt: null, createdAt: created, maxTier: 'MEDIUM' }), false);
  assert.equal(RUBBER_STAMP_MS, 10000);
});

test('approvalLatencyMs returns delta or null', () => {
  const created = '2026-01-01T00:00:00.000Z';
  const approved = '2026-01-01T00:00:05.000Z';
  assert.equal(approvalLatencyMs({ approvedAt: approved, createdAt: created }), 5000);
  assert.equal(approvalLatencyMs({ approvedAt: null, createdAt: created }), null);
});

test('computePlanHash is stable and detects tamper (TOCTOU)', () => {
  const writes = [
    { seq: 1, type: 'JIRA_TRANSITION', product: 'jira', target: 'A-1', risk: 'MEDIUM', diff: { from: 'To Do', to: 'In Progress' } },
    { seq: 2, type: 'CONFLUENCE_APPEND', product: 'confluence', target: '123', risk: 'MEDIUM', diff: { section: 'Delivery' } },
  ];
  const a = computePlanHash(writes);
  const b = computePlanHash(JSON.parse(JSON.stringify(writes)));
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);

  const tampered = JSON.parse(JSON.stringify(writes));
  tampered[0].target = 'A-2';
  assert.notEqual(computePlanHash(tampered), a);

  const reordered = [writes[1], writes[0]];
  assert.notEqual(computePlanHash(reordered), a);

  assert.equal(computePlanHash([]), computePlanHash([]));
});

test('haltKey is namespaced', () => {
  assert.equal(haltKey('site-1'), 'lf:halt:site-1');
  assert.equal(haltKey(), 'lf:halt:default');
});

test('escalation setting is namespaced and defaults to OFF', () => {
  assert.equal(escalationKey(), 'lf:escalate:default');
  assert.equal(escalationKey('site-1'), 'lf:escalate:site-1');
  assert.equal(escalateFlag(undefined), false);
  assert.equal(escalateFlag(false), false);
  assert.equal(escalateFlag('false'), false);
  assert.equal(escalateFlag(true), true);
  assert.equal(escalateFlag('true'), true);
});

test('resolveEffectivePolicy with escalation OFF keeps REQUESTER_ONLY', () => {
  // This is the default: solo testers are never blocked, even at HIGH.
  assert.deepEqual(
    resolveEffectivePolicy({
      basePolicy: 'REQUESTER_ONLY',
      blastRadiusTier: 'HIGH',
      escalateHighBlastRadius: false,
    }),
    { effectivePolicy: 'REQUESTER_ONLY', escalated: false }
  );
});

test('resolveEffectivePolicy with escalation ON only upgrades HIGH', () => {
  assert.deepEqual(
    resolveEffectivePolicy({
      basePolicy: 'REQUESTER_ONLY',
      blastRadiusTier: 'HIGH',
      escalateHighBlastRadius: true,
    }),
    {
      effectivePolicy: 'INDEPENDENT',
      escalated: true,
      reason: 'HIGH blast radius escalated to independent approval',
    }
  );
  for (const tier of ['LOW', 'MEDIUM']) {
    assert.deepEqual(
      resolveEffectivePolicy({
        basePolicy: 'REQUESTER_ONLY',
        blastRadiusTier: tier,
        escalateHighBlastRadius: true,
      }),
      { effectivePolicy: 'REQUESTER_ONLY', escalated: false }
    );
  }
});

test('resolveEffectivePolicy preserves an explicit INDEPENDENT base policy', () => {
  assert.deepEqual(
    resolveEffectivePolicy({
      basePolicy: 'INDEPENDENT',
      blastRadiusTier: 'LOW',
      escalateHighBlastRadius: false,
    }),
    { effectivePolicy: 'INDEPENDENT', escalated: false }
  );
});

test('blastRadiusFacts computes the tier and guards missing sections/owners', () => {
  // An empty bundle is LOW with zero counts - no crash on missing sections.
  assert.deepEqual(blastRadiusFacts({}), {
    tier: 'LOW', blockers: 0, specs: 0, goals: 0, owners: 0,
  });
  // Any goal is HIGH; sections.user may be absent (owners simply stays 0).
  const high = blastRadiusFacts({
    sections: { specs: [{ id: 's1' }, { id: 's2' }], blockers: [{ id: 'b1' }], goals: [{ id: 'g1' }] },
  });
  assert.equal(high.tier, 'HIGH');
  assert.equal(high.specs, 2);
  assert.equal(high.blockers, 1);
  assert.equal(high.owners, 0);
  // Two combined items is MEDIUM.
  assert.equal(
    blastRadiusFacts({ sections: { specs: [{ id: 's1' }], blockers: [{ id: 'b1' }] } }).tier,
    'MEDIUM'
  );
});
