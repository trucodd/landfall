import test from 'node:test';
import assert from 'node:assert/strict';
import { capEvents } from './ledger.js';

test('capEvents returns all rows when under limit', () => {
  const rows = [{ seq: 1 }, { seq: 2 }];
  const out = capEvents(rows, 100);
  assert.equal(out.truncated, false);
  assert.equal(out.events.length, 2);
  assert.equal(out.totalEvents, 2);
});

test('capEvents truncates and reports total', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ seq: i + 1 }));
  const out = capEvents(rows, 3);
  assert.equal(out.truncated, true);
  assert.deepEqual(out.events.map((r) => r.seq), [1, 2, 3]);
  assert.equal(out.totalEvents, 5);
  assert.equal(out.cap, 3);
});

test('capEvents handles no limit', () => {
  const rows = [{ seq: 1 }];
  const out = capEvents(rows, undefined);
  assert.equal(out.truncated, false);
  assert.equal(out.cap, null);
});
