// Forward-write tests for the two Bitbucket steps. A fake bridge keeps these
// offline while still asserting the exact actions and payloads sent upstream.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionPlan } from './plan.js';
import { createBranch, createPrDraft, performWrite } from './writes.js';

const CONTEXT = { runState: 'EXECUTING', issueKey: 'LFL-1', runId: 'run-1' };

function fakeBridge(calls) {
  return async (action, payload) => {
    calls.push({ action, payload });
    if (action === 'create-branch') {
      return { ok: true, status: 200, branch: payload.branch, body: { ok: true } };
    }
    return {
      ok: true,
      status: 200,
      prId: 42,
      url: 'https://bitbucket.org/workspace/repo/pull-requests/42',
      body: { ok: true },
    };
  };
}

test('create-branch sends the branch name and caches it for rollback', async () => {
  const calls = [];
  const result = await createBranch({
    diff: { branch: 'feature/landfall-land' },
    bridge: fakeBridge(calls),
  });
  assert.deepEqual(calls, [{
    action: 'create-branch',
    payload: { branch: 'feature/landfall-land' },
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.branch, 'feature/landfall-land');
  assert.deepEqual(result.after, { branch: 'feature/landfall-land' });
});

test('create-pr-draft sends title and branch, returning prId and URL', async () => {
  const calls = [];
  const result = await createPrDraft({
    diff: { title: 'Landfall draft', branch: 'feature/landfall-land' },
    bridge: fakeBridge(calls),
  });
  assert.equal(calls[0].action, 'create-pr-draft');
  assert.deepEqual(calls[0].payload, {
    title: 'Landfall draft',
    branch: 'feature/landfall-land',
  });
  assert.equal(result.prId, 42);
  assert.equal(result.url, 'https://bitbucket.org/workspace/repo/pull-requests/42');
  assert.deepEqual(result.after, {
    branch: 'feature/landfall-land',
    prId: 42,
    url: 'https://bitbucket.org/workspace/repo/pull-requests/42',
  });
});

test('with bbConfigured true performWrite routes steps 5 and 6 to the bridge', async () => {
  const plan = buildExecutionPlan({
    bundle: { runId: 'run-1', issueKey: 'LFL-1' },
    verdict: { band: 'GO', score: 95 },
    issueKey: 'LFL-1',
    bbConfigured: true,
  });
  const bitbucketSteps = plan.writes.filter((step) => step.product === 'bitbucket');
  for (const step of bitbucketSteps) assert.equal(step.deferred, false);

  const calls = [];
  const context = { ...CONTEXT, bitbucketBridge: fakeBridge(calls) };
  const first = await performWrite(bitbucketSteps[0], context);
  const second = await performWrite(bitbucketSteps[1], context);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(calls.map((call) => call.action), ['create-branch', 'create-pr-draft']);
});

test('with bbConfigured false deferred steps have no site write primitive', async () => {
  const plan = buildExecutionPlan({
    bundle: { runId: 'run-1', issueKey: 'LFL-1' },
    verdict: { band: 'GO', score: 95 },
    issueKey: 'LFL-1',
  });
  const step = plan.writes.find((item) => item.type === 'create-branch');
  assert.equal(step.deferred, true);
  const calls = [];
  const result = await performWrite(step, { ...CONTEXT, bitbucketBridge: fakeBridge(calls) });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(calls.length, 0);
});

test('no bridge call is allowed outside the EXECUTING state', async () => {
  const calls = [];
  const step = { type: 'create-branch', diff: { branch: 'b' } };
  const result = await performWrite(step, {
    ...CONTEXT,
    runState: 'AWAITING_APPROVAL',
    bitbucketBridge: fakeBridge(calls),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(calls.length, 0);
});
