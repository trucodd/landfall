// P9-1 acceptance: the pure authority classifier and conflict detector.
// No Forge SDK is involved; these tests run with `npm test`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAuthority,
  detectConflict,
  isCanonicalOverride,
  toTimestamp,
  FIXTURES,
} from './conflict.js';

test('classifyAuthority recognises specs, ADRs and neutral pages', () => {
  assert.equal(classifyAuthority(FIXTURES.oldSpec.title, FIXTURES.oldSpec.labels), 'spec');
  assert.equal(classifyAuthority(FIXTURES.newerAdr.title, FIXTURES.newerAdr.labels), 'decision');
  assert.equal(classifyAuthority(FIXTURES.unrelated.title, FIXTURES.unrelated.labels), 'other');
  // Label-only classification keeps terse titles working.
  assert.equal(classifyAuthority('ADR-014', ['adr']), 'decision');
  assert.equal(classifyAuthority('Delivery notes', ['spec']), 'spec');
  // The bare word "decision" in prose is not enough to classify a decision.
  assert.equal(classifyAuthority('Spec discussing a decision'), 'spec');
});

test('toTimestamp accepts ISO strings, numbers and dates, rejects junk', () => {
  const expected = Date.parse('2026-11-01T00:00:00.000Z');
  assert.equal(toTimestamp('2026-11-01T00:00:00.000Z'), expected);
  assert.equal(toTimestamp(expected), expected);
  assert.equal(toTimestamp(new Date(expected)), expected);
  assert.equal(toTimestamp('not a date'), null);
  assert.equal(toTimestamp(undefined), null);
});

test('spec + strictly newer ADR fires with both ARIs and both timestamps', () => {
  const conflict = detectConflict([FIXTURES.oldSpec, FIXTURES.newerAdr]);
  assert.ok(conflict, 'expected a conflict');
  assert.deepEqual(conflict.sources, [FIXTURES.oldSpec.id, FIXTURES.newerAdr.id]);
  assert.equal(conflict.updatedAt.older, FIXTURES.oldSpec.updatedAt);
  assert.equal(conflict.updatedAt.newer, FIXTURES.newerAdr.updatedAt);
  assert.match(conflict.reason, /newer decision/i);
});

test('ADR older than the spec does not fire', () => {
  const conflict = detectConflict([FIXTURES.oldSpec, FIXTURES.olderAdr]);
  assert.equal(conflict, null);
});

test('equal timestamps do not fire because the decision must be strictly newer', () => {
  const sameTime = FIXTURES.newerAdr.updatedAt;
  const conflict = detectConflict([
    { ...FIXTURES.oldSpec, updatedAt: sameTime },
    { ...FIXTURES.newerAdr, updatedAt: sameTime },
  ]);
  assert.equal(conflict, null);
});

test('two specs, two decisions, or neutral pages never fire', () => {
  assert.equal(detectConflict([FIXTURES.oldSpec, FIXTURES.newerSpec]), null);
  assert.equal(detectConflict([FIXTURES.newerAdr, FIXTURES.olderAdr]), null);
  assert.equal(detectConflict([FIXTURES.oldSpec, FIXTURES.unrelated]), null);
});

test('entries without an id or usable timestamp are ignored', () => {
  assert.equal(detectConflict([
    { ...FIXTURES.oldSpec, id: null },
    FIXTURES.newerAdr,
  ]), null);
  assert.equal(detectConflict([
    { ...FIXTURES.oldSpec, updatedAt: 'invalid' },
    FIXTURES.newerAdr,
  ]), null);
});

test('different issues do not produce a conflict', () => {
  assert.equal(detectConflict([
    FIXTURES.oldSpec,
    { ...FIXTURES.otherIssue, issueKey: 'PAY-999' },
  ]), null);
});

test('canonical override clears the conflict only for a real source', () => {
  const specs = [FIXTURES.oldSpec, FIXTURES.newerAdr];
  assert.equal(detectConflict(specs, FIXTURES.newerAdr.id), null);
  assert.equal(detectConflict(specs, FIXTURES.oldSpec.id), null);
  assert.equal(detectConflict(specs, FIXTURES.newerSpec.id)?.sources.length, 2);
  assert.equal(isCanonicalOverride(specs, FIXTURES.newerAdr.id), true);
  assert.equal(isCanonicalOverride(specs, FIXTURES.newerSpec.id), false);
  assert.equal(isCanonicalOverride(specs, null), false);
});

test('detectConflict is deterministic for the same input', () => {
  const specs = [FIXTURES.newerAdr, FIXTURES.oldSpec, FIXTURES.unrelated];
  assert.deepEqual(detectConflict(specs), detectConflict(specs));
});

// Regression (Wave 1 polish): the live seeded LF-19 bundle carried two spec
// rows with the exact seeded titles. The spec declares "Last reviewed:
// 2025-06-01" (so its effective timestamp is that review date) and the ADR
// page was created right after it (strictly newer version.when). The pair
// must still fire SPEC_CONFLICT.
test('the exact seeded LF-19 titles produce a spec-vs-newer-ADR conflict', () => {
  const spec = {
    id: 'ari:cloud:confluence::page/4947969',
    title: '[Landfall Demo · LF-19] Payouts v2 Integration Spec',
    labels: ['landfall-demo-seed'],
    updatedAt: '2025-06-01T00:00:00.000Z',
    issueKey: 'LF-19',
  };
  const adr = {
    id: 'ari:cloud:confluence::page/4685827',
    title: '[Landfall Demo · LF-19] ADR-014 Exactly-once retry semantics',
    labels: ['landfall-demo-seed'],
    updatedAt: '2026-12-16T00:00:00.000Z',
    issueKey: 'LF-19',
  };
  assert.equal(classifyAuthority(spec.title, spec.labels), 'spec');
  assert.equal(classifyAuthority(adr.title, adr.labels), 'decision');
  const conflict = detectConflict([spec, adr]);
  assert.ok(conflict, 'expected the seeded spec/ADR pair to conflict');
  assert.deepEqual(conflict.sources, [spec.id, adr.id]);
  assert.equal(conflict.updatedAt.older, spec.updatedAt);
  assert.equal(conflict.updatedAt.newer, adr.updatedAt);
});
