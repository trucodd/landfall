import crypto from 'node:crypto';
import { asUser, route } from '@forge/api';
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

async function fetchLinkedSpecs(issueKey) {
  if (!issueKey) return [];
  try {
    const res = await asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}/remotelink`
    );
    if (!res?.ok) return [];
    const links = await res.json();
    if (!Array.isArray(links)) return [];
    return links
      .filter(
        (link) =>
          link?.application?.type === 'com.atlassian.confluence' ||
          /\/wiki\//i.test(link?.object?.url || '')
      )
      .map((link) => {
        const url = link?.object?.url || '';
        const match =
          url.match(/\/pages\/(\d+)/) ||
          (link?.globalId || '').match(/pageId=(\d+)/);
        const id = match
          ? `ari:cloud:confluence::page/${match[1]}`
          : url || `remotelink:${link.id}`;
        return { id, type: 'ConfluencePage', title: link?.object?.title || null, url };
      });
  } catch (error) {
    return [];
  }
}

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
  const sources = [...(graph.sources || [])];

  if (sections.specs.length === 0 && issueKey) {
    const linkedSpecs = await fetchLinkedSpecs(issueKey);
    linkedSpecs.forEach((spec) => {
      if (!sections.specs.some((seen) => seen.id === spec.id)) {
        sections.specs.push(spec);
      }
      if (spec.id && !sources.includes(spec.id)) {
        sources.push(spec.id);
      }
    });
  }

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

  const lastKey = issueKey ? `lf:bundle:last:${issueKey}` : null;
  const previous = lastKey ? await readKvs(lastKey) : null;
  const loss = lostSectionFinding(previous, sections);
  if (loss) findings.push(loss);

  findings.push(policy);

  const snapshot = {
    runId: effectiveRunId,
    capturedAt: new Date().toISOString(),
    accountId,
    issueKey: issueKey || null,
    issueAri: issueAri || null,
    sections,
    sources,
    pageCount: graph.pages,
    empty: graph.empty && sections.specs.length === 0,
    unverified: Boolean(graph.unverified || policy.unverified || loss),
    conflict: null,
    findings,
  };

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
