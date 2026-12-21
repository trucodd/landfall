// P9-3 acceptance: pure recovery helpers plus the response-shape contract
// that makes a 4xx from linkSpec an explicit failure, never a silent success.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalKey,
  criteriaIdemKey,
  linkIdemKey,
  recoveryRunId,
  parseCriteria,
  appendCriteriaSection,
  buildSpecRemoteLink,
  interpretWriteResponse,
  applyCriteria,
} from './recovery.js';

test('recovery keys are namespaced and deterministic', () => {
  assert.equal(canonicalKey('PAY-247'), 'lf:canonical:PAY-247');
  assert.equal(criteriaIdemKey('PAY-247'), 'lf:idem:criteria:PAY-247');
  assert.equal(linkIdemKey('PAY-247', '123'), 'lf:idem:linkspec:PAY-247:123');
  assert.equal(recoveryRunId('PAY-247'), 'lfl-recovery:PAY-247');
});

test('parseCriteria accepts arrays, newline strings and bullet markers', () => {
  assert.deepEqual(parseCriteria([' one ', '', 'two']), ['one', 'two']);
  assert.deepEqual(parseCriteria('- first\n* second\n\n  third  '), ['first', 'second', 'third']);
  assert.deepEqual(parseCriteria(null), []);
});

test('appendCriteriaSection adds the heading facts.js looks for', () => {
  const doc = appendCriteriaSection(null, ['Given X, when Y, then Z']);
  assert.equal(doc.type, 'doc');
  const heading = doc.content.find((node) => node.type === 'heading');
  assert.equal(heading.content[0].text, 'Acceptance criteria');
  const list = doc.content.find((node) => node.type === 'bulletList');
  assert.equal(list.content[0].content[0].content[0].text, 'Given X, when Y, then Z');
});

test('appendCriteriaSection preserves an existing ADF description', () => {
  const original = {
    version: 1,
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing body' }] }],
  };
  const updated = appendCriteriaSection(original, ['A', 'B']);
  assert.equal(updated.content[0].content[0].text, 'Existing body');
  assert.equal(updated.content.length, original.content.length + 2);
  assert.equal(original.content.length, 1, 'the input document is not mutated');
});

test('an empty criteria list leaves the document unchanged', () => {
  const original = { version: 1, type: 'doc', content: [] };
  assert.deepEqual(appendCriteriaSection(original, ['', '  ']), original);
});

test('buildSpecRemoteLink uses the shared absolute-URL payload builder', () => {
  const url = 'https://example.atlassian.net/wiki/spaces/PAY/pages/321';
  const link = buildSpecRemoteLink({ pageId: '321', title: 'Spec', url });
  assert.deepEqual(Object.keys(link).sort(), ['globalId', 'object']);
  assert.equal(link.globalId, 'landfall-demo-page-321');
  assert.equal(link.object.url, url);
  assert.match(link.object.url, /^https:\/\//);
  assert.equal(link.object.title, 'Spec');
  // Without an absolute url the shared builder refuses to emit an invalid
  // object, so link-spec fails closed instead of hitting a Jira 400.
  assert.throws(
    () => buildSpecRemoteLink({ pageId: '321', title: 'Spec' }),
    /absolute Confluence URL/
  );
});

test('applyCriteria still rejects a call without platform identity', async () => {
  // The dispatcher resolves identity for Rovo and returns a typed failure
  // before this point; UI Kit keeps this original throw contract.
  await assert.rejects(
    () => applyCriteria({ issueKey: 'PAY-247', criteria: ['Given X'] }),
    /issueKey and context accountId are required/
  );
  await assert.rejects(
    () => applyCriteria({ accountId: 'acct-1', criteria: ['Given X'] }),
    /issueKey and context accountId are required/
  );
});

test('interpretWriteResponse handles the link 4xx path explicitly', () => {
  assert.deepEqual(interpretWriteResponse({ ok: true, status: 200 }, { id: '99' }), {
    ok: true, status: 200, resourceId: '99',
  });
  for (const status of [400, 403, 404, 409, 500]) {
    const result = interpretWriteResponse({ ok: false, status }, null);
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.resourceId, null);
  }
});
