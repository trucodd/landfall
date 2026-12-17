// P9-1 acceptance: the 90-day freshness window and declared review dates.
// Engine band math stays untouched - these tests only cover the pure inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isStale, parseReviewedAt } from './freshness.js';
import { FRESHNESS_WINDOW_MS } from './engine.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-17T00:00:00.000Z');

test('the window is 90 days and comes from the engine', () => {
  assert.equal(FRESHNESS_WINDOW_MS, 90 * DAY);
});

test('exactly 90 days old is still fresh', () => {
  assert.equal(isStale(NOW - FRESHNESS_WINDOW_MS, NOW), false);
});

test('90 days minus one day is fresh', () => {
  assert.equal(isStale(NOW - FRESHNESS_WINDOW_MS + DAY, NOW), false);
});

test('90 days plus one day is stale', () => {
  assert.equal(isStale(NOW - FRESHNESS_WINDOW_MS - DAY, NOW), true);
});

test('a recent page is fresh and a future timestamp is not stale', () => {
  assert.equal(isStale(NOW - DAY, NOW), false);
  assert.equal(isStale(NOW + DAY, NOW), false);
});

test('missing or unparseable timestamps are unverified, not stale', () => {
  assert.equal(isStale(null, NOW), false);
  assert.equal(isStale('', NOW), false);
  assert.equal(isStale('not a date', NOW), false);
  assert.equal(isStale(undefined, undefined), false);
  assert.equal(isStale(NOW - DAY, NOW, Number.NaN), false);
});

test('an explicit window overrides the engine default', () => {
  const updatedAt = NOW - 10 * DAY;
  assert.equal(isStale(updatedAt, NOW, 5 * DAY), true);
  assert.equal(isStale(updatedAt, NOW, 20 * DAY), false);
});

test('parseReviewedAt reads a visible declaration and ignores other text', () => {
  assert.equal(
    parseReviewedAt('<p>Last reviewed: 2025-06-01</p>'),
    '2025-06-01T00:00:00.000Z'
  );
  assert.equal(parseReviewedAt('<h2>Retry semantics</h2>'), null);
  assert.equal(parseReviewedAt(null), null);
  assert.equal(parseReviewedAt('<p>Last reviewed: nope</p>'), null);
  // A declared date well outside the window is stale at the reference time.
  const reviewed = parseReviewedAt('<p>Last reviewed: 2025-06-01</p>');
  assert.equal(isStale(reviewed, NOW), true);
});
