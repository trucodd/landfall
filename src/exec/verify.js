// Phase 9 / P9-6 - post-execution verification.
//
// A run must not silently park at VERIFYING. After the saga's write loop we
// re-read the effects as the signed-in user and emit one VERIFY ledger row per
// check. Only when every check passes do we move to COMPLETED; a mismatch
// leaves the run at VERIFYING with an escalation row, never a fabricated
// success. This is the CC8.1 "post-implementation verification" staple.
//
// The builders and comparator below are PURE; only verifyRun() performs I/O.

import kvs from '@forge/kvs';
import { asUser, route } from '@forge/api';
import { idemKey } from '../resolvers/ledger.js';

function pageIdFromTarget(target) {
  const match = String(target || '').match(/page\/(\d+)/);
  return match ? match[1] : null;
}

async function readJson(response) {
  if (!response?.ok) return null;
  try {
    return await response.json();
  } catch (error) {
    return null;
  }
}

async function readKvs(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/**
 * Build the checks for steps that actually executed. Deferred steps and steps
 * that never reached OK/REPLAY are excluded: we verify effects, not intentions.
 *
 * `outcomes` maps a step seq to the cached write summary, which carries the
 * before/after version captured at execution time.
 */
export function buildVerificationChecks({ plan = {}, results = [], outcomes = {} } = {}) {
  const checks = [];
  const writes = Array.isArray(plan.writes) ? plan.writes : [];
  const resultBySeq = new Map((Array.isArray(results) ? results : []).map((item) => [item.seq, item]));

  const executed = (step) => {
    const result = resultBySeq.get(step.seq);
    return Boolean(result && !step.deferred && (result.state === 'OK' || result.state === 'REPLAY'));
  };

  const labelStep = writes.find((step) => step.type === 'update-issue-fields' && executed(step));
  if (labelStep) {
    checks.push({
      name: 'ISSUE_LABELS',
      expected: labelStep.diff?.labels || [],
      issueKey: plan.issueKey || null,
      seq: labelStep.seq,
      target: labelStep.target || null,
    });
  }

  const transitionStep = writes.find((step) => step.type === 'transition-issue' && executed(step));
  if (transitionStep) {
    checks.push({
      name: 'ISSUE_STATUS',
      expected: transitionStep.diff?.to ?? null,
      issueKey: plan.issueKey || null,
      seq: transitionStep.seq,
      target: transitionStep.target || null,
    });
  }

  const pageStep = writes.find((step) => step.type === 'update-page-section' && executed(step));
  if (pageStep) {
    const cached = outcomes[pageStep.seq] || resultBySeq.get(pageStep.seq);
    const beforeVersion = cached?.before?.version ?? null;
    const expected = cached?.after?.version ??
      (beforeVersion !== null ? beforeVersion + 1 : null);
    checks.push({
      name: 'PAGE_VERSION',
      expected,
      pageId: pageStep.pageId || pageIdFromTarget(pageStep.target),
      runId: plan.runId || null,
      seq: pageStep.seq,
      target: pageStep.target || null,
      stepType: pageStep.type,
    });
  }

  return checks;
}

/** Compare one check's expectation with what a live read observed. Pure. */
export function observeCheck(check, observed = {}) {
  let actual = null;
  let ok = false;
  if (check.name === 'ISSUE_LABELS') {
    actual = Array.isArray(observed.labels) ? observed.labels : [];
    ok = (check.expected || []).every((label) => actual.includes(label));
  } else if (check.name === 'ISSUE_STATUS') {
    actual = observed.status ?? null;
    ok = check.expected !== null && actual === check.expected;
  } else if (check.name === 'PAGE_VERSION') {
    actual = observed.pageVersion ?? null;
    ok = check.expected !== null && actual === check.expected;
  }
  return {
    name: check.name,
    ok,
    expected: check.expected ?? null,
    actual,
    ...(check.pageId ? { pageId: check.pageId } : {}),
  };
}

/** Only a non-empty, fully passing check set can justify COMPLETED. Pure. */
export function allChecksPass(checks = []) {
  return Array.isArray(checks) && checks.length > 0 && checks.every((check) => check.ok);
}

/** Perform the live reads and return per-check outcomes. */
export async function verifyRun({ plan = {}, results = [] } = {}) {
  // The idempotency cache is the same one the saga wrote, keyed identically
  // to how rollback reconstructs an inverse [S73].
  const outcomes = {};
  for (const step of (Array.isArray(plan.writes) ? plan.writes : [])) {
    if (!plan.runId || !step.target) continue;
    outcomes[step.seq] = await readKvs(
      idemKey(plan.runId, step.type, step.seq, step.target)
    );
  }

  const checks = buildVerificationChecks({ plan, results, outcomes });
  if (checks.length === 0) return checks;

  // One Jira read serves both issue checks; a failed read yields empty
  // observations, which correctly fail the checks.
  let observed = { labels: [], status: null };
  if (plan.issueKey && checks.some((check) => check.name !== 'PAGE_VERSION')) {
    const issue = await readJson(
      await asUser().requestJira(
        route`/rest/api/3/issue/${plan.issueKey}?fields=labels,status`
      )
    );
    observed = {
      labels: issue?.fields?.labels || [],
      status: issue?.fields?.status?.name ?? null,
    };
  }

  const verified = [];
  for (const check of checks) {
    if (check.name === 'PAGE_VERSION') {
      const page = check.pageId
        ? await readJson(
          await asUser().requestConfluence(route`/wiki/api/v2/pages/${check.pageId}`)
        )
        : null;
      verified.push(observeCheck(check, { pageVersion: page?.version?.number ?? null }));
    } else {
      verified.push(observeCheck(check, observed));
    }
  }
  return verified;
}
