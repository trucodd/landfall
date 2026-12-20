// Phase 6 - inverse primitives for the LIFO rollback stack.
//
// Each function undoes one executed write using the before/after state
// captured in the write's idempotency cache. They mirror the forward
// primitives in writes.js but target the "before" state. Every call is
// asUser() with a route-tagged path, and each returns the same typed
// outcome shape as the forward primitives.

import { asUser, route } from '@forge/api';
import { bodyOf, loadBody } from './writes.js';
import { callBitbucketBridge } from './bitbucket-client.js';

// ---------------------------------------------------------------------------
// 1. update-issue-fields -> restore the previous labels.
// ---------------------------------------------------------------------------
export async function restoreIssueFields({ issueKey, labels }) {
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { labels: labels || [] } }),
    }
  );
  return loadBody(response, { before: { labels: labels || [] }, after: { labels: labels || [] } });
}

// ---------------------------------------------------------------------------
// 2. transition-issue -> revert to the status the issue had before the
//    forward transition. We find the transition that moves the issue back
//    to that status.
// ---------------------------------------------------------------------------
export async function revertTransition({ issueKey, to }) {
  const transitions = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/transitions`
  );
  const transitionBody = await bodyOf(transitions);
  const match = (transitionBody?.transitions || []).find(
    (item) => item.name === to || item.to?.name === to
  );
  if (!match) {
    return {
      ok: false,
      status: 404,
      body: { errorMessages: [`Transition back to ${to} is not available`] },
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
  return loadBody(response, { before: { status: to }, after: { status: to } });
}

// ---------------------------------------------------------------------------
// 3. post-comment -> delete the comment the forward write created.
// ---------------------------------------------------------------------------
// Production request for the comment endpoint; injectable so tests never need
// a Forge runtime, exactly like the page requests below.
function defaultCommentRequest(issueKey, commentId, init) {
  return asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/comment/${commentId}`,
    init
  );
}

export async function deleteOwnComment({
  issueKey,
  commentId,
  requestComment = defaultCommentRequest,
}) {
  if (!commentId) {
    // Unknown state, not a proven deletion: keep it a failure so the caller
    // does not record a reversal that never happened.
    return { ok: false, status: 404, body: { errorMessages: ['No comment id recorded'] } };
  }
  const response = await requestComment(issueKey, commentId, { method: 'DELETE' });
  // A real 404 from the DELETE means the comment is already gone - exactly the
  // end state the rollback wants. Report it as a deliberate skip (not a
  // failure, and not a fake reversal) so one already-deleted comment cannot
  // block the whole rollback.
  if (response.status === 404) {
    return {
      ok: false,
      skipped: true,
      alreadyGone: true,
      status: 404,
      reason: 'Comment already deleted',
    };
  }
  return loadBody(response);
}

// ---------------------------------------------------------------------------
// 4. update-page-section -> restore the previous page body.
//
// Two paths, tried in this order by restorePage():
//   a. v2 page update with the cached pre-write storage body. The forward
//      write already cached the whole old body, so no version number has to
//      be guessed - this avoids the v1 restore endpoint's documented 400s
//      ("no version with that number", "that version is the current one").
//   b. v1 "Restore content version" only when the old body is missing. The
//      current version is read first and the call is skipped when the target
//      is not strictly older, which is exactly what Confluence rejects.
//
// Both paths take injectable request functions so unit tests never need a
// Forge runtime or a site.
// ---------------------------------------------------------------------------

// Production request for the v2 page endpoint. pageId is only interpolated
// into the route tag, so the path is always a trusted route.
function defaultPageRequest(pageId, init) {
  return asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, init);
}

// Production request for the v1 content-version endpoint.
function defaultVersionRequest(pageId, init) {
  return asUser().requestConfluence(route`/wiki/rest/api/content/${pageId}/version`, init);
}

/**
 * Path (a): PUT the cached old storage body at the page's current version + 1.
 * This mirrors the forward updatePageSection call, so it uses the same v2
 * contract that is already proven to work on this site.
 */
