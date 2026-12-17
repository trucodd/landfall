// Phase 8 - judge/demo practice data (P8-2), extended in Phase 9 / P9-2.
//
// One click now creates the full Beat-2 shape on a fresh tenant:
//   1. a main issue with NO acceptance criteria,
//   2. an open blocker issue linked with the "Blocks" issue link type,
//   3. an older spec page (with a declared stale review date),
//   4. a newer ADR-014 page mandating exactly-once delivery,
//   5. two Confluence remote links from the main issue to those pages.
// All writes are asUser() and route-tagged. Every created id is stored in the
// KVS marker so purge only touches what this app created.
//
// Scope note (P9-2 decision): deleting a Confluence page needs the new
// delete:page:confluence scope, which would force an admin re-consent/major
// version prompt. We deliberately do NOT add it. Purge uses the documented
// fallback: remote links and issues are deleted, page bodies are rewritten to
// a one-line purge note. Zero new scopes, zero egress.

import kvs from '@forge/kvs';
import { asUser, route } from '@forge/api';
import {
  DEMO_LABEL,
  specTitle,
  adrTitle,
  buildSpecBody,
  buildAdrBody,
  buildPurgeNoteBody,
  buildRemoteLinkBody,
  buildRemoteLinkUrl,
  confluencePageUrl,
} from './pages.js';

const SEED_KEY = 'lf:demo:seeded';
const SEED_LABEL = DEMO_LABEL;

async function readJson(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function writeJson(key, value) {
  await kvs.set(key, JSON.stringify(value));
}

function projectKeyFromIssueKey(issueKey) {
  if (typeof issueKey !== 'string') return null;
  const match = issueKey.match(/^([A-Z][A-Z0-9_]+)-\d+$/);
  return match ? match[1] : null;
}

// The demo space key is only used to build a human-readable remote-link URL.
// Set LANDFALL_DEMO_SPACE_KEY when the Confluence space key differs from the
// Jira project key. Page creation itself uses a numeric spaceId (see below).
function spaceKeyFor(projectKey) {
  return process.env.LANDFALL_DEMO_SPACE_KEY || projectKey;
}

/**
 * Collect EVERY distinct spaceId from a Confluence v2 page-list response,
 * with `current` pages ahead of drafts/archived pages. Pure, so ordering and
 * de-duplication are testable without a site. The page id is kept only so the
 * operator can see where each candidate came from; no page content is logged
 * [S18]. Pages without a spaceId are skipped.
 */
export function collectSpaceIds(body) {
  if (!body || !Array.isArray(body.results)) return [];
  const current = [];
  const other = [];
  const seen = new Set();
  for (const page of body.results) {
    const id = page?.spaceId;
    if (id === undefined || id === null || String(id) === '') continue;
    const spaceId = String(id);
    if (seen.has(spaceId)) continue;
    seen.add(spaceId);
    const entry = {
      spaceId,
      pageId: page.id ? String(page.id) : null,
      status: page.status || null,
    };
    if (page.status === 'current') current.push(entry);
    else other.push(entry);
  }
  return [...current, ...other];
}

/** First candidate, retained as a convenience wrapper for older tests. */
export function selectSpacePage(body) {
  return collectSpaceIds(body)[0] || null;
}

/** Convenience wrapper that returns only the first candidate's id. */
export function spaceIdFromPageList(body) {
  return selectSpacePage(body)?.spaceId || null;
}

/**
 * True only for the Confluence 404 that means "this space cannot take a page".
 * A 404 with any other reason (or a 400) is a real failure and must not be
 * swallowed by trying another space.
 */
export function isRetryableSpaceFailure(status, detail) {
  return status === 404 &&
    /Could not create content with type page/i.test(String(detail || ''));
}

/**
 * Resolve all usable spaceIds with ZERO new scopes. An explicit env override
 * avoids the read entirely; otherwise a 25-page list uses the existing
 * read:page:confluence scope. We never call the space-list endpoint, which
 * would need read:space:confluence.
 */
export async function resolveSpaceIds() {
  const configured = process.env.LANDFALL_DEMO_SPACE_ID;
  if (configured) {
    console.log(`Landfall demo seed: using LANDFALL_DEMO_SPACE_ID=${configured}`);
    return [{
      spaceId: String(configured),
      source: 'LANDFALL_DEMO_SPACE_ID',
      pageId: null,
      status: null,
    }];
  }
  try {
    const response = await asUser().requestConfluence(
      route`/wiki/api/v2/pages?limit=25`
    );
    if (!response?.ok) {
      console.error('Landfall demo seed: spaceId lookup failed', response?.status);
      return [];
    }
    const candidates = collectSpaceIds(await responseBody(response));
    if (candidates.length === 0) {
      console.warn(
        'Landfall demo seed: no page with a spaceId in the first 25 pages; ' +
        'set LANDFALL_DEMO_SPACE_ID to a writable Confluence space id'
      );
      return [];
    }
    console.log(
      `Landfall demo seed: candidate spaceIds=[${candidates.map((item) => item.spaceId).join(', ')}]; ` +
      `first from pageId=${candidates[0].pageId || 'unknown'} ` +
      `(status=${candidates[0].status || 'unknown'}); set LANDFALL_DEMO_SPACE_ID to override`
    );
    return candidates.map((item) => ({ ...item, source: 'v2 page list' }));
  } catch (error) {
    console.error('Landfall demo seed: spaceId lookup threw:', error.message);
    return [];
  }
}

/** First 200 chars of an error body, shared by every seed write path. Pure. */
export function responseDetail(body, status) {
  if (body) return String(JSON.stringify(body)).slice(0, 200);
  return String(status ?? 'no response body').slice(0, 200);
}

async function responseBody(response) {
  if (typeof response.text !== 'function') return null;
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return { raw };
  }
}

