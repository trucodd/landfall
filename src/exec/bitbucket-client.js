// Backend client for the Bitbucket companion webtrigger.
//
// The main Landfall app cannot use Bitbucket workspace scopes (they cannot be
// mixed with Jira/Confluence site scopes), so Bitbucket writes are sent to the
// separate landfall-bitbucket app over its signed webtrigger. This module is
// the ONLY caller of that webtrigger:
//
//   1. read the site's saved settings with loadBackendBbConfig()
//   2. serialise one JSON body
//   3. sign the exact body bytes with HMAC-SHA256 using the saved secret
//   4. POST to the saved webtrigger URL with a short timeout
//
// Signature contract (landfall-bitbucket/src/bridge.js):
//   - header name: x-landfall-signature
//   - value: the raw hex digest, e.g. "9f2c...". The companion's
//     verifySignature() timingSafeEqual-compares the header directly with its
//     own digest, so a "sha256=" prefix would be rejected. We therefore send
//     the bare hex digest, which is the format the deployed bridge accepts.
//
// Error messages are deliberately generic: never include the webtrigger URL,
// the shared secret, or an upstream response body in a result or a log line.

import crypto from 'node:crypto';
import { fetch as forgeFetch } from '@forge/api';
import { loadBackendBbConfig } from '../resolvers/bb-config.js';

export const SIGNATURE_HEADER = 'x-landfall-signature';
export const BRIDGE_TIMEOUT_MS = 8000;

const SUPPORTED_ACTIONS = new Set([
  // Read: a small repository summary (default branch, branch names, open
  // pull requests) used by the context bundle. Reads go through the same
  // signed bridge because the scope boundary is about Bitbucket itself, not
  // about the HTTP verb.
  'get-context',
  // Writes: the two forward plan steps and their rollback inverses.
  'create-branch',
  'delete-branch',
  'create-pr-draft',
  'decline-pr',
]);

/**
 * Every bridge error is logged once here, with a short reason only.
 *
 * Never log the saved secret, the full webtrigger URL, a raw exception message
 * or an upstream response body: any of those could carry the secret or a
 * customer URL into Forge logs. The generic message is safe to return to the
 * UI and to copy into the ledger's WRITE_FAILED row.
 */
function bridgeFailure(action, status, code, message) {
  console.error('[bb-bridge]', action, code, message);
  return { ok: false, status, reason: message, body: { errorMessages: [message] } };
}

/** Compute the exact header value the companion verifies. Pure and testable. */
export function bridgeSignature(secret, body) {
  return crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

/**
 * Build the JSON body. The companion requires `workspace` and `repo` (the
 * saved config stores "workspace/repo"), and caller-supplied fields must never
 * be able to override the trusted action or repository.
 */
export function buildBridgeBody(action, config, payload = {}) {
  const [workspace, repo] = String(config?.repo || '').split('/');
  return JSON.stringify({ ...payload, action, workspace, repo });
}

/**
 * POST one action to the companion bridge.
 *
 * `options` exists only so unit tests can inject a fake config reader and
 * fetch implementation; production callers pass just (action, payload).
 */
export async function callBitbucketBridge(action, payload = {}, options = {}) {
  const {
    loadConfig = loadBackendBbConfig,
    fetchImpl = forgeFetch,
    timeoutMs = BRIDGE_TIMEOUT_MS,
  } = options;

  if (!SUPPORTED_ACTIONS.has(action)) {
    return bridgeFailure(action, 400, 'UNSUPPORTED_ACTION', 'Unsupported Bitbucket action');
  }

  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    // `error.message` may name the KVS key or host, so log only our code.
    return bridgeFailure(action, 500, 'SETTINGS_READ_FAILED', 'Bitbucket settings could not be read');
  }
  if (!config?.configured || !config.url || !config.repo || !config.secret) {
    // Jira-only install: no webtrigger call is attempted.
    return bridgeFailure(action, 503, 'NOT_CONFIGURED', 'Bitbucket companion is not configured');
  }

  const body = buildBridgeBody(action, config, payload);
  const signature = bridgeSignature(config.secret, body);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SIGNATURE_HEADER]: signature,
      },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = controller.signal.aborted;
    return bridgeFailure(
      action,
      timedOut ? 504 : 502,
      timedOut ? 'TIMEOUT' : 'FETCH_FAILED',
      timedOut ? 'Bitbucket companion request timed out' : 'Bitbucket companion request failed'
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response?.ok) {
    // Deliberately do not echo an upstream body: it may contain URLs or
    // detailed product errors we do not want in the ledger or UI.
    const status = response?.status || 502;
    const hint = status === 401
      ? ' (signature rejected: check shared secret)'
      : status === 403
        ? ' (forbidden: check the webtrigger invoke URL and companion app install)'
        : status === 404
          ? ' (not found: check the webtrigger invoke URL)'
          : '';
    return bridgeFailure(action, status, 'NON_2XX', `Bitbucket companion returned status ${status}${hint}`);
  }

  let data = null;
  try {
    const raw = await response.text();
    if (raw) data = JSON.parse(raw);
  } catch (error) {
    return bridgeFailure(action, 502, 'INVALID_RESPONSE', 'Bitbucket companion returned an invalid response');
  }
  if (!data || typeof data !== 'object' || data.ok === false) {
    return bridgeFailure(action, 502, 'REJECTED', 'Bitbucket companion rejected the request');
  }

  // Normalise to the outcome shape the saga/caches already understand. Only
  // the small, non-sensitive identifiers needed by rollback are copied up.
  return {
    ok: true,
    status: response.status,
    body: data,
    ...(data.branch ? { branch: data.branch } : {}),
    ...(data.prId !== undefined && data.prId !== null ? { prId: data.prId } : {}),
    ...(data.url ? { url: data.url } : {}),
  };
}
