// Phase 9 / P9-1 - pure spec-vs-decision conflict detection.
//
// The pre-flight engine has carried a SPEC_CONFLICT hard gate since Phase 4,
// but nothing ever fed it: assembleBundle() hard-coded `conflict: null`. This
// module supplies the missing classification deterministically. Like the
// engine, it is PURE: no Forge SDK, no network, no clock reads. Every input is
// a plain object, so the whole branch space is unit-testable without a site.
//
// The rule it implements is deliberately narrow so it cannot fire by accident:
//   * a source is a "spec" when its title/label says spec/specification/
//     requirements/design doc;
//   * a source is a "decision" when its title/label says ADR-<n> or
//     "decision record";
//   * a conflict exists only when an older spec and a STRICTLY newer decision
//     target the same issue. An ADR older than the spec is not a conflict.

export const AUTHORITY_SPEC = 'spec';
export const AUTHORITY_DECISION = 'decision';
export const AUTHORITY_OTHER = 'other';

// Title patterns. An ADR number or the literal phrase "decision record" is the
// evidence bar for a decision; a generic word like "decision" alone is not
// enough, because spec prose often discusses decisions.
const DECISION_TITLE = /(\bADR\s*-?\s*\d+\b)|(\bdecision\s+record\b)/i;
const SPEC_TITLE = /\b(spec|specification|requirements?|design\s+doc)\b/i;

// Label patterns let a tenant classify a page even when its title is terse
// (for example "ADR-014" with a label of "adr").
const DECISION_LABEL = /\b(adr|decision)\b/i;
const SPEC_LABEL = /\b(spec|specification|requirements?)\b/i;

/**
 * Convert a timestamp-like value to epoch milliseconds, or null when it is
 * absent or unparseable. Keeping this here avoids scattering Date.parse()
 * across the bundle and the freshness helper.
 */
export function toTimestamp(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

/** Classify one source as spec, decision or other. Pure. */
export function classifyAuthority(title, labels = []) {
  const text = typeof title === 'string' ? title : '';
  const labelText = Array.isArray(labels)
    ? labels.map((label) => String(label)).join(' ')
    : String(labels || '');

  if (DECISION_TITLE.test(text) || DECISION_LABEL.test(labelText)) {
    return AUTHORITY_DECISION;
  }
  if (SPEC_TITLE.test(text) || SPEC_LABEL.test(labelText)) {
    return AUTHORITY_SPEC;
  }
  return AUTHORITY_OTHER;
}

/**
 * Detect a spec/decision disagreement.
 *
 * `specs` entries may carry { id, title, labels, updatedAt, issueKey } and an
 * optional pre-computed `authority`. Entries without an id or a usable
 * timestamp, and entries classified as "other", are ignored: absence of
 * evidence must never become a conflict.
 *
 * `canonicalAri` is the human override introduced in P9-3. If the chosen
 * canonical ARI is one of the disagreeing sources, the conflict is cleared so
 * the next pre-flight run can go to GO. The override is recorded separately in
 * the bundle as an INFO finding for auditability.
 */
export function detectConflict(specs = [], canonicalAri = null) {
  if (!Array.isArray(specs)) return null;

  const comparable = specs
    .map((spec, index) => {
      const authority = spec?.authority || classifyAuthority(spec?.title, spec?.labels);
      return {
        id: spec?.id || null,
        index,
        authority,
        at: toTimestamp(spec?.updatedAt ?? spec?.versionWhen ?? spec?.reviewedAt),
        issueKey: spec?.issueKey || null,
      };
    })
    .filter((entry) =>
      entry.id &&
      entry.at !== null &&
      (entry.authority === AUTHORITY_SPEC || entry.authority === AUTHORITY_DECISION)
    );

  if (comparable.length < 2) return null;

  // Deterministic ordering: oldest first, with the original array position as
  // a tie-breaker so equal timestamps still produce the same answer.
  const ordered = [...comparable].sort((a, b) => a.at - b.at || a.index - b.index);

  const candidates = [];
  for (const older of ordered) {
    if (older.authority !== AUTHORITY_SPEC) continue;
    for (const newer of ordered) {
      if (newer.authority !== AUTHORITY_DECISION) continue;
      if (newer.at <= older.at) continue; // strictly newer only
      if (older.issueKey && newer.issueKey && older.issueKey !== newer.issueKey) continue;
      candidates.push({ older, newer });
      break; // closest newer decision for this spec
    }
  }
  if (candidates.length === 0) return null;

  // Prefer the oldest spec, then the closest newer decision.
  candidates.sort((a, b) => a.older.at - b.older.at || a.newer.at - b.newer.at);
  const { older, newer } = candidates[0];
  const sources = [older.id, newer.id];

  if (canonicalAri && sources.includes(canonicalAri)) return null;

  return {
    sources,
    reason: 'An older spec is superseded by a strictly newer decision record',
    updatedAt: {
      older: new Date(older.at).toISOString(),
      newer: new Date(newer.at).toISOString(),
    },
  };
}

/**
 * True when a canonical override actually resolves a real conflict. Used by
 * the bundle to decide whether to emit the human-authored INFO finding.
 */
export function isCanonicalOverride(specs = [], canonicalAri = null) {
  if (!canonicalAri) return false;
  const conflict = detectConflict(specs);
  return Boolean(conflict && conflict.sources.includes(canonicalAri));
}

// Exported fixtures keep the tests honest: they assert against the same
// shapes the production bundle produces rather than ad-hoc literals.
export const FIXTURES = {
  oldSpec: {
    id: 'ari:cloud:confluence::page/100',
    title: 'Payouts v2 Integration Spec',
    labels: ['spec'],
    updatedAt: '2025-06-01T00:00:00.000Z',
    issueKey: 'PAY-247',
  },
  newerAdr: {
    id: 'ari:cloud:confluence::page/200',
    title: '[Landfall Demo] ADR-014 Exactly-once retry semantics',
    labels: ['adr'],
    updatedAt: '2026-11-01T00:00:00.000Z',
    issueKey: 'PAY-247',
  },
  olderAdr: {
    id: 'ari:cloud:confluence::page/150',
    title: 'ADR-009 Earlier retry position',
    labels: ['adr'],
    updatedAt: '2025-01-01T00:00:00.000Z',
    issueKey: 'PAY-247',
  },
  newerSpec: {
    id: 'ari:cloud:confluence::page/300',
    title: 'Payouts v3 Integration Specification',
    labels: [],
    updatedAt: '2026-12-01T00:00:00.000Z',
    issueKey: 'PAY-247',
  },
  unrelated: {
    id: 'ari:cloud:confluence::page/400',
    title: 'Team retro notes',
    labels: [],
    updatedAt: '2026-12-10T00:00:00.000Z',
    issueKey: 'PAY-247',
  },
  otherIssue: {
    id: 'ari:cloud:confluence::page/500',
    title: 'ADR-020 Another issue decision',
    labels: ['adr'],
    updatedAt: '2026-12-11T00:00:00.000Z',
    issueKey: 'PAY-999',
  },
};