async function createIssue({ projectKey, summary, note }) {
  const response = await asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        summary,
        issuetype: { name: 'Task' },
        labels: [SEED_LABEL],
        description: {
          type: 'doc',
          version: 1,
          content: [{
            type: 'paragraph',
            content: [{ type: 'text', text: note }],
          }],
        },
      },
    }),
  });
  const body = await responseBody(response);
  if (!response.ok) return { ok: false, status: response.status, body };
  return {
    ok: true,
    status: response.status,
    id: body?.id || null,
    key: body?.key || null,
    summary,
  };
}

// "Blocks": the blocker is the outward issue, the main issue is inward, so
// facts.js reads the blocker as `outwardIssue` and treats it as open.
async function linkBlocker({ mainKey, blockerKey }) {
  const response = await asUser().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: { name: 'Blocks' },
      inwardIssue: { key: mainKey },
      outwardIssue: { key: blockerKey },
    }),
  });
  return { ok: response.ok, status: response.status };
}

// Confluence v1 POST /wiki/rest/api/content returns 410 Gone, so page
// creation uses the v2 endpoint. Its body shape requires a numeric spaceId and
// { representation: 'storage', value } - note this differs from the v1 nested
// `body.storage` shape. No new scope: create uses write:page:confluence and
// the candidates came from resolveSpaceIds() above.
//
// On a fresh site the first space may exist but reject page creation with
// 404 "Could not create content with type page". That is a space problem, not
// a bad request, so we try the next candidate before giving up.
export async function createPage({ spaceIds, title, body }) {
  const candidates = Array.isArray(spaceIds) ? spaceIds : [spaceIds].filter(Boolean);
  const attempts = [];
  for (const candidate of candidates) {
    const spaceId = typeof candidate === 'string' ? candidate : candidate?.spaceId;
    if (!spaceId) continue;

    const response = await asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId,
        status: 'current',
        title,
        body: { representation: 'storage', value: body },
      }),
    });
    const page = await responseBody(response);
    if (response.ok) {
      return {
        ok: true,
        status: response.status,
        id: String(page?.id || ''),
        title,
        spaceId,
        // The v2 response carries a guaranteed-valid link to this page.
        url: confluencePageUrl(page),
        attempts,
      };
    }

    // Capture the body once - response.text() can only be consumed a single
    // time - and surface the first 200 chars in the UI status and app logs.
    const detail = responseDetail(page, response.status);
    attempts.push({ spaceId, status: response.status, detail });
    console.error(
      'Landfall demo seed: Confluence create page failed in space',
      spaceId, response.status, detail
    );
    if (!isRetryableSpaceFailure(response.status, detail)) break;
  }

  const last = attempts[attempts.length - 1] || {};
  console.error('Landfall demo seed: no writable spaceId left after', attempts.length, 'attempt(s)');
  return {
    ok: false,
    status: last.status ?? null,
    detail: last.detail || 'No spaceId candidates were available',
    attempts,
  };
}

// Labels are a human convenience; the id list in KVS is authoritative for
// purge, so a failed label write is recorded but does not fail the seed.
async function addPageLabel(pageId) {
  const response = await asUser().requestConfluence(
    route`/wiki/rest/api/content/${pageId}/label`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: 'global', name: DEMO_LABEL }),
    }
  );
  return { ok: response.ok, status: response.status };
}

