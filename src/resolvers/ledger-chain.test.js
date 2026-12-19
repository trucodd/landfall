// Unit tests for the zero-DDL SHA-256 hash-chain helper.
//
// These import only the pure module (node:crypto + plain functions), so no
// Forge runtime, SQL client or KVS stub is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENESIS_HASH,
  computeEventHash,
  truncateHash,
  verifyLedgerChain,
} from './ledger-chain.js';

const HEX64 = /^[0-9a-f]{64}$/;

// Build one row with sensible defaults; tests override just what they care
// about (event_id, seq, event_type, payload, outcome ...).
function ledgerRow(overrides = {}) {
  return {
    event_id: 'e1',
    run_id: 'lfl-run-1',
    seq: 1,
    event_type: 'STATE',
    payload: {},
    duration_ms: null,
    outcome: null,
    created_at: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

// Produce a genuinely chained list: each row carries the prevHash it links to
// and the eventHash computed over its own body, exactly like
// appendLedgerEvent({ chainHashes: true }) writes them.
function chainedRows(specs) {
  let prevHash = GENESIS_HASH;
  return specs.map((spec, index) => {
    const base = ledgerRow({
      event_id: `e${index + 1}`,
      seq: index + 1,
      event_type: spec.event_type,
      payload: spec.payload || {},
      outcome: spec.outcome ?? null,
    });
    const eventHash = computeEventHash(prevHash, base);
    const rowWithStamps = {
      ...base,
      payload: { ...base.payload, prevHash, eventHash },
    };
    prevHash = eventHash;
    return rowWithStamps;
  });
}

const chainSpecs = [
  { event_type: 'STATE', payload: { from: null, to: 'ASSIGNED' } },
  { event_type: 'VERDICT', payload: { band: 'GO', score: 82 } },
  { event_type: 'WRITE_OK', payload: { step: 1, diff: { labels: ['landfall-managed'] } }, outcome: 'OK' },
];

test('computeEventHash is deterministic and ignores payload key order', () => {
  const a = ledgerRow({ payload: { band: 'GO', score: 82 } });
  const b = ledgerRow({ payload: { score: 82, band: 'GO' } });
  assert.equal(computeEventHash(GENESIS_HASH, a), computeEventHash(GENESIS_HASH, b));
  assert.match(computeEventHash(GENESIS_HASH, a), HEX64);
  // A different predecessor changes the digest.
  assert.notEqual(computeEventHash(GENESIS_HASH, a), computeEventHash('deadbeef', a));
});

test('computeEventHash excludes the prevHash/eventHash stamps from the payload', () => {
  const plain = ledgerRow({ payload: { band: 'GO' } });
  const stamped = ledgerRow({ payload: { band: 'GO', prevHash: 'x', eventHash: 'y' } });
  assert.equal(computeEventHash(GENESIS_HASH, plain), computeEventHash(GENESIS_HASH, stamped));
});

test('truncateHash returns the first 8 characters by default', () => {
  assert.equal(truncateHash('0123456789abcdef'), '01234567');
  assert.equal(truncateHash(''), '');
  assert.equal(truncateHash(null), '');
});

test('a valid hash chain verifies and exposes the root hash and per-event hashes', () => {
  const rows = chainedRows(chainSpecs);
  const result = verifyLedgerChain(rows);
  assert.equal(result.verified, true);
  assert.equal(result.eventCount, 3);
  assert.equal(result.chainedCount, 3);
  assert.equal(result.legacyCount, 0);
  assert.match(result.rootHash, HEX64);
  // The root is the last stored eventHash.
  assert.equal(result.rootHash, rows[2].payload.eventHash);
  // Every event id maps to a truncated digest for the UI Hash column.
  assert.deepEqual(Object.keys(result.hashesByEventId), ['e1', 'e2', 'e3']);
  for (const value of Object.values(result.hashesByEventId)) {
    assert.equal(value.length, 8);
  }
});

test('legacy rows without stored hashes chain deterministically and are reproducible', () => {
  const legacy = [
    ledgerRow({ event_id: 'l1', seq: 1, event_type: 'STATE', payload: { to: 'ASSIGNED' } }),
    ledgerRow({ event_id: 'l2', seq: 2, event_type: 'VERDICT', payload: { band: 'CONDITIONAL_GO' } }),
    ledgerRow({ event_id: 'l3', seq: 3, event_type: 'WRITE_OK', payload: { step: 1 }, outcome: 'OK' }),
  ];
  const first = verifyLedgerChain(legacy);
  const second = verifyLedgerChain(legacy);
  assert.equal(first.verified, true);
  assert.equal(first.chainedCount, 0);
  assert.equal(first.legacyCount, 3);
  assert.match(first.rootHash, HEX64);
  // Same input, same root hash: an auditor can reproduce an old run's root.
  assert.equal(first.rootHash, second.rootHash);
  // Any payload edit changes the reconstructed root.
  const edited = [{ ...legacy[1], payload: { band: 'GO' } }, ...legacy.slice(2)];
  assert.notEqual(verifyLedgerChain(edited).rootHash, first.rootHash);
});

test('a mixed run (legacy rows then chained rows) continues from the legacy head', () => {
  const legacyHead = [
    ledgerRow({ event_id: 'l1', seq: 1, event_type: 'STATE', payload: { to: 'ASSIGNED' } }),
  ];
  const legacyResult = verifyLedgerChain(legacyHead);
  // A new stamped row links to the root the legacy replay produced.
  const base = ledgerRow({ event_id: 'e2', seq: 2, event_type: 'VERDICT', payload: { band: 'GO' } });
  const eventHash = computeEventHash(legacyResult.rootHash, base);
  const rows = [
    ...legacyHead,
    { ...base, payload: { ...base.payload, prevHash: legacyResult.rootHash, eventHash } },
  ];
  const result = verifyLedgerChain(rows);
  assert.equal(result.verified, true);
  assert.equal(result.chainedCount, 1);
  assert.equal(result.legacyCount, 1);
  assert.equal(result.rootHash, eventHash);
});

test('a tampered payload is detected at the first changed event', () => {
  const rows = chainedRows(chainSpecs);
  // Change the VERDICT body after it was stamped: the stored eventHash no
  // longer matches the canonical content.
  const tampered = rows.map((row, index) => (
    index === 1 ? { ...row, payload: { ...row.payload, band: 'NO_GO' } } : row
  ));
  const result = verifyLedgerChain(tampered);
  assert.equal(result.verified, false);
  assert.equal(result.firstBrokenEventId, 'e2');
  assert.equal(result.firstBrokenIndex, 1);
  assert.match(result.reason, /eventHash mismatch/);
  // Only the events before the break have a trustworthy hash.
  assert.deepEqual(Object.keys(result.hashesByEventId), ['e1']);
});

test('a tampered stored hash is detected even when the payload body is intact', () => {
  const rows = chainedRows(chainSpecs);
  const forged = rows.map((row, index) => (
    index === 2
      ? { ...row, payload: { ...row.payload, eventHash: 'f'.repeat(64) } }
      : row
  ));
  const result = verifyLedgerChain(forged);
  assert.equal(result.verified, false);
  assert.equal(result.firstBrokenEventId, 'e3');
  assert.match(result.reason, /eventHash mismatch/);
});

test('a deleted row breaks the chain at the next surviving event', () => {
  const rows = chainedRows(chainSpecs);
  const withGap = [rows[0], rows[2]];
  const result = verifyLedgerChain(withGap);
  assert.equal(result.verified, false);
  assert.equal(result.firstBrokenEventId, 'e3');
  assert.match(result.reason, /hash-chain gap/);
});

test('reordered rows break the chain immediately', () => {
  const rows = chainedRows(chainSpecs);
  const reordered = [rows[1], rows[0], rows[2]];
  const result = verifyLedgerChain(reordered);
  assert.equal(result.verified, false);
  assert.equal(result.firstBrokenEventId, 'e2');
  assert.equal(result.firstBrokenIndex, 0);
  assert.match(result.reason, /hash-chain gap/);
});

test('a row carrying only one of the two stamps is a gap, not a valid event', () => {
  const rows = chainedRows(chainSpecs);
  const halfStamped = rows.map((row, index) => {
    if (index !== 1) return row;
    const payload = { ...row.payload };
    delete payload.prevHash;
    return { ...row, payload };
  });
  const result = verifyLedgerChain(halfStamped);
  assert.equal(result.verified, false);
  assert.equal(result.firstBrokenEventId, 'e2');
  assert.match(result.reason, /hash-chain gap/);
});

test('an empty ledger verifies with the genesis root', () => {
  const result = verifyLedgerChain([]);
  assert.equal(result.verified, true);
  assert.equal(result.eventCount, 0);
  assert.equal(result.rootHash, GENESIS_HASH);
  assert.deepEqual(result.hashesByEventId, {});
});

test('string payloads are parsed before hashing and verification', () => {
  // Ledger payloads can arrive as JSON strings from the SQL driver.
  const rows = chainedRows([{ event_type: 'STATE', payload: { to: 'ASSIGNED' } }]);
  const asString = rows.map((row) => ({ ...row, payload: JSON.stringify(row.payload) }));
  const result = verifyLedgerChain(asString);
  assert.equal(result.verified, true);
  assert.equal(result.rootHash, rows[0].payload.eventHash);
});
