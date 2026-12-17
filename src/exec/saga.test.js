// P5-1 acceptance: per-state allowlist from spec Section 5.3.
// The saga module imports the Forge SDKs at load time, but these checks
// only exercise the pure allowlist table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertStateAction } from './saga.js';

test('no state may invoke a write primitive except EXECUTING', () => {
  assert.throws(() => assertStateAction('AWAITING_APPROVAL', 'write'));
  assert.throws(() => assertStateAction('FAILED', 'write'));
  assert.throws(() => assertStateAction('VERIFYING', 'write'));
  assert.throws(() => assertStateAction('COMPLETED', 'write'));
  assert.doesNotThrow(() => assertStateAction('EXECUTING', 'write'));
});

test('deferred steps are ledger-only bookkeeping inside EXECUTING', () => {
  assert.doesNotThrow(() => assertStateAction('EXECUTING', 'defer'));
  assert.throws(() => assertStateAction('AWAITING_APPROVAL', 'defer'));
  assert.throws(() => assertStateAction('COMPLETED', 'defer'));
});

test('no state may mutate the plan after COMPLETED', () => {
  assert.throws(() => assertStateAction('COMPLETED', 'write'));
  assert.throws(() => assertStateAction('COMPLETED', 'defer'));
});

// P9-6: the VERIFYING allowlist entry now has a real consumer, but it must
// never become a back door for a second write.
test('VERIFYING permits only verification, never a product write', () => {
  assert.doesNotThrow(() => assertStateAction('VERIFYING', 'verify'));
  assert.throws(() => assertStateAction('VERIFYING', 'write'));
  assert.throws(() => assertStateAction('VERIFYING', 'defer'));
});
