// Phase 9 / P9-1 - pure spec freshness helpers.
//
// The engine already owns the -20 SPEC_STALE deduction and the 90-day window
// constant. This module supplies the two deterministic inputs the engine was
// missing: how to parse a spec's declared review date, and whether a timestamp
// falls outside the window. It is PURE - it imports the engine constant as the
// single source of truth, but performs no SDK call and reads no clock unless a
// caller supplies one.

import { FRESHNESS_WINDOW_MS } from './engine.js';
import { toTimestamp } from '../context/conflict.js';

// A spec can publish a visible "Last reviewed: YYYY-MM-DD" line. When it does,
// that is the honest freshness basis: a page migrated recently is still stale
// if its content was last reviewed long ago. The platform's version.when is
// kept alongside it as evidence.
const REVIEWED_AT = /\bLast\s+reviewed\s*[:\-]\s*(\d{4}-\d{2}-\d{2})\b/i;

/** Parse a declared review date out of storage-format HTML. Pure. */
export function parseReviewedAt(body) {
  if (typeof body !== 'string') return null;
  const match = REVIEWED_AT.exec(body);
  if (!match) return null;
  const time = Date.parse(`${match[1]}T00:00:00.000Z`);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * True only when `updatedAt` is older than `now - windowMs`.
 *
 * Missing or unparseable timestamps return false: unverified is not the same
 * as stale, and the caller records it as an UNVERIFIED info finding instead.
 * The boundary is strict (`>`), so exactly 90 days is still fresh.
 */
export function isStale(updatedAt, now = Date.now(), windowMs = FRESHNESS_WINDOW_MS) {
  const when = toTimestamp(updatedAt);
  const reference = toTimestamp(now);
  if (when === null || reference === null || !Number.isFinite(windowMs)) return false;
  return reference - when > windowMs;
}
