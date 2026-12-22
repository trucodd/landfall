import crypto from 'node:crypto';
import { asUser, route } from '@forge/api';
import kvs from '@forge/kvs';
import { fetchContextBundle } from './twg.js';
import { checkDataPolicies } from './data-policies.js';
import {
  detectConflict,
  isCanonicalOverride,
  classifyAuthority,
} from './conflict.js';
import { fetchBitbucketContext } from './bitbucket.js';
import { parseReviewedAt } from '../preflight/freshness.js';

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

// Pull the numeric page id out of a Confluence ARI or a remote-link URL. Only
// digits are ever interpolated into the `route` tag, so the path stays safe.
function pageIdFromSource(spec) {
  const id = String(spec?.id || '');
  const url = String(spec?.url || '');
  const match = id.match(/page\/(\d+)/) || url.match(/\/pages\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * Enrich every spec source with the timestamps and labels the pre-flight
 * engine needs. The v2 page read uses the existing read:page:confluence scope;
 * a failed read leaves the entry unenriched rather than pretending it is fresh.
 */
async function enrichSpecSources(specs = []) {
  for (const spec of specs) {
    const pageId = pageIdFromSource(spec);
    if (!pageId) continue;
    try {
      const response = await asUser().requestConfluence(
        route`/wiki/api/v2/pages/${pageId}?body-format=storage`
      );
      if (!response?.ok) continue;
      const page = await response.json();

      // The platform's authoritative version timestamp is kept as evidence.
      // Confluence v2 uses version.createdAt; v1 used version.when. Read both
      // so the conflict/freshness detectors work regardless of response shape.
      spec.versionWhen = page?.version?.when || page?.version?.createdAt || page?.createdAt || null;
      spec.title = spec.title || page?.title || null;
      const labels = page?.labels?.results;
      if (Array.isArray(labels)) {
        spec.labels = labels.map((label) => label.name).filter(Boolean);
      }

      // If the page declares a review date, use it for freshness. The two
      // fields stay distinct so a judge can see both the declaration and when
      // the page was actually edited. For conflict detection we need a real
      // timestamp even when there is no review declaration (e.g. the ADR page),
      // so versionWhen is the fallback.
      spec.reviewedAt = parseReviewedAt(page?.body?.storage?.value);
      spec.updatedAt = spec.reviewedAt || spec.versionWhen;
      spec.authority = classifyAuthority(spec.title, spec.labels);
      spec.ari = spec.id;
    } catch (error) {
      // No timestamp is recorded. facts.js will report freshness as
      // unverified instead of fabricating either a stale or a fresh result.
    }
  }
  return specs;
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
  // Bitbucket context comes from the signed companion bridge, not from the
  // Teamwork Graph. It never blocks: without a companion it is simply absent,
  // and a failed read is reported as an unverified INFO finding below.
  const bitbucket = await fetchBitbucketContext();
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

  // P9-1: read each source's authority/timestamp, then feed the previously
  // dormant SPEC_CONFLICT hard gate. P9-3 adds the human canonical override;
  // when one exists and actually clears a conflict, we keep conflict null and
  // emit an auditable INFO finding instead.
  await enrichSpecSources(sections.specs);
  const rawConflict = detectConflict(sections.specs);
  const canonicalKey = issueKey ? `lf:canonical:${issueKey}` : null;
  const canonical = canonicalKey ? await readKvs(canonicalKey) : null;
  const canonicalOverride = isCanonicalOverride(sections.specs, canonical?.ari || null);
  const conflict = canonicalOverride ? null : rawConflict;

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

  if (bitbucket.configured && bitbucket.unverified) {
    // Only warn when Bitbucket was expected. A Jira-only install stays quiet.
    findings.push({
      check: 'BB_CONTEXT_UNAVAILABLE',
      severity: 'INFO',
      points: 0,
      evidence: bitbucket.repo ? [`bitbucket:${bitbucket.repo}`] : [],
      summary: bitbucket.reason || 'Bitbucket context could not be fully read',
      unverified: true,
    });
  }

  if (canonicalOverride) {
    findings.push({
      check: 'CANONICAL_SOURCE',
      severity: 'INFO',
      points: 0,
      evidence: [canonical.ari],
      summary: `Canonical source selected by ${canonical.chosenBy || 'a user'} at ${canonical.chosenAt || 'an earlier time'}`,
      canonical: {
        ari: canonical.ari,
        chosenBy: canonical.chosenBy || null,
        chosenAt: canonical.chosenAt || null,
      },
    });
  }

  const snapshot = {
    runId: effectiveRunId,
    capturedAt: new Date().toISOString(),
    accountId,
    issueKey: issueKey || null,
    issueAri: issueAri || null,
    sections,
    sources,
    // Bitbucket lives beside `sections` on purpose: sections come from the
    // graph and are compared run-to-run by lostSectionFinding(), while this
    // is a companion-bridge summary with its own configured/unverified shape.
    bitbucket,
    pageCount: graph.pages,
    empty: graph.empty && sections.specs.length === 0,
    unverified: Boolean(graph.unverified || policy.unverified || loss || bitbucket.unverified),
    conflict,
    canonical: canonicalOverride ? findings.find((item) => item.check === 'CANONICAL_SOURCE').canonical : null,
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
