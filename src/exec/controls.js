// Phase 9 / P9-8 - deterministic governance controls.
//
// Pure helpers only: no Forge SDK, no network, no KVS. The saga/dispatcher
// supplies the inputs and decides what to do. Keeping this pure makes the
// halt / SoD / rubber-stamp / TOCTOU rules unit-testable without a site.
//
// Rules (all deterministic, no model judgment):
//   - Kill switch: a halt flag (env or KVS) blocks execution before any
//     product write, but never destroys ledger state.
//   - Separation of duties (SoD): requester == approver is a governance
//     signal. It is only a hard block when the INDEPENDENT policy is active;
//     REQUESTER_ONLY is the default so solo testers/judges are never blocked.
//   - Rubber-stamp: an approval granted suspiciously fast on an elevated-risk
//     plan is recorded as a signal (deduction), not a silent pass.
//   - Plan freeze (TOCTOU): the approval is bound to a SHA-256 hash of the
//     canonical plan writes; a mismatch means the plan changed after signing.

import crypto from 'node:crypto';

export const DEFAULT_APPROVAL_POLICY = 'REQUESTER_ONLY';
export const INDEPENDENT_POLICY = 'INDEPENDENT';
export const RUBBER_STAMP_MS = 10 * 1000;

/** True when a halt flag is active. Env takes precedence over KVS. */
export function isHalted(envValue, kvsFlag) {
  const env = String(envValue ?? '').trim().toLowerCase();
  if (env === '1' || env === 'true' || env === 'yes' || env === 'on') return true;
  if (env === '0' || env === 'false' || env === 'no' || env === 'off') return false;
  if (kvsFlag === true) return true;
  const flag = String(kvsFlag ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1' || flag === 'yes' || flag === 'on';
}

/** Normalize the approval policy. Unknown values fall back to the safe default. */
export function approvalPolicy(value) {
  const normalized = String(value ?? '').trim().toUpperCase();
  return normalized === INDEPENDENT_POLICY ? INDEPENDENT_POLICY : DEFAULT_APPROVAL_POLICY;
}

/**
 * Separation-of-duties violation signal.
 * True when the same identity requested and approved. Callers decide whether
 * this is a hard block (INDEPENDENT policy) or a recorded signal (default).
 */
export function sodViolation({ requestedBy, approvedBy } = {}) {
  if (!requestedBy || !approvedBy) return false;
  return String(requestedBy) === String(approvedBy);
}

/**
 * Rubber-stamp signal: approval latency below the threshold on an elevated
 * (MEDIUM/IRREVERSIBLE) risk plan. Missing timestamps never trigger it.
 */
export function rubberStamp({ approvedAt, createdAt, maxTier, thresholdMs = RUBBER_STAMP_MS } = {}) {
  const tier = String(maxTier || '').toUpperCase();
  if (tier !== 'MEDIUM' && tier !== 'IRREVERSIBLE') return false;
  const approved = Date.parse(approvedAt);
  const created = Date.parse(createdAt);
  if (Number.isNaN(approved) || Number.isNaN(created)) return false;
  const latency = approved - created;
  return latency >= 0 && latency < thresholdMs;
}

/** Approval latency in ms, or null when timestamps are missing/invalid. */
export function approvalLatencyMs({ approvedAt, createdAt } = {}) {
  const approved = Date.parse(approvedAt);
  const created = Date.parse(createdAt);
  if (Number.isNaN(approved) || Number.isNaN(created)) return null;
  return approved - created;
}

/**
 * Canonical SHA-256 hex digest of plan writes. The digest binds the approval
 * to the exact write set (type/target/product/risk/diff) so a post-approval
 * plan swap is detected before any write primitive runs (TOCTOU guard).
 */
export function computePlanHash(writes = []) {
  const canonical = (Array.isArray(writes) ? writes : []).map((write) => ({
    seq: Number.isInteger(write?.seq) ? write.seq : null,
    type: String(write?.type || ''),
    product: String(write?.product || ''),
    target: String(write?.target || ''),
    risk: String(write?.risk || ''),
    diff: write?.diff ?? null,
  }));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function haltKey(installationId = 'default') {
  return `lf:halt:${installationId || 'default'}`;
}