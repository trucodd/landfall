// Invocation-shape coverage for the Rovo crash at
// `applyCriteria` ("issueKey and context accountId are required").
//
// The important contract: a Rovo-shaped apply-criteria call resolves identity
// from payload.context, and when identity is genuinely absent it returns a
// typed failure instead of throwing (which made Rovo retry in a loop).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accountIdFrom,
  issueKeyFrom,
  isRovoActionCall,
  missingIdentityResult,
  PreconditionError,
  preconditionResult,
} from './invocation.js';

test('Rovo-shaped apply-criteria call resolves accountId from payload.context', () => {
  const payload = {
    context: {
      moduleKey: 'apply-criteria',
      accountId: '557058:rovo-user',
      jira: { issueKey: 'PAY-247' },
    },
  };
  const context = {};

  assert.equal(isRovoActionCall(payload, context), true);
  assert.equal(accountIdFrom(payload, context), '557058:rovo-user');
  assert.equal(issueKeyFrom({ criteria: ['Given X'] }, payload, context), 'PAY-247');
  assert.equal(
    missingIdentityResult({
      action: 'apply-criteria',
      issueKey: issueKeyFrom({}, payload, context),
      accountId: accountIdFrom(payload, context),
      payload,
      context,
      logger: { warn() {} },
    }),
    null
  );
});

test('Rovo issueKey falls back to payload.issueKey, then the Jira extension', () => {
  assert.equal(issueKeyFrom({}, { issueKey: 'PAY-1' }, {}), 'PAY-1');
  assert.equal(
    issueKeyFrom({}, { context: { jira: { issueKey: 'PAY-2' } } }, {}),
    'PAY-2'
  );
  assert.equal(
    issueKeyFrom({}, {}, { extension: { issue: { key: 'PAY-3' } } }),
    'PAY-3'
  );
  // An explicit input still wins, matching the UI's open-issue behaviour.
  assert.equal(issueKeyFrom({ issueKey: 'PAY-9' }, { issueKey: 'PAY-1' }, {}), 'PAY-9');
});

test('accountId still resolves from context.accountId and context.principal', () => {
  assert.equal(accountIdFrom({}, { accountId: 'acct-direct' }), 'acct-direct');
  assert.equal(accountIdFrom({}, { principal: { accountId: 'acct-principal' } }), 'acct-principal');
  assert.equal(
    accountIdFrom({ context: { accountId: 'acct-rovo' } }, {}),
    'acct-rovo'
  );
});

test('UI Kit invoke() calls are not treated as Rovo calls', () => {
  const payload = {
    call: {
      payload: { actionKey: 'apply-criteria', input: { issueKey: 'PAY-247' } },
      context: { principal: { accountId: 'acct-ui' } },
    },
  };
  assert.equal(isRovoActionCall(payload, {}), false);
  assert.equal(accountIdFrom(payload, {}), 'acct-ui');
});

test('a Rovo apply-criteria call without identity fails gracefully and logs keys only', () => {
  const payload = {
    context: {
      moduleKey: 'apply-criteria',
      // Values must never appear in the diagnostic log.
      cloudId: 'secret-cloud-value',
    },
  };
  const context = { moduleKey: 'apply-criteria', locale: 'en-US' };
  const logged = [];
  const result = missingIdentityResult({
    action: 'apply-criteria',
    issueKey: issueKeyFrom({}, payload, context),
    accountId: accountIdFrom(payload, context),
    payload,
    context,
    logger: { warn(message, detail) { logged.push([message, detail]); } },
  });

  assert.deepEqual(result, {
    ok: false,
    action: 'apply-criteria',
    error: 'apply-criteria requires issueKey and accountId from platform context',
    missing: ['issueKey', 'accountId'],
  });
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0][1].contextKeys, ['locale', 'moduleKey']);
  assert.deepEqual(logged[0][1].payloadContextKeys, ['cloudId', 'moduleKey']);
  // Only key names are logged; no context values leak.
  assert.doesNotMatch(JSON.stringify(logged[0][1]), /secret-cloud-value|en-US|557058/);
});

test('a missing-plan precondition becomes a structured Rovo result', () => {
  // Both confirmation actions require get-plan to have stored a plan first.
  for (const action of ['approve-plan', 'execute-plan']) {
    const error = new PreconditionError('No plan for this runId; call get-plan first.', {
      nextAction: 'get-plan',
    });
    assert.deepEqual(
      preconditionResult(error, {
        action,
        payload: { context: { moduleKey: action } },
        context: {},
      }),
      {
        ok: false,
        action,
        status: 'PRECONDITION_FAILED',
        error: 'No plan for this runId; call get-plan first.',
        nextAction: 'get-plan',
      }
    );
  }
});

test('preconditionResult leaves UI Kit and unexpected errors as throws', () => {
  const error = new PreconditionError('No plan for this runId; call get-plan first.', {
    nextAction: 'get-plan',
  });
  // UI Kit keeps the original throw contract.
  assert.equal(
    preconditionResult(error, {
      action: 'approve-plan',
      payload: { call: { payload: { actionKey: 'approve-plan' } } },
      context: {},
    }),
    null
  );
  // Only PreconditionError is shaped; real bugs still surface loudly.
  assert.equal(
    preconditionResult(new Error('boom'), {
      action: 'approve-plan',
      payload: { context: { moduleKey: 'approve-plan' } },
      context: {},
    }),
    null
  );
});
