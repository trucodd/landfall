// Rollback inverse tests: Bitbucket deletes/declines must use the signed
// bridge with the identifiers captured at forward-write time only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteBranch, declinePr } from './inverses.js';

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
