// Unit tests for the signed Bitbucket bridge client. All I/O is injected, so
// no webtrigger is contacted and no real secret is used.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  SIGNATURE_HEADER,
  bridgeSignature,
  buildBridgeBody,
  callBitbucketBridge,
} from './bitbucket-client.js';

const SECRET = 'unit-test-shared-secret';
const URL = 'https://abc123.webtrigger.us-east-1.atlassian.app/hook';
const CONFIG = { configured: true, url: URL, repo: 'workspace/repo', secret: SECRET };

function okResponse(data) {
  return { ok: true, status: 200, text: async () => JSON.stringify(data) };
}

test('the signature is the raw hex HMAC of the exact serialized body', async () => {
  let seen = null;
  const result = await callBitbucketBridge(
    'create-branch',
    { branch: 'feature/landfall-land' },
    {
      loadConfig: async () => CONFIG,
      fetchImpl: async (url, init) => {
        seen = { url, init };
        return okResponse({ ok: true, branch: 'feature/landfall-land' });
      },
    }
  );

  assert.equal(seen.url, URL);
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['Content-Type'], 'application/json');

  const expected = crypto.createHmac('sha256', SECRET)
    .update(seen.init.body, 'utf8')
    .digest('hex');
  assert.equal(seen.init.headers[SIGNATURE_HEADER], expected);
  // The companion's verifySignature() compares the raw digest; a prefix
  // would make every request fail with 401.
  assert.equal(seen.init.headers[SIGNATURE_HEADER].startsWith('sha256='), false);
  assert.equal(bridgeSignature(SECRET, seen.init.body), expected);

  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body, {
    branch: 'feature/landfall-land',
    action: 'create-branch',
    workspace: 'workspace',
    repo: 'repo',
  });
  assert.equal(result.ok, true);
  assert.equal(result.branch, 'feature/landfall-land');
});

test('get-context is a supported read action on the same signed bridge', async () => {
  let seen = null;
  const result = await callBitbucketBridge('get-context', {}, {
    loadConfig: async () => CONFIG,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return okResponse({
        ok: true,
        repo: 'workspace/repo',
        defaultBranch: 'main',
        branches: ['main', 'feature/x'],
        pullRequests: [{ id: 7, state: 'OPEN' }],
      });
    },
  });

  // A read uses the identical signing contract as a write.
  const expected = crypto.createHmac('sha256', SECRET)
    .update(seen.init.body, 'utf8')
    .digest('hex');
  assert.equal(seen.init.headers[SIGNATURE_HEADER], expected);

  const body = JSON.parse(seen.init.body);
  assert.equal(body.action, 'get-context');
  assert.equal(body.workspace, 'workspace');
  assert.equal(body.repo, 'repo');

  assert.equal(result.ok, true);
  assert.equal(result.body.defaultBranch, 'main');
  assert.deepEqual(result.body.branches, ['main', 'feature/x']);
});

test('body builder never lets callers override the action or repository', () => {
  const body = JSON.parse(buildBridgeBody(
    'decline-pr',
    { repo: 'workspace/repo' },
    { action: 'create-branch', workspace: 'evil', repo: 'evil', prId: 7 }
  ));
  assert.equal(body.action, 'decline-pr');
  assert.equal(body.workspace, 'workspace');
  assert.equal(body.repo, 'repo');
  assert.equal(body.prId, 7);
});

test('a Jira-only install fails closed without calling the webtrigger', async () => {
  let called = false;
  const result = await callBitbucketBridge('create-branch', { branch: 'b' }, {
    loadConfig: async () => ({ configured: false, url: URL, repo: 'workspace/repo', secret: SECRET }),
    fetchImpl: async () => {
      called = true;
      return okResponse({ ok: true });
    },
  });
  assert.equal(called, false);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  const text = JSON.stringify(result);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(URL), false);
});

test('a non-2xx bridge response is a clean error with no URL or secret leak', async () => {
  const result = await callBitbucketBridge('create-pr-draft', { title: 't', branch: 'b' }, {
    loadConfig: async () => CONFIG,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ ok: false, error: 'Unauthorized' }),
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  const text = JSON.stringify(result);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(URL), false);
});

test('an aborted request becomes a timeout outcome, not a secret-bearing error', async () => {
  const result = await callBitbucketBridge('create-branch', { branch: 'b' }, {
    loadConfig: async () => CONFIG,
    timeoutMs: 5,
    fetchImpl: (_url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 504);
  const text = JSON.stringify(result);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(URL), false);
});
