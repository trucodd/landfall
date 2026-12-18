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
export async function deleteOwnComment({ issueKey, commentId }) {
  if (!commentId) {
    return { ok: false, status: 404, body: { errorMessages: ['No comment id recorded'] } };
  }
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/comment/${commentId}`,
    { method: 'DELETE' }
  );
  return loadBody(response);
}

// ---------------------------------------------------------------------------
// 4. update-page-section -> restore the previous page version using the
//    v1 "Restore content version" operation (the v1 content PUT is gone).
// ---------------------------------------------------------------------------
export async function restorePageVersion({ pageId, versionNumber }) {
  if (!pageId || !versionNumber) {
    return { ok: false, status: 400, body: { errorMessages: ['pageId and versionNumber are required'] } };
  }
  const response = await asUser().requestConfluence(
    route`/wiki/rest/api/content/${pageId}/version`,
    {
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
    }
  );
  return loadBody(response);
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
