// Stage 4 - the four site-scoped write primitives (P5-2).
//
// Every call is asUser() with a `route` path and a typed outcome object. The
// saga above this module owns idempotency, retries and compensation ordering;
// these functions only perform one bounded write and report what they did.
// Bitbucket writes live in the companion app because workspace scopes cannot
// be mixed with site scopes [S73]. Steps 5 and 6 reach that app through the
// signed bridge client only when the plan says they are executable.
//
// A dev-only 429 hook makes the demo's rate-limit beat reproducible: set
// LANDFALL_FORCE_429_STEP to a step type to fail its first attempt once.

import { asUser, route } from '@forge/api';
import kvs from '@forge/kvs';
import { callBitbucketBridge } from './bitbucket-client.js';
import { LANDFALL_BRANCH } from './plan.js';

export async function bodyOf(response) {
  if (typeof response.text !== 'function') return null;
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return { raw };
  }
}

function outcome(response, extra = {}) {
  return { ok: response.ok, status: response.status, body: null, ...extra };
}

export async function loadBody(response, extra = {}) {
  return outcome(response, { ...extra, body: await bodyOf(response) });
}

function text(value) {
  const content = String(value ?? '');
  return content ? { type: 'text', text: content } : null;
}

/** ADF summary posted after execution - distinct from the pre-flight verdict. */
export function buildExecutionDocument({ verdict, sources = [], runId }) {
  const content = [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: [text('Landfall execution summary')].filter(Boolean),
    },
    {
      type: 'paragraph',
      content: [text(
        `Run ${runId || 'unknown'}: ${verdict?.band || 'unknown'} ` +
        `(${verdict?.score ?? 0}/100). Approved plan executed with compensated writes.`
      )].filter(Boolean),
    },
  ];
  if (sources.length > 0) {
    content.push({
      type: 'bulletList',
      content: sources.map((source) => ({
        type: 'listItem',
        content: [{ type: 'paragraph', content: [text(source)].filter(Boolean) }],
      })),
    });
  }
  return { version: 1, type: 'doc', content };
}

export async function updateIssueFields({ issueKey, diff = {} }) {
  const beforeResponse = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=labels`
  );
  const beforeBody = await bodyOf(beforeResponse);
  const before = beforeBody?.fields?.labels || [];

  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { labels: diff.labels || [] } }),
    }
  );
  return loadBody(response, { before, after: diff.labels || [] });
}

export async function transitionIssue({ issueKey, diff = {} }) {
  const current = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=status`
  );
  const currentBody = await bodyOf(current);
  const before = currentBody?.fields?.status?.name || null;

  const transitions = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/transitions`
  );
  const transitionBody = await bodyOf(transitions);
  const wanted = diff.to || 'In Progress';
  const match = (transitionBody?.transitions || []).find(
    (item) => item.name === wanted || item.to?.name === wanted
  );
  if (!match) {
    return {
      ok: false,
      status: 404,
      body: { errorMessages: [`Transition not available: ${wanted}`] },
      before,
    };
  }

  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/transitions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: match.id } }),
    }
  );
  return loadBody(response, { before, after: wanted, transitionId: match.id });
}

export async function postBuildComment({ issueKey, verdict, sources, runId }) {
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/comment`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: buildExecutionDocument({ verdict, sources, runId }) }),
    }
  );
  return loadBody(response);
}

/** Replace one storage-format section, keeping a changelog note. */
export function replaceSection(html, title, replacement, note) {
  const source = String(html || '');
  const heading = new RegExp(`<h[1-6][^>]*>\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*</h[1-6]>`, 'i');
  const match = heading.exec(source);
  const entry = `<p>${replacement}</p><p><em>${note || 'Updated by Landfall'}</em></p>`;
  if (!match) return `${source}${entry}`;

  const start = match.index + match[0].length;
  const next = source.slice(start).search(/<h[1-6][^>]*>/i);
  const end = next === -1 ? source.length : start + next;
  return `${source.slice(0, start)}${entry}${source.slice(end)}`;
}