async function addRemoteLink({ issueKey, spaceKey, page }) {
  const baseUrl = process.env.LANDFALL_DEMO_CONFLUENCE_BASE_URL || '';
  const url = buildRemoteLinkUrl({
    url: page.url,
    baseUrl,
    spaceKey,
    pageId: page.id,
  });
  if (!url) {
    // Jira returns 400 for a missing/relative object.url, so fail here with a
    // clearer message instead of sending a payload we know it will reject.
    const detail = 'No absolute Confluence URL; set LANDFALL_DEMO_CONFLUENCE_BASE_URL to an https base URL';
    console.error('Landfall demo seed: remote link skipped', detail);
    return { ok: false, status: null, detail, issueKey, pageId: page.id };
  }

  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/remotelink`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRemoteLinkBody({
        url,
        baseUrl,
        spaceKey,
        pageId: page.id,
        title: page.title,
      })),
    }
  );
  const body = await responseBody(response);
  if (!response.ok) {
    const detail = responseDetail(body, response.status);
    console.error('Landfall demo seed: Jira remote link failed', response.status, detail);
    return { ok: false, status: response.status, detail, body, issueKey, pageId: page.id, url };
  }
  return {
    ok: true,
    status: response.status,
    id: body?.id || null,
    issueKey,
    pageId: page.id,
    url,
  };
}

async function deleteRemoteLink({ issueKey, linkId }) {
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/remotelink/${linkId}`,
    { method: 'DELETE' }
  );
  return response.ok || response.status === 404;
}

