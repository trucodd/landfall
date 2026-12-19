// Unit tests for the read-only side-by-side undo lineage pairing.
//
// pairUndoLineage is pure: it takes the original run's ledger rows and the
// rollback run's rows and pairs them by the original plan step number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pairUndoLineage } from './ledger.js';

function applied(seq, eventType, payload = {}, createdAt = null) {
  return {
    event_id: seq,
    run_id: 'run-1',
    seq,
    event_type: eventType,
    payload,
    created_at: createdAt,
  };
}

function undo(seq, outcome, step, createdAt = null) {
  return {
    event_id: 100 + seq,
    run_id: 'run-1-rb',
    seq,
    event_type: 'COMPENSATION',
    payload: { step },
    outcome,
    created_at: createdAt,
  };
}

const events = [
  applied(1, 'WRITE_OK', { type: 'update-issue-fields' }, '2026-01-01T00:00:01.000Z'),
  applied(2, 'WRITE_OK', { type: 'transition-issue' }, '2026-01-01T00:00:02.000Z'),
  applied(3, 'DEFERRED', { type: 'create-branch' }, '2026-01-01T00:00:03.000Z'),
  // Bookkeeping rows are not "executed steps" and must not appear.
  applied(4, 'STATE', { to: 'COMPLETED' }, '2026-01-01T00:00:04.000Z'),
];

test('full rollback pairs every applied step with its compensation', () => {
  const rollbackEvents = [
    // The rollback run executes LIFO, so its own seq order is 3, 2, 1.
    undo(0, 'APPLIED', 3, '2026-01-01T00:00:05.000Z'),
    undo(1, 'APPLIED', 2, '2026-01-01T00:00:06.000Z'),
    undo(2, 'APPLIED', 1, '2026-01-01T00:00:07.000Z'),
  ];
  const lineage = pairUndoLineage({ runId: 'run-1', events, rollbackEvents });

  assert.equal(lineage.runId, 'run-1');
  assert.equal(lineage.rollbackRunId, 'run-1-rb');
  assert.equal(lineage.hasRollback, true);
  assert.equal(lineage.totalApplied, 3);
  assert.equal(lineage.totalReversed, 3);
  // Pairs are returned in ascending step order, not LIFO execution order.
  assert.deepEqual(lineage.pairs.map((pair) => pair.seq), [1, 2, 3]);
  assert.equal(lineage.pairs[0].action, 'update-issue-fields');
  assert.equal(lineage.pairs[0].applyOutcome, 'WRITE_OK');
  assert.equal(lineage.pairs[0].applyTime, '2026-01-01T00:00:01.000Z');
  // APPLIED on a COMPENSATION row is normalised for the UI.
  assert.equal(lineage.pairs[0].undoOutcome, 'COMPENSATION_APPLIED');
  assert.equal(lineage.pairs[0].undoTime, '2026-01-01T00:00:07.000Z');
});

test('partial rollback with a failed compensation counts only real reversals', () => {
  const partialEvents = [
    applied(1, 'WRITE_OK', { type: 'post-comment' }, '2026-01-01T00:00:01.000Z'),
    applied(2, 'WRITE_FAILED', { type: 'transition-issue' }, '2026-01-01T00:00:02.000Z'),
  ];
  const rollbackEvents = [
    undo(0, 'FAILED', 2, '2026-01-01T00:00:03.000Z'),
    undo(1, 'APPLIED', 1, '2026-01-01T00:00:04.000Z'),
  ];
  const lineage = pairUndoLineage({ runId: 'run-1', events: partialEvents, rollbackEvents });

  assert.equal(lineage.hasRollback, true);
  assert.equal(lineage.totalApplied, 2);
  assert.equal(lineage.totalReversed, 1);
  assert.equal(lineage.pairs[0].undoOutcome, 'COMPENSATION_APPLIED');
  assert.equal(lineage.pairs[1].undoOutcome, 'FAILED');
  // A WRITE_FAILED step is still paired (it was attempted).
  assert.equal(lineage.pairs[1].applyOutcome, 'WRITE_FAILED');
});

test('skipped compensation is reported as SKIPPED, not reversed', () => {
  const rollbackEvents = [undo(0, 'SKIPPED', 1, '2026-01-01T00:00:05.000Z')];
  const lineage = pairUndoLineage({
    runId: 'run-1',
    events: [applied(1, 'REPLAY', { type: 'post-comment' })],
    rollbackEvents,
  });
  assert.equal(lineage.totalReversed, 0);
  assert.equal(lineage.pairs[0].undoOutcome, 'SKIPPED');
});

test('without a rollback run every applied step is PENDING (none)', () => {
  const lineage = pairUndoLineage({
    runId: 'run-1',
    events: [applied(1, 'WRITE_OK'), applied(2, 'DEFERRED')],
    rollbackEvents: [],
  });

  assert.equal(lineage.hasRollback, false);
  assert.equal(lineage.rollbackRunId, null);
  assert.equal(lineage.totalApplied, 2);
  assert.equal(lineage.totalReversed, 0);
  assert.deepEqual(lineage.pairs.map((pair) => pair.undoOutcome), ['none', 'none']);
  assert.deepEqual(lineage.pairs.map((pair) => pair.undoTime), [null, null]);
});

test('WRITE_DEFERRED pairs as DEFERRED and a failed undo carries its reason', () => {
  const failedUndo = {
    ...undo(0, 'FAILED', 4, '2026-01-01T00:00:06.000Z'),
    payload: { step: 4, reason: 'Restore version 3 rejected (400)' },
  };
  const lineage = pairUndoLineage({
    runId: 'run-1',
    events: [
      applied(4, 'WRITE_OK', { type: 'update-page-section' }, '2026-01-01T00:00:04.000Z'),
      // The saga writes WRITE_DEFERRED for a step it never executed.
      applied(5, 'WRITE_DEFERRED', { type: 'create-branch' }, '2026-01-01T00:00:05.000Z'),
    ],
    rollbackEvents: [failedUndo],
  });
  const bySeq = new Map(lineage.pairs.map((pair) => [pair.seq, pair]));

  // Deferred is normalized for the UI (DEFERRED, not WRITE_DEFERRED) and has
  // no undo event.
  assert.equal(bySeq.get(5).applyOutcome, 'DEFERRED');
  assert.equal(bySeq.get(5).undoOutcome, 'none');

  // A failed inverse exposes the short reason recorded by rollback.js.
  assert.equal(bySeq.get(4).undoOutcome, 'FAILED');
  assert.equal(bySeq.get(4).undoReason, 'Restore version 3 rejected (400)');
});

test('string payloads and missing sections are tolerated', () => {
  const lineage = pairUndoLineage({
    runId: 'run-1',
    events: [{ ...applied(1, 'WRITE_OK'), payload: JSON.stringify({ type: 'post-comment' }) }],
    rollbackEvents: [{ ...undo(0, 'APPLIED', 1), payload: JSON.stringify({ step: 1 }) }],
  });
  assert.equal(lineage.pairs[0].action, 'post-comment');
  assert.equal(lineage.pairs[0].undoOutcome, 'COMPENSATION_APPLIED');

  const empty = pairUndoLineage({});
  assert.equal(empty.totalApplied, 0);
  assert.deepEqual(empty.pairs, []);
});
