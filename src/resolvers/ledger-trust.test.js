// Unit tests for the read-only blast-radius trust summary
// (getTrustSummary with the rows injection seam).
import test from 'node:test';
import assert from 'node:assert/strict';
import { getTrustSummary } from './ledger.js';

test('getTrustSummary reports SHADOW when no main run completed', async () => {
  const trust = await getTrustSummary([{ run_id: 'lfl-a', state: 'ASSIGNED' }]);
  assert.equal(trust.level, 'SHADOW');
  assert.equal(trust.completed, 0);
  assert.equal(trust.rollbacks, 0);
  assert.equal(trust.totalRuns, 1);
});

test('getTrustSummary reports SUPERVISED with one completed run', async () => {
  const trust = await getTrustSummary([{ run_id: 'lfl-a', state: 'COMPLETED' }]);
  assert.equal(trust.level, 'SUPERVISED');
  assert.equal(trust.completed, 1);
  assert.equal(trust.rollbacks, 0);
  assert.equal(trust.totalRuns, 1);
});

test('getTrustSummary reports GUIDED_AUTONOMY_ELIGIBLE with five clean completed runs', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    run_id: `lfl-main-${i}`,
    state: 'COMPLETED',
  }));
  const trust = await getTrustSummary(rows);
  assert.equal(trust.level, 'GUIDED_AUTONOMY_ELIGIBLE');
  assert.equal(trust.completed, 5);
  assert.equal(trust.rollbacks, 0);
  assert.equal(trust.totalRuns, 5);
});

test('rollback runs are counted separately and never inflate guided autonomy', async () => {
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => ({
      run_id: `lfl-main-${i}`,
      state: 'COMPLETED',
    })),
    { run_id: 'lfl-main-0-rb', state: 'COMPLETED' },
  ];
  // The last row is a rollback (run_id ends with -rb); it is excluded from
  // totalRuns and rollbacks, so the summary stays SUPERVISED, not eligible.
  const trust = await getTrustSummary(rows);
  assert.equal(trust.level, 'SUPERVISED');
  assert.equal(trust.completed, 5);
  assert.equal(trust.rollbacks, 1);
  assert.equal(trust.totalRuns, 5);
});
