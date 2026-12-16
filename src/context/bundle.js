// Stage 2 - Typed Context Bundle assembly.
//
// The bundle is the immutable snapshot every later claim cites. This module
// combines the permission-filtered Teamwork Graph traversal with the tenant's
// data-security-policy check, records typed findings instead of adjudicating
// them, and stores the snapshot in Forge KVS under a run-scoped key so the
// ledger can later replay exactly what the agent saw [S73][S31].
//
// Two rules matter most here:
//   * accountId comes from the invocation context only (never from action
//     inputs), because model-extracted inputs are untrusted [S31];
//   * an empty graph result with no errors is a finding to verify, never a
//     statement that no related work exists [S35][S56].

import crypto from 'node:crypto';
import kvs from '@forge/kvs';
import { fetchContextBundle } from './twg.js';
import { checkDataPolicies } from './data-policies.js';

const EMPTY_SECTIONS = {
  blockers: [],
  specs: [],
  goals: [],
  pullRequests: [],
  workItem: [],
  user: [],
};

async function readKvs(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/**
 * Compare with the previous snapshot for this issue. A section that used to
 * have rows and is now empty is a loss-of-context finding, which pre-flight
 * will hard-gate on rather than trusting the thinner bundle [S35][S73].
 */
function lostSectionFinding(previous, sections) {
  if (!previous?.sections) return null;
  const lost = Object.keys(previous.sections).filter(
    (name) => previous.sections[name] > 0 && !(sections[name] || []).length
  );
  if (lost.length === 0) return null;
  return {
    check: 'BUNDLE_LOSS',
    severity: 'HARD_GATE',
    points: 0,
    evidence: lost,
    summary: `Previously seen sections are now empty: ${lost.join(', ')}`,
  };
}

export async function assembleBundle({
  accountId,
  issueKey,
  issueAri,
  runId,
} = {}) {
  if (!accountId) {
    throw new Error('Cannot assemble context: accountId must come from invocation context');
  }

  const effectiveRunId = runId || `lfl-ctx-${crypto.randomUUID()}`;
  const queryKey = process.env.TWG_QUERY_KEY;

  // A read failure is captured as a finding instead of aborting assembly: the
  // UI must be able to show "empty with errors" as a distinct state [S56].
  let graph;
  try {
    graph = await fetchContextBundle(accountId, queryKey);
  } catch (error) {
    graph = {
      sections: {},
      sources: [],
      pages: 0,
      empty: true,
      unverified: true,
      error: error.message,
      rateLimited: Boolean(error.rateLimited),
      propagating: Boolean(error.propagating),
    };
  }

  const policy = await checkDataPolicies();
  const sections = { ...EMPTY_SECTIONS, ...graph.sections };

  const findings = [];
  if (graph.error) {
    findings.push({
      check: 'TWG_ERROR',
      severity: 'INFO',
      points: 0,
      evidence: [],
      summary: graph.error,
      unverified: true,
    });
  } else if (graph.empty) {
    findings.push({
      check: 'EMPTY_BUNDLE',
      severity: 'INFO',
      points: 0,
      evidence: [],
      summary: 'Graph returned no rows; treat as unverified, not as no matches',
    });
  }

  // The "last snapshot" pointer is not part of the immutable run snapshot;
  // it only lets the next run detect a silent loss of sections.
  const lastKey = issueKey ? `lf:bundle:last:${issueKey}` : null;
  const previous = lastKey ? await readKvs(lastKey) : null;
  const loss = lostSectionFinding(previous, sections);
  if (loss) findings.push(loss);

  findings.push(policy);

  const snapshot = {
    runId: effectiveRunId,
    capturedAt: new Date().toISOString(),
    accountId, // from context, not a caller-supplied input [S31]
    issueKey: issueKey || null,
    issueAri: issueAri || null,
    sections,
    sources: graph.sources,
    pageCount: graph.pages,
    empty: graph.empty,
    unverified: Boolean(graph.unverified || policy.unverified || loss),
    // Typed conflict detection (spec vs newer decision record) will be added
    // once the object fields it compares are confirmed in the TWG explorer.
    conflict: null,
    findings,
  };

  // Immutable, run-scoped snapshot for replay by pre-flight and the ledger.
  await kvs.set(`lf:bundle:${effectiveRunId}`, JSON.stringify(snapshot));
  if (lastKey) {
    await kvs.set(
      lastKey,
      JSON.stringify({
        runId: effectiveRunId,
        sections: Object.fromEntries(
          Object.entries(sections).map(([key, value]) => [key, value.length])
        ),
      })
    );
  }

  return snapshot;
}
