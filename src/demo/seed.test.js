// P9-2 / 410 fix: the spaceId resolver is pure and must never guess a space.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectSpaceIds,
  spaceIdFromPageList,
  selectSpacePage,
  isRetryableSpaceFailure,
  responseDetail,
} from './seed.js';

test('spaceIdFromPageList reads spaceId from the first v2 page result', () => {
  assert.equal(
    spaceIdFromPageList({ results: [{ id: '1', spaceId: '42' }] }),
    '42'
  );
  assert.equal(
    spaceIdFromPageList({ results: [{ id: '1' }, { id: '2', spaceId: 99 }] }),
    '99'
  );
});

test('a current page is preferred over archived/draft pages', () => {
  const body = {
    results: [
      { id: '100', spaceId: '1', status: 'archived' },
      { id: '3801099', spaceId: '2', status: 'current' },
    ],
  };
  assert.equal(spaceIdFromPageList(body), '2');
  assert.deepEqual(selectSpacePage(body), {
    spaceId: '2', pageId: '3801099', status: 'current',
  });
});

test('pages without a spaceId are skipped, even when current', () => {
  const body = {
    results: [
      { id: '100', status: 'current' },
      { id: '101', spaceId: null, status: 'current' },
      { id: '102', spaceId: 42, status: 'draft' },
    ],
  };
  assert.equal(spaceIdFromPageList(body), '42');
  assert.equal(selectSpacePage(body).pageId, '102');
});

test('collectSpaceIds returns every distinct candidate, current pages first', () => {
  const body = {
    results: [
      { id: '1', spaceId: '10', status: 'archived' },
      { id: '2', spaceId: '20', status: 'current' },
      { id: '3', spaceId: '20', status: 'current' }, // duplicate
      { id: '4', status: 'current' }, // no spaceId
      { id: '5', spaceId: 30, status: 'draft' },
      { id: '6', spaceId: '10', status: 'current' }, // same space, now current
    ],
  };
  assert.deepEqual(collectSpaceIds(body).map((item) => item.spaceId), ['20', '10', '30']);
  assert.equal(collectSpaceIds(body)[0].pageId, '2');
  assert.deepEqual(collectSpaceIds({ results: [] }), []);
  assert.deepEqual(collectSpaceIds(null), []);
});

test('only a page-creation 404 is retryable against the next spaceId', () => {
  assert.equal(
    isRetryableSpaceFailure(404, '{"errors":[{"message":"Could not create content with type page"}]}'),
    true
  );
  assert.equal(isRetryableSpaceFailure(404, 'Some other not found'), false);
  assert.equal(isRetryableSpaceFailure(400, 'Could not create content with type page'), false);
  assert.equal(isRetryableSpaceFailure(500, 'Could not create content with type page'), false);
  assert.equal(isRetryableSpaceFailure(undefined, undefined), false);
});

test('spaceIdFromPageList fails closed on empty or malformed responses', () => {
  assert.equal(spaceIdFromPageList(null), null);
  assert.equal(spaceIdFromPageList({}), null);
  assert.equal(spaceIdFromPageList({ results: [] }), null);
  assert.equal(spaceIdFromPageList({ results: [{ id: '1' }] }), null);
  assert.equal(spaceIdFromPageList({ results: [{ spaceId: '' }] }), null);
  assert.equal(selectSpacePage({ results: [] }), null);
});

test('responseDetail surfaces the first 200 chars of a body or status', () => {
  const body = { errors: [{ message: 'A page already exists with the same TITLE in this space' }] };
  const detail = responseDetail(body, 400);
  assert.ok(detail.startsWith('{"errors"'), 'detail is the JSON body string');
  assert.ok(detail.length <= 200);
  assert.ok(responseDetail(null, 500).startsWith('500'));
  assert.equal(responseDetail(null, null), 'no response body');
});
