// Stage 3 - deterministic pre-flight policy engine.
//
// This module is deliberately PURE: no network calls, no Forge SDK, no model,
// no clock reads. The LLM proposes; code disposes. Every input is a plain
// object assembled by the resolver, so the same bundle always produces the
// same verdict and unit tests can exercise every branch without a site [S73][S67].
//
// The check battery is the blueprint/spec Table 3.3 / Table 5 [S73]:
// hard gates produce NO-GO regardless of score, deductions are itemised with
// evidence, and the three bands are GO (>=85), CONDITIONAL GO (70-84) and
// NO_GO (any hard gate or <70). Nothing here mutates state.

export const GO_SCORE = 85;
export const CONDITIONAL_SCORE = 70;
export const MAX_WRITES = 10;
export const MAX_PRODUCTS = 3;
export const FRESHNESS_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

function finding(check, severity, points, evidence = [], summary = '', recovery) {
  const result = { check, severity, points, evidence, summary };
  if (recovery) result.recovery = recovery;
  return result;
}

/** Collect every hard gate. Each one carries a typed recovery action where the spec defines one. */
function hardGates(bundle, facts, plan) {
  const gates = [];
  const blockers = facts.blockers || [];
  const openBlockers = blockers.filter((item) => !item.done);
  if (openBlockers.length > 0) {
    gates.push(finding(
      'DEPENDENCY', 'HARD_GATE', 0,
      openBlockers.map((item) => item.id),
      `${openBlockers.length} blocking item(s) are not done`,
      { kind: 'RESOLVE_BLOCKER', payload: { blockers: openBlockers.map((item) => item.id) } }
    ));
  }

  const specs = bundle?.sections?.specs || [];
  if (specs.length === 0) {
    gates.push(finding(
      'SPEC_MISSING', 'HARD_GATE', 0, [],
      'The issue has no linked spec',
      { kind: 'LINK_SPEC', payload: { issueKey: bundle?.issueKey || null } }
    ));
  }

  if (bundle?.conflict) {
    gates.push(finding(
      'SPEC_CONFLICT', 'HARD_GATE', 0,
      bundle.conflict.sources || [],
      'Comparable-authority sources disagree; a human must pick the canonical source',
      { kind: 'RESOLVE_CONFLICT', payload: { sources: bundle.conflict.sources || [] } }
    ));
  }

  if (!(facts.acceptanceCriteria || []).length) {
    gates.push(finding(
      'ACCEPTANCE_CRITERIA', 'HARD_GATE', 0, [],
      'The issue carries no acceptance criteria',
      { kind: 'APPLY_CRITERIA', payload: { draft: plan.draftCriteria || [] } }
    ));
  }

  // Least privilege: the assigning user's write permission comes from a live
  // asUser check in facts, never from a model-supplied input [S31].
  const jiraWrites = plan.writes.filter((write) => write.product === 'jira');
  if (jiraWrites.length > 0 && facts.userCanWriteJira !== true) {
    gates.push(finding(
      'PERMISSION', 'HARD_GATE', 0,
      jiraWrites.map((write) => write.target).filter(Boolean),
      'The current user is not verified to write Jira issues'
    ));
  }

  if (plan.writes.length > MAX_WRITES || plan.products.length > MAX_PRODUCTS) {
    gates.push(finding(
      'BUDGET', 'HARD_GATE', 0, [],
      `Plan exceeds the cap of ${MAX_WRITES} writes / ${MAX_PRODUCTS} products; rejected, not truncated`,
      { kind: 'NARROW_PLAN', payload: { writes: MAX_WRITES, products: MAX_PRODUCTS } }
    ));
  }

  const irreversible = plan.writes.filter((write) => write.risk === 'IRREVERSIBLE');
  if (irreversible.length > 0) {
    gates.push(finding(
      'RISK', 'HARD_GATE', 0,
      irreversible.map((write) => write.target).filter(Boolean),
      'Irreversible operations cannot be planned autonomously',
      { kind: 'NARROW_PLAN', payload: { targets: irreversible.map((write) => write.target) } }
    ));
  }

  // Data-policy and bundle-loss findings arrive from Stage 2/3 reads. Promote
  // them instead of re-checking here, so the evidence stays attached [S60].
  (bundle?.findings || []).forEach((item) => {
    if (item.check === 'DATA_POLICY' && item.anyContentBlocked === true) {
      gates.push(finding('DATA_POLICY', 'HARD_GATE', 0, item.evidence || [],
        'Organisation policy blocks content needed by this plan'));
    }
    if (item.check === 'BUNDLE_LOSS') {
      gates.push(finding('BUNDLE_LOSS', 'HARD_GATE', 0, item.evidence || [],
        item.summary || 'Context bundle lost previously seen sections'));
    }
  });

  return gates;
}

/** Itemised deductions; every point removed has a reason and evidence. */
function deductions(facts) {
  const result = [];
  if (facts.specStale === true) {
    result.push(finding('SPEC_STALE', 'DEDUCTION', 20, facts.specEvidence || [],
      'The linked spec is outside the freshness window'));
  }
  if ((facts.duplicates || []).length > 0) {
    result.push(finding('DUPLICATE', 'DEDUCTION', 20, facts.duplicates,
      'Open work in the same epic touches the same repository or PR'));
  }
  const elevated = (planElevatedWrites(facts));
  if (elevated > 0) {
    result.push(finding('RISK', 'DEDUCTION', 10 * elevated, [],
      `${elevated} elevated-risk write(s) require approval`));
  }
  // Explicit deductions are deterministic facts supplied by the resolver,
  // never model output. They make band boundaries directly testable [P4-1].
  (facts.deductions || []).forEach((item) => {
    result.push(finding(item.check, 'DEDUCTION', item.points || 0, item.evidence || [], item.summary || ''));
  });
  return result;
}

function planElevatedWrites(facts) {
  return Math.min(facts.elevatedWrites || 0, MAX_WRITES);
}

/**
 * Evaluate a plan against a bundle and freshly-read facts.
 * Returns a typed verdict; `planApproved` stays false until phase 5 signs it.
 */
export function evaluate({ bundle, facts = {}, plan = { writes: [], products: [], draftCriteria: [] } } = {}) {
  const findings = [...hardGates(bundle, facts, plan), ...deductions(facts)];

  (facts.unverified || []).forEach((message) => {
    findings.push(finding('UNVERIFIED', 'INFO', 0, [], message));
  });

  const score = Math.max(0, 100 - findings
    .filter((item) => item.severity === 'DEDUCTION')
    .reduce((total, item) => total + item.points, 0));

  const hardGate = findings.some((item) => item.severity === 'HARD_GATE');
  const band = hardGate || score < CONDITIONAL_SCORE
    ? 'NO_GO'
    : score >= GO_SCORE ? 'GO' : 'CONDITIONAL_GO';

  return {
    band,
    score,
    findings,
    planApproved: false,
    runId: bundle?.runId || null,
    capturedAt: bundle?.capturedAt || null,
  };
}
