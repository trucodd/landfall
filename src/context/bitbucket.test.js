// Unit tests for Bitbucket context assembly. The bridge and the settings
// reader are injected, so no webtrigger, KVS or Bitbucket API is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BB_CONTEXT_MAX_BRANCHES,
  BB_CONTEXT_MAX_PRS,
  fetchBitbucketContext,
  normalizeBitbucketContext,
} from './bitbucket.js';

const CONFIG = {
  configured: true,
  repo: 'workspace/repo',
  url: 'https://example.webtrigger.atlassian.app/hook',
  secret: 'never-echo-this',
};

test('an unconfigured companion is out of scope, not unverified, and never calls the bridge', async () => {
  let called = 0;
  const context = await fetchBitbucketContext({
    loadConfig: async () => ({ configured: false }),
    bridge: async () => {
      called += 1;
      return { ok: true, body: {} };
    },
  });

  assert.equal(called, 0);
  assert.equal(context.configured, false);
  assert.equal(context.unverified, false);
  assert.equal(context.repo, null);
  assert.deepEqual(context.branches, []);
  assert.deepEqual(context.pullRequests, []);
});

test('an unreadable setting fails closed like an unconfigured companion', async () => {
  let called = 0;
  const context = await fetchBitbucketContext({
    loadConfig: async () => {
      throw new Error('kvs unavailable');
    },
    bridge: async () => {
      called += 1;
      return { ok: true, body: {} };
    },
  });

  assert.equal(called, 0);
  assert.equal(context.configured, false);
  assert.equal(context.unverified, false);
});

test('a successful read is normalised, de-duplicated and stripped of unknown fields', async () => {
  const context = await fetchBitbucketContext({
    loadConfig: async () => CONFIG,
    bridge: async () => ({
      ok: true,
      body: {
        ok: true,
        repo: 'workspace/repo',
        defaultBranch: 'main',
        branches: ['main', 'main', 42, '', 'develop'],
        pullRequests: [
          {
            id: 7,
            title: 'Add retry queue',
            state: 'OPEN',
            sourceBranch: 'feature/retry',
            destinationBranch: 'main',
            url: 'https://bitbucket.org/workspace/repo/pull-requests/7',
            updatedOn: '2026-12-01T10:00:00.000000+00:00',
            secret: 'must-never-escape',
          },
          // No id: not usable as context, dropped.
          { title: 'no id' },
        ],
      },
    }),
  });

  assert.equal(context.configured, true);
  assert.equal(context.unverified, false);
  assert.equal(context.repo, 'workspace/repo');
  assert.equal(context.defaultBranch, 'main');
  assert.deepEqual(context.branches, ['main', 'develop']);
  assert.equal(context.pullRequests.length, 1);
  assert.equal(context.pullRequests[0].id, 7);
  assert.equal(context.pullRequests[0].sourceBranch, 'feature/retry');
  // Explicit mapping, never a spread: upstream-only fields cannot leak.
  assert.equal(Object.hasOwn(context.pullRequests[0], 'secret'), false);
  const text = JSON.stringify(context);
  assert.equal(text.includes('must-never-escape'), false);
  assert.equal(text.includes(CONFIG.secret), false);
});

test('client-side caps bound the bundle even if the companion returns more', () => {
  const branches = Array.from({ length: BB_CONTEXT_MAX_BRANCHES + 20 }, (_, i) => `branch-${i}`);
  const pullRequests = Array.from({ length: BB_CONTEXT_MAX_PRS + 10 }, (_, i) => ({ id: i + 1 }));
  const context = normalizeBitbucketContext({ branches, pullRequests }, 'workspace/repo');

  assert.equal(context.branches.length, BB_CONTEXT_MAX_BRANCHES);
  assert.equal(context.pullRequests.length, BB_CONTEXT_MAX_PRS);
});

test('a failed bridge read is unverified but never throws', async () => {
  const context = await fetchBitbucketContext({
    loadConfig: async () => CONFIG,
    bridge: async () => ({ ok: false, status: 503, reason: 'Bitbucket companion is not configured' }),
  });

  assert.equal(context.configured, true);
  assert.equal(context.unverified, true);
  assert.equal(context.repo, 'workspace/repo');
  assert.equal(context.reason, 'Bitbucket companion is not configured');
  assert.deepEqual(context.branches, []);
  assert.deepEqual(context.pullRequests, []);
});

test('partial upstream data is unverified and carries the warning text', () => {
  const context = normalizeBitbucketContext({
    repo: 'workspace/repo',
    defaultBranch: 'main',
    branches: [],
    pullRequests: [{ id: 3 }],
    warnings: ['branches unavailable: status 403', 17],
  });

  assert.equal(context.unverified, true);
  assert.equal(context.reason, 'branches unavailable: status 403');
  assert.equal(context.pullRequests.length, 1);
});

test('malformed response bodies normalise to an empty, unverified-safe shape', () => {
  for (const body of [null, undefined, 'nope', 42, { branches: 'main', pullRequests: {} }]) {
    const context = normalizeBitbucketContext(body, 'workspace/repo');
    assert.deepEqual(context.branches, []);
    assert.deepEqual(context.pullRequests, []);
    assert.equal(context.defaultBranch, null);
    assert.equal(context.repo, 'workspace/repo');
  }
});