export async function updatePageSection({ pageId, diff = {}, runId }) {
  if (process.env.LANDFALL_FORCE_429_STEP === 'update-page-section') {
    const key = `lf:force429:${runId}:update-page-section`;
    const count = Number(await kvs.get(key) || 0);
    await kvs.set(key, String(count + 1));
    if (count === 0) {
      return {
        ok: false,
        status: 429,
        simulated: true,
        body: { errorMessages: ['Simulated rate limit for the demo beat'] },
      };
    }
  }

  // Read the current page. Prefer the v2 API; the v1 content GET still
  // works on some sites (only the v1 content PUT has been removed), so
  // fall back to it for reading [S73].
  let pageResponse = await asUser().requestConfluence(
    route`/wiki/api/v2/pages/${pageId}?body-format=storage`
  );
  let page = await bodyOf(pageResponse);
  if (!pageResponse.ok || !page?.body?.storage?.value) {
    pageResponse = await asUser().requestConfluence(
      route`/wiki/rest/api/content/${pageId}?expand=body.storage,version`
    );
    page = await bodyOf(pageResponse);
  }
  if (!page?.body?.storage?.value) {
    return { ok: false, status: pageResponse.status, body: { errorMessages: ['Spec body unavailable'] } };
  }

  const before = {
    version: page.version?.number || 0,
    value: page.body.storage.value,
  };
  const value = replaceSection(
    before.value,
    diff.section || 'Retry semantics',
    diff.replacement || 'Delivery is at-least-once with idempotent consumers.',
    diff.note || 'Updated by Landfall with ADR-014 decision language'
  );

  // The v2 update requires version.number = current + 1.
  const newVersion = before.version + 1;
  const response = await asUser().requestConfluence(
    route`/wiki/api/v2/pages/${pageId}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: String(pageId),
        status: 'current',
        title: page.title || 'Spec',
        body: { representation: 'storage', value },
        version: {
          number: newVersion,
          message: diff.note || 'Updated by Landfall',
        },
      }),
    }
  );
  const result = await loadBody(response, {
    before: { version: before.version, value: before.value },
    after: { version: newVersion },
  });
  if (!result.ok) {
    console.error('updatePageSection PUT failed:', result.status, JSON.stringify(result.body));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Bitbucket companion writes (steps 5 and 6).
//
// These use the signed webtrigger client instead of a product REST API. The
// small `after` payloads are what the saga caches and rollback reads: a branch
// name for step 5 and a PR id (plus its URL when the bridge returns one) for
// step 6. No secret or webtrigger URL is ever placed in these outcomes.
// ---------------------------------------------------------------------------

function bridgeOutcome(result, extra = {}) {
  return {
    ok: Boolean(result?.ok),
    status: result?.status ?? (result?.ok ? 200 : 500),
    body: result?.body ?? null,
    ...(result?.reason ? { reason: result.reason } : {}),
    ...extra,
  };
}

export async function createBranch({ diff = {}, bridge = callBitbucketBridge } = {}) {
  const branch = diff.branch || LANDFALL_BRANCH;
  const result = await bridge('create-branch', { branch });
  return bridgeOutcome(result, { branch, after: { branch } });
}

export async function createPrDraft({ diff = {}, bridge = callBitbucketBridge } = {}) {
  const title = diff.title || 'Landfall: context-complete draft PR';
  const branch = diff.branch || LANDFALL_BRANCH;
  const result = await bridge('create-pr-draft', { title, branch });
  const after = { branch, prId: result?.prId ?? null, url: result?.url ?? null };
  return bridgeOutcome(result, { ...after, after });
}

/** Dispatch one step to its write primitive (site-scoped or Bitbucket bridge). */
export async function performWrite(step, context = {}) {
  // Defense in depth: deferred steps are ledger-only bookkeeping in the saga,
  // and a deferred step must never reach a site or bridge write primitive.
  if (step.deferred) {
    return {
      ok: false,
      status: 400,
      body: { errorMessages: [`Step ${step.type} is deferred; no write primitive invoked`] },
    };
  }
  // Defense in depth: the saga's per-state allowlist already gates this,
  // but the write primitive re-checks its own run state.
  if (context.runState !== 'EXECUTING') {
    return {
      ok: false,
      status: 403,
      body: { errorMessages: [`Write primitive not permitted in run state ${context.runState}`] },
    };
  }
  const { issueKey, runId, verdict, sources } = context;
  switch (step.type) {
    case 'update-issue-fields':
      return updateIssueFields({ issueKey, diff: step.diff });
    case 'transition-issue':
      return transitionIssue({ issueKey, diff: step.diff });
    case 'post-comment':
      return postBuildComment({ issueKey, verdict, sources, runId });
    case 'update-page-section':
      return updatePageSection({
        pageId: step.pageId || pageIdFromTarget(step.target),
        diff: step.diff,
        runId,
      });
    case 'create-branch':
      return createBranch({ diff: step.diff, bridge: context.bitbucketBridge });
    case 'create-pr-draft':
      return createPrDraft({ diff: step.diff, bridge: context.bitbucketBridge });
    default:
      return { ok: false, status: 400, body: { errorMessages: [`No site write for ${step.type}`] } };
  }
}

function pageIdFromTarget(target) {
  const match = String(target || '').match(/page\/(\d+)/);
  return match ? match[1] : null;
}




