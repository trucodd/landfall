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
