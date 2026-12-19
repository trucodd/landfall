// Zero-DDL SHA-256 hash-chain tamper evidence for the Landfall ledger.
//
// Why a separate, pure module?
// ---------------------------
// The ledger rows live in Forge SQL (`lf_ledger_events`). We deliberately do
// NOT add columns to that table: an installed Forge app can only gain columns
// through another DDL migration, and this change must stay inside v001-v005.
// Instead the two hash values travel *inside* the existing JSON `payload`
// column. Everything here is pure Node.js (only `node:crypto` is imported), so
// the rules can be unit tested without a Forge runtime or a database.
//
// The chain in one sentence: an event's hash is SHA-256 over a canonical JSON
// document made of the previous event's hash plus this event's immutable
// fields. Editing, deleting or reordering any event breaks every hash that
// follows it. The very first event chains from the literal string 'GENESIS'.
//
// Which fields are "immutable"?
// ----------------------------
// We hash the caller-supplied, append-only business fields: run_id, seq,
// event_type, payload, duration_ms and outcome. We intentionally exclude the
// database-assigned `event_id` and `created_at`: they are bookkeeping added by
// the INSERT, so they are not known when a new event's hash is computed. They
// are still available on the row for display and for the event-id keyed map.
// Any `prevHash` / `eventHash` keys inside the payload are stripped before
// hashing, otherwise the stamp would be self-referential.

import crypto from 'node:crypto';

// The fixed seed for the first event in a chain.
export const GENESIS_HASH = 'GENESIS';

// Number of hex characters shown in the compact UI "Hash" column.
export const HASH_PREVIEW_LENGTH = 8;

/**
 * Shorten a full 64-character SHA-256 digest for compact display.
 * Returns an empty string for a missing/non-string hash so callers can fall
 * back to '-' themselves.
 */
export function truncateHash(hash, length = HASH_PREVIEW_LENGTH) {
  if (typeof hash !== 'string' || hash.length === 0) return '';
  return hash.slice(0, length);
}

/**
 * Ledger payloads are JSON columns, so a row can hold either an object or an
 * already-serialized JSON string (older code paths wrote both). Normalise to
 * a plain object, failing closed to {} for anything unexpected.
 */
export function parsePayloadObject(payload) {
  if (payload === null || payload === undefined) return {};
  if (typeof payload === 'string') {
    try {
      const parsed = JSON.parse(payload);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      return {};
    }
  }
  return typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
}

/**
 * Deterministic canonicalisation: recursively sort object keys and collapse
 * `undefined` to `null`. JSON.stringify preserves insertion order, so two
 * logically identical payloads written with different key orders would
 * otherwise produce different hashes. Sorting makes the digest depend only on
 * the values, not on how the object was built.
 */
