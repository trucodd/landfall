import test from 'node:test';
import assert from 'node:assert/strict';
import { draftCriteria } from './draft.js';

test('draftCriteria produces bundle-aware deterministic criteria', () => {
  const bundle = {
    issueKey: 'LF-19',
    sections: {
      blockers: [{ id: 'LF-1', key: 'LF-1' }],
      specs: [
        { id: 'ari:cloud:confluence::page/1', title: 'Spec', type: 'page' },
        { id: 'ari:cloud:confluence::page/2', title: 'ADR-014 Exactly-once retry semantics', type: 'page' },
      ],
      goals: [{ id: 'g1', title: 'Improve delivery reliability' }],
    },
  };
  const verdict = { findings: [{ check: 'ACCEPTANCE_CRITERIA', severity: 'HARD_GATE' }] };
  const a = draftCriteria({ bundle, verdict });
  const b = draftCriteria({ bundle, verdict });
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  assert.equal(a.source, 'deterministic-bundle-draft');
  assert.ok(a.criteria.length >= 3);
  assert.ok(a.criteria.some((c) => c.includes('LF-1')));
  assert.ok(a.criteria.some((c) => c.includes('ADR-014')));
  assert.ok(a.criteria.some((c) => c.includes('Improve delivery reliability')));
  assert.ok(a.criteria.some((c) => /reviewed and confirmed by a human/i.test(c)));
});

test('draftCriteria handles empty bundle safely', () => {
  const out = draftCriteria({ bundle: { sections: {} }, verdict: { findings: [] } });
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.criteria));
  assert.ok(out.criteria.length > 0);
});
