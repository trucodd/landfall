// P9-2 acceptance: the demo dataset builders are pure and reproduce Beat 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEMO_LABEL,
  specTitle,
  adrTitle,
  SPEC_REVIEWED_AT,
  buildSpecBody,
  buildAdrBody,
  buildPurgeNoteBody,
  buildRemoteLinkBody,
  buildRemoteLinkUrl,
  confluencePageUrl,
} from './pages.js';
import { classifyAuthority } from '../context/conflict.js';
import { parseReviewedAt, isStale } from '../preflight/freshness.js';

test('titles are unique per run but keep their authority words', () => {
  const spec = specTitle('LF-5');
  const adr = adrTitle('LF-5');
  assert.equal(spec, '[Landfall Demo · LF-5] Payouts v2 Integration Spec');
  assert.match(adr, /ADR-014/);
  assert.notEqual(spec, specTitle('LF-6'));
  assert.notEqual(adr, adrTitle('LF-6'));
  // P9-1 must still classify them after the issue key is injected.
  assert.equal(classifyAuthority(spec, [DEMO_LABEL]), 'spec');
  assert.equal(classifyAuthority(adr, [DEMO_LABEL]), 'decision');
  assert.equal(classifyAuthority(adr), 'decision', 'ADR-\\d+ regex still matches');
  assert.equal(classifyAuthority(spec), 'spec', 'spec regex still matches');
});

test('spec body is stale, has retry semantics and no acceptance criteria', () => {
  const body = buildSpecBody();
  assert.match(body, /Retry semantics/);
  assert.match(body, /Last reviewed: 2025-06-01/);
  assert.doesNotMatch(body, /acceptance criteria/i);
  assert.equal(parseReviewedAt(body), '2025-06-01T00:00:00.000Z');
  assert.equal(isStale(parseReviewedAt(body), Date.parse('2026-12-17T00:00:00.000Z')), true);
  assert.equal(SPEC_REVIEWED_AT, '2025-06-01');
});

test('ADR body mandates exactly-once and carries the ADR number', () => {
  const body = buildAdrBody();
  assert.match(body, /ADR-014/);
  assert.match(body, /exactly-once/i);
});

test('purge note is honest about the missing delete scope', () => {
  const note = buildPurgeNoteBody(specTitle('LF-5'), Date.parse('2026-12-17T00:00:00.000Z'));
  assert.match(note, /Purged by Landfall demo/);
  assert.match(note, /2026-12-17T00:00:00\.000Z/);
  assert.match(note, /no delete:page:confluence scope/);
});

test('confluencePageUrl combines the v2 _links base and webui', () => {
  const created = {
    _links: {
      base: 'https://example.atlassian.net/wiki',
      webui: '/spaces/PAY/pages/123',
    },
  };
  assert.equal(
    confluencePageUrl(created),
    'https://example.atlassian.net/wiki/spaces/PAY/pages/123'
  );
  assert.equal(confluencePageUrl({ _links: { base: 'x' } }), null);
});

test('remote links always carry an absolute https url and a non-empty title', () => {
  const url = 'https://example.atlassian.net/wiki/spaces/PAY/pages/123';
  const link = buildRemoteLinkBody({
    url,
    spaceKey: 'PAY',
    pageId: '123',
    title: specTitle('LF-5'),
  });
  assert.deepEqual(Object.keys(link).sort(), ['globalId', 'object']);
  assert.deepEqual(Object.keys(link.object).sort(), ['title', 'url']);
  assert.equal(link.object.url, url);
  assert.match(link.object.url, /^https:\/\//);
  assert.ok(link.object.title.length > 0);
  assert.equal(link.globalId, 'landfall-demo-page-123');
  const match = link.object.url.match(/\/pages\/(\d+)/);
  assert.equal(match[1], '123');
});

test('buildRemoteLinkUrl falls back to an https base but never emits a relative url', () => {
  assert.equal(
    buildRemoteLinkUrl({ baseUrl: 'https://example.atlassian.net/wiki/', spaceKey: 'PAY', pageId: '123' }),
    'https://example.atlassian.net/wiki/spaces/PAY/pages/123'
  );
  assert.equal(
    buildRemoteLinkUrl({ spaceKey: 'PAY', pageId: '123' }),
    null
  );
  // The payload builder refuses to emit an object without a valid absolute
  // url: the Jira RemoteObject schema requires url and title.
  assert.throws(
    () => buildRemoteLinkBody({ spaceKey: 'PAY', pageId: '123', title: 'x' }),
    /absolute Confluence URL/
  );
});