export async function restorePageBody({
  pageId,
  storageValue,
  requestPage = defaultPageRequest,
  message = 'Landfall rollback',
} = {}) {
  if (!pageId || !storageValue) {
    return { ok: false, status: 400, body: { errorMessages: ['pageId and storageValue are required'] } };
  }

  const currentResponse = await requestPage(pageId, { method: 'GET' });
  const page = await bodyOf(currentResponse);
  if (!currentResponse.ok || !page) {
    return {
      ok: false,
      status: currentResponse.status,
      body: { errorMessages: ['Could not read the current page'] },
    };
  }
  const currentVersion = page.version?.number;
  if (!Number.isInteger(currentVersion) || currentVersion < 1) {
    return {
      ok: false,
      status: 400,
      body: { errorMessages: ['Current page version is unavailable'] },
    };
  }
  // The title is required by the v2 update. Never rename the page: without
  // the current title we fail instead of writing a placeholder.
  if (!page.title) {
    return {
      ok: false,
      status: 400,
      body: { errorMessages: ['Current page title is unavailable'] },
    };
  }

  const response = await requestPage(pageId, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: String(pageId),
      status: 'current',
      title: page.title,
      body: { representation: 'storage', value: storageValue },
      // The v2 update requires version.number = current + 1.
      version: { number: currentVersion + 1, message },
    }),
  });
  return loadBody(response);
}

/** Path (b): restore one historical version through the v1 endpoint. */
export async function restorePageVersion({
  pageId,
  versionNumber,
  requestVersion = defaultVersionRequest,
} = {}) {
  if (!pageId || !versionNumber) {
    return { ok: false, status: 400, body: { errorMessages: ['pageId and versionNumber are required'] } };
  }
  const response = await requestVersion(pageId, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      operationKey: 'restore',
      params: {
        versionNumber,
        message: 'Landfall rollback',
        restoreTitle: true,
      },
    }),
  });
  return loadBody(response);
}

/**
 * Orchestrator used by rollback.js. Prefers the cached old body; otherwise
 * reads the current version and only calls the v1 restore for a strictly
 * older version. A target that is current or newer comes back as
 * `{ ok: false, skipped: true }` so the rollback records SKIPPED, not FAILED.
 */
export async function restorePage({
  pageId,
  cached = {},
  targetVersion = null,
  requestPage = defaultPageRequest,
  requestVersion = defaultVersionRequest,
} = {}) {
  const storageValue = cached?.before?.value;
  if (storageValue) {
    return restorePageBody({ pageId, storageValue, requestPage });
  }

  const currentResponse = await requestPage(pageId, { method: 'GET' });
  const page = await bodyOf(currentResponse);
  if (!currentResponse.ok || !page) {
    return {
      ok: false,
      status: currentResponse.status,
      body: { errorMessages: ['Could not read the current page version'] },
    };
  }
  if (!targetVersion) {
    return { ok: false, status: 400, body: { errorMessages: ['pageId and versionNumber are required'] } };
  }
  const currentVersion = page.version?.number;
  if (Number.isInteger(currentVersion) && targetVersion >= currentVersion) {
    const reason = `Target version ${targetVersion} is not older than current version ${currentVersion}`;
    return { ok: false, skipped: true, status: 409, reason, body: { errorMessages: [reason] } };
  }
  return restorePageVersion({ pageId, versionNumber: targetVersion, requestVersion });
}

// ---------------------------------------------------------------------------
// 5/6. Bitbucket companion inverses -> delete the branch and decline the PR.
//
// These go through the same signed bridge client as the forward writes. The
// identifiers come from the saga's idempotency cache (written by writes.js),
// never from a caller. `bridge` is injectable so unit tests can stay offline.
// ---------------------------------------------------------------------------

function bridgeOutcome(result) {
  return {
    ok: Boolean(result?.ok),
    status: result?.status ?? (result?.ok ? 200 : 500),
    body: result?.body ?? null,
  };
}

export async function deleteBranch({ branch, bridge = callBitbucketBridge } = {}) {
  if (!branch) {
    return { ok: false, status: 400, body: { errorMessages: ['No branch recorded for rollback'] } };
  }
  return bridgeOutcome(await bridge('delete-branch', { branch }));
}

export async function declinePr({ prId, bridge = callBitbucketBridge } = {}) {
  if (prId === undefined || prId === null) {
    return { ok: false, status: 400, body: { errorMessages: ['No PR id recorded for rollback'] } };
  }
  return bridgeOutcome(await bridge('decline-pr', { prId }));
}
