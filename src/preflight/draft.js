// Phase 9 / P9-9 - model-proposes (deterministic fallback).
//
// The LLM may propose; code disposes. This module produces a *draft* acceptance
// criteria list from the assembled bundle and verdict so a human can review,
// edit, and then confirm via the `apply-criteria` UPDATE action. It is PURE and
// deterministic: no network, no Forge SDK, no model call, zero egress. That
// makes it safe as the default path and as the fallback when a hosted-AI flag
// is unavailable.
//
// The draft is deliberately explicit about its sources (blocker keys, ADR/goal
// titles) so the human can see why each criterion was suggested.

const MAX_CRITERIA = 8;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function uniq(items) {
  return [...new Set(items.filter(Boolean))];
}

function titleOf(item) {
  return item?.title || item?.name || item?.summary || item?.id || null;
}

/**
 * Build a deterministic, bundle-aware acceptance-criteria draft.
 * Returns { ok, criteria[], source, note }.
 */
export function draftCriteria({ bundle, verdict } = {}) {
  const issueKey = bundle?.issueKey || 'this issue';
  const sections = bundle?.sections || {};
  const blockers = asArray(sections.blockers);
  const specs = asArray(sections.specs);
  const goals = asArray(sections.goals);

  const blockerKeys = uniq(blockers.map((b) => b?.id || b?.key).filter(Boolean));
  const adrTitles = uniq(
    specs
      .filter((s) => /ADR-\d+|decision record/i.test(String(s?.title || '')))
      .map((s) => titleOf(s))
  );
  const specTitles = uniq(
    specs
      .filter((s) => !/ADR-\d+|decision record/i.test(String(s?.title || '')))
      .map((s) => titleOf(s))
  );
  const goalNames = uniq(goals.map((g) => titleOf(g)));

  const criteria = [];

  // 1) Blockers: make unblock/verification explicit.
  for (const key of blockerKeys.slice(0, 2)) {
    criteria.push(`Dependency ${key} is resolved or explicitly waived before ${issueKey} is marked done.`);
  }

  // 2) ADR / decision alignment.
  if (adrTitles.length > 0) {
    criteria.push(`Implementation follows the decision recorded in ${adrTitles[0]} (conflicting specs reconciled).`);
  } else if (specTitles.length > 0) {
    criteria.push(`Implementation matches the linked spec ${specTitles[0]} (scope and edge cases covered).`);
  }

  // 3) Goal alignment.
  if (goalNames.length > 0) {
    criteria.push(`Change delivers the stated goal: ${goalNames[0]}.`);
  }

  // 4) Verification / safety baseline (always useful, deterministic).
  criteria.push(`Automated checks (tests/lint) pass for the change and no regression is introduced.`);
  criteria.push(`Rollback/compensation path is documented and the change is auditable in the run ledger.`);

  // 5) If verdict flagged missing acceptance criteria specifically, make it explicit.
  const hasAcGate = asArray(verdict?.findings).some((f) => f?.check === 'ACCEPTANCE_CRITERIA');
  if (hasAcGate) {
    criteria.push(`Acceptance criteria are reviewed and confirmed by a human before execution.`);
  }

  const finalCriteria = uniq(criteria).slice(0, MAX_CRITERIA);

  return {
    ok: true,
    criteria: finalCriteria,
    source: 'deterministic-bundle-draft',
    note: 'Drafted from bundle/verdict (zero egress). Review and edit before applying.',
    context: {
      issueKey,
      blockers: blockerKeys,
      adrs: adrTitles,
      goals: goalNames,
    },
  };
}