// No delete scope: read the current version, then PUT version.number + 1 with
// an honest purge note. The v2 PUT is the same protected write path Phase 5
// already uses; it is never called with the v1 content PUT (HTTP 410).
async function overwritePageWithPurgeNote(page, at) {
  const read = await asUser().requestConfluence(
    route`/wiki/api/v2/pages/${page.id}?body-format=storage`
  );
  const current = await responseBody(read);
  if (!read.ok) {
    return { ok: read.status === 404, status: read.status, id: page.id };
  }
  const response = await asUser().requestConfluence(
    route`/wiki/api/v2/pages/${page.id}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: String(page.id),
        status: 'current',
        title: current?.title || page.title,
        body: {
          representation: 'storage',
          value: buildPurgeNoteBody(current?.title || page.title, at),
        },
        version: {
          number: (current?.version?.number || 0) + 1,
          message: 'Purged by Landfall demo',
        },
      }),
    }
  );
  return { ok: response.ok, status: response.status, id: page.id };
}

export async function seedDemoData({ issueKey } = {}) {
  const projectKey = projectKeyFromIssueKey(issueKey);
  if (!projectKey) {
    throw new Error('Cannot seed demo data: project key unavailable from issue context');
  }

  const existing = (await readJson(SEED_KEY)) || { issues: [] };
  if ((existing.issues || []).length > 0) {
    return { ok: true, seeded: false, reason: 'Demo data already exists', ...existing };
  }

  const spaceKey = spaceKeyFor(projectKey);
  // Resolve before any artifact is created: no usable spaceId must fail fast
  // and leave no half-seeded issues behind.
  const spaces = await resolveSpaceIds();
  if (spaces.length === 0) {
    throw new Error(
      'Cannot seed demo data: no Confluence spaceId available. ' +
      'Set LANDFALL_DEMO_SPACE_ID to a writable Confluence space id and re-run seed.'
    );
  }
  const first = spaces[0];
  const spaceHint = `[spaceIds=${spaces.map((item) => item.spaceId).join(',')} ` +
    `${first.source === 'LANDFALL_DEMO_SPACE_ID'
      ? 'from LANDFALL_DEMO_SPACE_ID'
      : 'auto-detected; set LANDFALL_DEMO_SPACE_ID to override'}]`;

  const record = {
    issues: [],
    blocker: null,
    pages: [],
    links: [],
    label: SEED_LABEL,
    projectKey,
    spaceKey,
    spaceId: first.spaceId,
    spaceIdSource: first.source,
    spaceIdSourcePageId: first.pageId,
    spaceIdCandidates: spaces.map((item) => item.spaceId),
    seededAt: new Date().toISOString(),
    errors: [],
  };

  // Persist after each stage so a partial failure can still be purged.
  const persist = async () => { await writeJson(SEED_KEY, record); };

  // 1. Main issue: no acceptance criteria, so the engine's hard gate fires.
  const main = await createIssue({
    projectKey,
    summary: '[Landfall Demo] Rework webhook retry queue',
    note: 'Landfall demo seed issue: the Payouts v2 webhook retry queue needs reworking. Safe to remove with the Purge demo data button.',
  });
  if (!main.ok) return { ok: false, seeded: false, status: main.status, body: main.body };
  record.issues.push({ id: main.id, key: main.key, summary: main.summary });
  await persist();

  // 2. Open blocker plus the "Blocks" issue link.
  const blocker = await createIssue({
    projectKey,
    summary: '[Landfall Demo] Add idempotency_key column',
    note: 'Landfall demo blocker: add an idempotency_key column before the retry queue can be reworked.',
  });
  if (blocker.ok) {
    record.issues.push({ id: blocker.id, key: blocker.key, summary: blocker.summary });
    record.blocker = { id: blocker.id, key: blocker.key, summary: blocker.summary };
    if (main.key && blocker.key) {
      const linked = await linkBlocker({ mainKey: main.key, blockerKey: blocker.key });
      record.blockerLink = linked;
      if (!linked.ok) record.errors.push(`Issue link failed (${linked.status})`);
    }
  } else {
    record.errors.push(`Blocker issue failed (${blocker.status})`);
  }
  await persist();

  // 3. Spec page first, then the strictly newer ADR-014 page. Titles include
  // the fresh main issue key so repeated seeds never collide with the pages
  // left behind by purge (we deliberately cannot delete Confluence pages).
  const spec = await createPage({
    spaceIds: spaces,
    title: specTitle(main.key),
    body: buildSpecBody(),
  });
  if (spec.ok) {
    record.spaceId = spec.spaceId;
    record.pages.push({
      id: spec.id, title: spec.title, kind: 'spec',
      spaceId: spec.spaceId, url: spec.url || null,
    });
    const labelled = await addPageLabel(spec.id);
    if (!labelled.ok) record.errors.push(`Spec label failed (${labelled.status})`);
  } else {
    record.errors.push(`Spec page failed (${spec.status}): ${spec.detail || 'no response body'} ${spaceHint}`);
  }
  await persist();

  const adr = await createPage({
    spaceIds: spaces,
    title: adrTitle(main.key),
    body: buildAdrBody(),
  });
  if (adr.ok) {
    record.spaceId = adr.spaceId;
    record.pages.push({
      id: adr.id, title: adr.title, kind: 'decision',
      spaceId: adr.spaceId, url: adr.url || null,
    });
    const labelled = await addPageLabel(adr.id);
    if (!labelled.ok) record.errors.push(`ADR label failed (${labelled.status})`);
  } else {
    record.errors.push(`ADR page failed (${adr.status}): ${adr.detail || 'no response body'} ${spaceHint}`);
  }
  await persist();

  // 4. Remote links make the pages discoverable by P9-1's spec reader.
  for (const page of record.pages) {
    const link = await addRemoteLink({ issueKey: main.key, spaceKey, page });
    record.links.push(link);
    if (!link.ok) {
      record.errors.push(`Remote link ${page.id} failed (${link.status}): ${link.detail || 'no response body'}`);
    }
  }
  // Only a POST that returned res.ok counts as a created link. Failed attempts
  // stay in record.links so purge can still try to remove any partial artifact.
  record.linksCreated = record.links.filter((link) => link.ok).length;
  await persist();

  return {
    ok: true,
    seeded: true,
    partial: record.errors.length > 0,
    ...record,
  };
}

export async function purgeDemoData() {
  const existing = (await readJson(SEED_KEY)) || {};
  const issues = existing.issues || [];
  const pages = existing.pages || [];
  const links = existing.links || [];

  if (issues.length === 0 && pages.length === 0) {
    return { ok: true, purged: false, reason: 'No seeded demo data found', remaining: 0 };
  }

  const results = { links: [], issues: [], pages: [] };
  const remainingIssues = [];
  const remainingPages = [];

  // 1. Remote links must go before their issues are deleted.
  for (const link of links) {
    if (!link?.id || !link?.issueKey) continue;
    const ok = await deleteRemoteLink({ issueKey: link.issueKey, linkId: link.id });
    results.links.push({ id: link.id, ok });
  }

  // 2. Issues (main + blocker). A 404 means already gone, so it counts as removed.
  for (const issue of issues) {
    const idOrKey = issue.key || issue.id;
    if (!idOrKey) continue;
    const response = await asUser().requestJira(
      route`/rest/api/3/issue/${idOrKey}`,
      { method: 'DELETE' }
    );
    const body = await responseBody(response);
    const ok = response.ok || response.status === 404;
    results.issues.push({ key: issue.key || null, id: issue.id || null, status: response.status, ok, body });
    if (!ok) remainingIssues.push(issue);
  }

  // 3. Pages: no delete scope, so overwrite with a visible purge note.
  const at = Date.now();
  for (const page of pages) {
    if (!page?.id) continue;
    const outcome = await overwritePageWithPurgeNote(page, at);
    results.pages.push(outcome);
    if (!outcome.ok) remainingPages.push(page);
  }

  const remaining = remainingIssues.length + remainingPages.length;
  if (remaining === 0) {
    await kvs.delete(SEED_KEY);
  } else {
    await writeJson(SEED_KEY, {
      ...existing,
      issues: remainingIssues,
      pages: remainingPages,
      links: [],
    });
  }

  return {
    ok: remaining === 0,
    purged: remaining === 0,
    removed: results.issues.filter((item) => item.ok).length,
    remaining,
    results,
    pagesNoted: results.pages.filter((item) => item.ok).length,
  };
}
