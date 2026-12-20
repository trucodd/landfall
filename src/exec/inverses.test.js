// Rollback inverse tests: Bitbucket deletes/declines must use the signed
// bridge with the identifiers captured at forward-write time only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteBranch, deleteOwnComment, declinePr, restorePage } from './inverses.js';

// Minimal Forge product response: bodyOf() only needs text().
function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, text: async () => JSON.stringify(body) };
}

test('deleteBranch maps to the bridge delete-branch action', async () => {
  const calls = [];
  const bridge = async (action, payload) => {
    calls.push({ action, payload });
    return { ok: true, status: 200, branch: payload.branch, body: { ok: true } };
  };
  const result = await deleteBranch({ branch: 'feature/landfall-land', bridge });
  assert.deepEqual(calls, [{
    action: 'delete-branch',
    payload: { branch: 'feature/landfall-land' },
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
});

test('declinePr maps to the bridge decline-pr action', async () => {
  const calls = [];
  const bridge = async (action, payload) => {
    calls.push({ action, payload });
    return { ok: true, status: 200, prId: payload.prId, body: { ok: true } };
  };
  const result = await declinePr({ prId: 42, bridge });
  assert.deepEqual(calls, [{ action: 'decline-pr', payload: { prId: 42 } }]);
  assert.equal(result.ok, true);
});

test('missing rollback identifiers fail closed without any bridge call', async () => {
  let called = false;
  const bridge = async () => {
    called = true;
    return { ok: true, status: 200 };
  };
  const branch = await deleteBranch({ bridge });
  const pr = await declinePr({ bridge });
  assert.equal(called, false);
  assert.equal(branch.ok, false);
  assert.equal(pr.ok, false);
  assert.equal(branch.status, 400);
  assert.equal(pr.status, 400);
});

test('a bridge failure is reported with its status but no upstream body', async () => {
  const result = await deleteBranch({
    branch: 'feature/landfall-land',
    bridge: async () => ({ ok: false, status: 401, body: { errorMessages: ['Unauthorized'] } }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { errorMessages: ['Unauthorized'] });
});

// ---------------------------------------------------------------------------
// Confluence restore: v2 body restore, v1 fallback, and the version guard.
// ---------------------------------------------------------------------------

test('restorePage writes the cached before body through the v2 PUT', async () => {
  const calls = [];
  const requestPage = async (pageId, init) => {
    calls.push({ pageId, init });
    if (init.method === 'GET') {
      return jsonResponse({ id: pageId, title: 'Retry semantics', version: { number: 7 } });
    }
    return jsonResponse({ id: pageId, version: { number: 8 } });
  };
  const result = await restorePage({
    pageId: '7536649',
    cached: { before: { version: 6, value: '<h2>Retry semantics</h2><p>old</p>' } },
    targetVersion: 6,
    requestPage,
    requestVersion: async () => {
      throw new Error('the v1 restore must not be called when before.value exists');
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((call) => call.init.method), ['GET', 'PUT']);
  assert.equal(calls[0].pageId, '7536649');
  const put = JSON.parse(calls[1].init.body);
  // The v2 update requires current version + 1, exactly like the forward write.
  assert.equal(put.version.number, 8);
  assert.equal(put.title, 'Retry semantics');
  assert.equal(put.body.representation, 'storage');
  assert.equal(put.body.value, '<h2>Retry semantics</h2><p>old</p>');
});

test('restorePage falls back to the v1 version restore when before.value is missing', async () => {
  const calls = [];
  const requestPage = async (pageId, init) => {
    calls.push({ kind: 'page', pageId, init });
    return jsonResponse({ id: pageId, title: 'Spec', version: { number: 5 } });
  };
  const requestVersion = async (pageId, init) => {
    calls.push({ kind: 'version', pageId, init });
    return jsonResponse({ number: 4 });
  };
  const result = await restorePage({
    pageId: '7536649',
    // No before body; target derived from the post-write version - 1.
    cached: { after: { version: 5 } },
    targetVersion: 4,
    requestPage,
    requestVersion,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((call) => call.kind), ['page', 'version']);
  const post = JSON.parse(calls[1].init.body);
  assert.equal(post.operationKey, 'restore');
  assert.equal(post.params.versionNumber, 4);
});

test('restorePage skips the v1 restore when the target version is current or newer', async () => {
  let versionCalls = 0;
  const result = await restorePage({
    pageId: '7536649',
    cached: { version: 6 }, // target 5
    targetVersion: 5,
    requestPage: async () => jsonResponse({ title: 'Spec', version: { number: 5 } }),
    requestVersion: async () => {
      versionCalls += 1;
      return jsonResponse({});
    },
  });

  // Confluence would answer 400 for restoring the current version; skip first.
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.status, 409);
  assert.match(result.reason, /not older than current/);
  assert.equal(versionCalls, 0);
});

// ---------------------------------------------------------------------------
// Comment delete: a 404 from Jira means the comment is already gone.
// ---------------------------------------------------------------------------

test('deleteOwnComment treats an HTTP 404 as already gone, not a failure', async () => {
  const calls = [];
  const result = await deleteOwnComment({
    issueKey: 'LF-61',
    commentId: '10042',
    requestComment: async (issueKey, commentId, init) => {
      calls.push({ issueKey, commentId, init });
      return jsonResponse({ errorMessages: ['Comment not found'] }, { ok: false, status: 404 });
    },
  });

  assert.deepEqual(calls, [{ issueKey: 'LF-61', commentId: '10042', init: { method: 'DELETE' } }]);
  // Not a success (nothing was reversed) but a deliberate skip, so the
  // rollback can continue instead of failing forever on a deleted comment.
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.alreadyGone, true);
  assert.equal(result.status, 404);
  assert.match(result.reason, /already deleted/);
});

test('deleteOwnComment keeps a non-404 error as a failure', async () => {
  const result = await deleteOwnComment({
    issueKey: 'LF-61',
    commentId: '10042',
    requestComment: async () => jsonResponse(
      { errorMessages: ['Forbidden'] },
      { ok: false, status: 403 }
    ),
  });

  assert.equal(result.ok, false);
  assert.equal(result.skipped, undefined);
  assert.equal(result.alreadyGone, undefined);
  assert.equal(result.status, 403);
});

test('deleteOwnComment still fails closed when no comment id was recorded', async () => {
  let called = false;
  const result = await deleteOwnComment({
    issueKey: 'LF-61',
    commentId: null,
    requestComment: async () => {
      called = true;
      return jsonResponse({}, { ok: true, status: 204 });
    },
  });

  // A missing id is an unknown state, never "already gone": no request is made
  // and the outcome stays a failure.
  assert.equal(called, false);
  assert.equal(result.ok, false);
  assert.equal(result.skipped, undefined);
  assert.equal(result.alreadyGone, undefined);
});
