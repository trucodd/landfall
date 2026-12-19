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

// Opt-in escalation default. OFF keeps REQUESTER_ONLY, so solo testers are
// never blocked by a separation-of-duties rule they did not ask for.
export const ESCALATE_HIGH_BLAST_DEFAULT = false;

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

/**
 * KVS key for the opt-in HIGH blast-radius escalation setting. It lives next
 * to the halt flag (same installation-scoped storage) and is read by
 * get-plan / approve-plan / post-verdict.
 */
export function escalationKey(installationId = 'default') {
  return `lf:escalate:${installationId || 'default'}`;
}

/**
 * Normalise the stored escalation flag. KVS may hand back a boolean or a
 * string depending on how the value was written; only a real opt-in counts.
 */
export function escalateFlag(value) {
  if (value === true) return true;
  return String(value ?? '').trim().toLowerCase() === 'true';
}

/**
 * Blast-radius facts from a context bundle: the tier plus the counts the
 * verdict comment and the UI hint mention. Every section access is guarded so
 * a bundle with no specs, blockers, goals or owners (sections.user) can never
 * crash the caller.
 *
 * The tier rule mirrors the UI summary (mission-control blastRadiusInfo):
 * HIGH when at least four combined items or any goal exists, MEDIUM from two,
 * otherwise LOW.
 */
export function blastRadiusFacts(bundle) {
  const section = (name) => (Array.isArray(bundle?.sections?.[name]) ? bundle.sections[name].length : 0);
  const blockers = section('blockers');
  const specs = section('specs');
  const goals = section('goals');
  // Owners come from the user section; missing owner data simply means the
  // count is 0 and the note omits it.
  const owners = section('user');
  const total = blockers + specs + goals;
  const tier = total >= 4 || goals > 0 ? 'HIGH' : total >= 2 ? 'MEDIUM' : 'LOW';
  return { tier, blockers, specs, goals, owners };
}

/**
 * Resolve the approval policy actually applied to a plan.
 *
 * Default behaviour is unchanged: the base policy (REQUESTER_ONLY unless an
 * administrator opted into INDEPENDENT) is returned as-is. Only when the
 * operator turned escalation ON *and* the blast radius is HIGH does a plan
 * require an independent approver.
 */
export function resolveEffectivePolicy({
  basePolicy,
  blastRadiusTier,
  escalateHighBlastRadius,
} = {}) {
  const base = approvalPolicy(basePolicy);
  const tier = String(blastRadiusTier || '').toUpperCase();
  if (escalateHighBlastRadius === true && tier === 'HIGH') {
    return {
      effectivePolicy: INDEPENDENT_POLICY,
      escalated: true,
      reason: 'HIGH blast radius escalated to independent approval',
    };
  }
  return { effectivePolicy: base, escalated: false };
}