// Pure-config tests for the Bitbucket companion admin page. These deliberately
// avoid KVS and the product API: the security-critical behaviour (never
// returning a secret, never accepting a non-https URL) lives in pure helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BB_CONFIG_KEY,
  BB_SECRET_KEY,
  buildBackendBbConfig,
  sanitizeBbConfig,
  validateBbConfigInput,
} from './bb-config.js';

test('sanitised config never carries a secret and reports connected only when complete', () => {
  const stored = {
    webtriggerUrl: 'https://example.atlassian.net/gateway/api/webtrigger/abc',
    repo: 'workspace/repo',
    updatedAt: '2026-12-18T00:00:00.000Z',
    updatedBy: 'account-1',
    secret: 'must-never-escape',
  };
  const out = sanitizeBbConfig(stored, true);
  assert.equal(out.configured, true);
  assert.equal(Object.hasOwn(out, 'secret'), false);
  assert.equal(JSON.stringify(out).includes('must-never-escape'), false);
  assert.equal(out.webtriggerUrl, stored.webtriggerUrl);
  assert.equal(out.repo, stored.repo);
  assert.equal(out.hasSecret, true);
  assert.equal(out.updatedBy, 'account-1');

  // Missing any one of URL / repo / secret means "not configured".
  assert.equal(sanitizeBbConfig({ webtriggerUrl: stored.webtriggerUrl, repo: stored.repo }, false).configured, false);
  assert.equal(sanitizeBbConfig({ repo: stored.repo }, true).configured, false);
  assert.equal(sanitizeBbConfig(null, false).configured, false);
});

test('validation accepts a real https webtrigger, a workspace/repo slug and a new secret', () => {
  const input = {
    webtriggerUrl: 'https://example.atlassian.net/gateway/api/webtrigger/abc',
    repo: 'workspace/repo',
    secret: 'a-long-shared-secret',
  };
  assert.deepEqual(validateBbConfigInput(input), {
    webtriggerUrl: input.webtriggerUrl,
    repo: input.repo,
    secret: input.secret,
  });
});

test('validation rejects http URLs, malformed URLs and a repo without workspace/repo', () => {
  const base = {
    webtriggerUrl: 'https://example.atlassian.net/webtrigger',
    repo: 'workspace/repo',
    secret: 'secret',
  };
  assert.throws(() => validateBbConfigInput({ ...base, webtriggerUrl: 'http://example.com/hook' }), /https/);
  assert.throws(() => validateBbConfigInput({ ...base, webtriggerUrl: 'https:///nope' }), /valid https/);
  assert.throws(() => validateBbConfigInput({ ...base, repo: 'just-a-repo' }), /workspace\/repo/);
  assert.throws(() => validateBbConfigInput({ ...base, repo: 'workspace/repo/extra' }), /workspace\/repo/);
});

test('a blank secret keeps an existing secret but is required on first connect', () => {
  const existing = {
    webtriggerUrl: 'https://example.atlassian.net/webtrigger',
    repo: 'workspace/repo',
  };
  const kept = validateBbConfigInput({ secret: '   ' }, existing, true);
  assert.equal(kept.secret, null);
  assert.equal(kept.webtriggerUrl, existing.webtriggerUrl);
  assert.equal(kept.repo, existing.repo);
  assert.throws(
    () => validateBbConfigInput({ ...existing, secret: '' }, null, false),
    /required when connecting for the first time/
  );
});

test('backend config includes the secret for signing, sanitised config never does', () => {
  const stored = {
    webtriggerUrl: 'https://example.atlassian.net/webtrigger',
    repo: 'workspace/repo',
    updatedAt: '2026-12-18T00:00:00.000Z',
    updatedBy: 'account-1',
  };
  const internal = buildBackendBbConfig(stored, 'signing-secret');
  assert.equal(internal.configured, true);
  assert.equal(internal.url, stored.webtriggerUrl);
  assert.equal(internal.repo, stored.repo);
  assert.equal(internal.secret, 'signing-secret');

  const publicConfig = sanitizeBbConfig(stored, true);
  assert.equal(Object.hasOwn(publicConfig, 'secret'), false);
  assert.equal(Object.hasOwn(publicConfig, 'url'), false);
  assert.equal(JSON.stringify(publicConfig).includes('signing-secret'), false);
});

test('settings and secret use distinct, namespaced KVS keys', () => {
  assert.match(BB_CONFIG_KEY, /^lf:/);
  assert.match(BB_SECRET_KEY, /^lf:/);
  assert.notEqual(BB_CONFIG_KEY, BB_SECRET_KEY);
});