function canonicalize(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    // Respect an object's own JSON representation (e.g. Date) before sorting
    // keys, so canonicalisation matches what JSON.stringify would emit.
    if (typeof value.toJSON === 'function') return canonicalize(value.toJSON());
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Copy the immutable fields out of a ledger row, stripping the two hash
 * stamps from inside the payload. A chained row can be re-hashed with exactly
 * the same function that created it, which is what verification relies on.
 */
function immutableFields(row) {
  const source = row && typeof row === 'object' ? row : {};
  const payload = parsePayloadObject(source.payload);
  const cleanPayload = { ...payload };
  delete cleanPayload.prevHash;
  delete cleanPayload.eventHash;
  return {
    run_id: source.run_id ?? null,
    seq: source.seq ?? null,
    event_type: source.event_type ?? null,
    payload: cleanPayload,
    duration_ms: source.duration_ms ?? null,
    outcome: source.outcome ?? null,
  };
}

/**
 * Compute the SHA-256 digest for one event.
 *
 * @param {string} prevHash hash of the preceding event (or GENESIS_HASH first)
 * @param {object} row      a ledger row (payload may carry the stored stamps)
 * @returns {string} 64-character lowercase hex digest
 */
export function computeEventHash(prevHash, row) {
  const material = canonicalize({
    prevHash: prevHash === undefined || prevHash === null ? GENESIS_HASH : String(prevHash),
    row: immutableFields(row),
  });
  return crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

// Rows may come from SQL (event_id) or from a test double (eventId). Always
// return a string so the UI can look the value up in hashesByEventId.
function eventIdOf(row, index) {
  const value = row?.event_id ?? row?.eventId ?? index;
  return String(value);
}

function brokenResult({ row, index, reason, hashesByEventId, chainedCount, legacyCount }) {
  return {
    verified: false,
    firstBrokenEventId: eventIdOf(row, index),
    firstBrokenIndex: index,
    reason,
    eventCount: index + 1,
    chainedCount,
    legacyCount,
    rootHash: null,
    hashesByEventId,
  };
}

/**
 * Walk ledger rows in chronological order and verify (or, for legacy rows,
 * reconstruct) the hash chain.
 *
 * The caller is responsible for supplying rows in order - getLedger() already
 * uses `ORDER BY seq ASC, event_id ASC`. We do not sort here intentionally: if
 * someone reorders the input, the stored `prevHash` values no longer line up
 * and the tampering is detected.
 *
 * Two kinds of row are handled:
 *  - chained rows carry BOTH payload.prevHash and payload.eventHash. Both must
 *    match the running chain exactly; a missing stamp, a wrong predecessor or
 *    a changed body fails verification immediately.
 *  - legacy rows (written before this feature or with the opt-in off) carry no
 *    stamps. They are chained deterministically so an existing run still gets
 *    a reproducible rootHash. They are never treated as proof of integrity.
 *
 * On success we return the running root hash, the chained/legacy split and a
 * `hashesByEventId` map of truncated hashes for the UI table.
 */
export function verifyLedgerChain(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const hashesByEventId = {};
  let prevHash = GENESIS_HASH;
  let chainedCount = 0;
  let legacyCount = 0;

  for (let index = 0; index < list.length; index += 1) {
    const row = list[index];
    const expectedHash = computeEventHash(prevHash, row);
    const payload = parsePayloadObject(row?.payload);
    const hasPrev = Object.prototype.hasOwnProperty.call(payload, 'prevHash')
      && payload.prevHash !== null && payload.prevHash !== undefined;
    const hasHash = Object.prototype.hasOwnProperty.call(payload, 'eventHash')
      && payload.eventHash !== null && payload.eventHash !== undefined;

    if (!hasPrev && !hasHash) {
      // Legacy row: chain it forward but do not claim it was stamped.
      legacyCount += 1;
      hashesByEventId[eventIdOf(row, index)] = truncateHash(expectedHash);
      prevHash = expectedHash;
      continue;
    }

    // A row with only one of the two stamps is a broken/gapped chain: there is
    // no trustworthy predecessor to continue from.
    if (!hasPrev || !hasHash) {
      return brokenResult({
        row,
        index,
        reason: 'hash-chain gap: event carries only one of prevHash/eventHash',
        hashesByEventId,
        chainedCount,
        legacyCount,
      });
    }

    if (payload.prevHash !== prevHash) {
      return brokenResult({
        row,
        index,
        reason: `hash-chain gap: stored prevHash ${truncateHash(payload.prevHash)} ` +
          `does not match expected ${truncateHash(prevHash)} (deleted, inserted or reordered row)`,
        hashesByEventId,
        chainedCount,
        legacyCount,
      });
    }

    if (payload.eventHash !== expectedHash) {
      return brokenResult({
        row,
        index,
        reason: 'eventHash mismatch: stored digest does not match canonical row content (tampered payload)',
        hashesByEventId,
        chainedCount,
        legacyCount,
      });
    }

    chainedCount += 1;
    hashesByEventId[eventIdOf(row, index)] = truncateHash(expectedHash);
    // Stored and expected digests are equal here; advance from the expected
    // one so the running head never depends on attacker-controlled text.
    prevHash = expectedHash;
  }

  return {
    verified: true,
    eventCount: list.length,
    chainedCount,
    legacyCount,
    rootHash: prevHash,
    hashesByEventId,
  };
}
