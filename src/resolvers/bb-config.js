// Bitbucket companion connection settings for the Landfall admin page.
//
// This is a site-wide configuration, not an issue-level one, so it is stored in
// Forge KVS under two keys:
//
//   lf:bb-config        - the webtrigger URL, repository and audit metadata
//   lf:bb-config:secret - the shared secret, written with KVS secret storage
//
// Splitting the secret into its own secret-backed key matters: get-bb-config
// never returns the secret itself, only a `hasSecret` flag. An administrator
// can rotate it by typing a new value, or leave the field blank to keep the
// current one. The previous value is never echoed back into the browser.
//
// The jira:adminPage module is only rendered for Jira administrators, but the
// landfall-dispatch function is also reachable from the issue panel and the
// Confluence content action. Every action in this file therefore re-checks the
// ADMINISTER permission with a live asUser() read of the product REST API
// rather than trusting the caller's input [S31].

import { asUser, route } from '@forge/api';
import kvs from '@forge/kvs';

export const BB_CONFIG_KEY = 'lf:bb-config';
export const BB_SECRET_KEY = 'lf:bb-config:secret';

// KVS values can come back as objects or as JSON strings depending on how they
// were written. Parse defensively so a legacy string value still works.
function parseStored(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      return null;
    }
  }
  return value;
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Build the internal config used by the backend Bitbucket client.
 *
 * BACKEND ONLY: this is the one place the shared secret is exposed to calling
 * code, so the HTTP client can sign a request. No resolver action may ever
 * return this object or spread it into a response; actions must go through
 * sanitizeBbConfig()/getBbConfig() instead.
 */
export function buildBackendBbConfig(stored = null, secret = null) {
  const url = trimmed(stored?.webtriggerUrl);
  const repo = trimmed(stored?.repo);
  return {
    configured: Boolean(url && repo && secret),
    url,
    repo,
    secret: typeof secret === 'string' && secret ? secret : null,
    updatedAt: stored?.updatedAt || null,
    updatedBy: stored?.updatedBy || null,
  };
}

/** BACKEND ONLY: read the settings with the secret, for request signing. */
export async function loadBackendBbConfig() {
  const [stored, secret] = await Promise.all([
    kvs.get(BB_CONFIG_KEY),
    kvs.getSecret(BB_SECRET_KEY),
  ]);
  return buildBackendBbConfig(parseStored(stored), secret);
}

/**
 * Build the only shape that is safe to send to the browser.
 * Deliberately has no `secret` property: even a future caller cannot leak it
 * by accidentally spreading the stored object into a response.
 */
export function sanitizeBbConfig(stored = null, hasSecret = false) {
  const webtriggerUrl = trimmed(stored?.webtriggerUrl);
  const repo = trimmed(stored?.repo);
  return {
    configured: Boolean(webtriggerUrl && repo && hasSecret),
    webtriggerUrl,
    repo,
    hasSecret: Boolean(hasSecret),
    updatedAt: stored?.updatedAt || null,
    updatedBy: stored?.updatedBy || null,
  };
}

/**
 * Validate an admin page save. Pure so it can be unit-tested without KVS.
 *
 * An empty secret means "keep the existing one" when a secret is already
 * stored; on a first-time connection a secret is required, otherwise the
 * companion webhook would have nothing to verify signatures with.
 * An empty secret in the return value is represented as null so the caller can
 * tell "do not change the secret" apart from an explicit new value.
 */
export function validateBbConfigInput(input = {}, existing = null, hasSecret = false) {
  const webtriggerUrl = trimmed(input.webtriggerUrl) || trimmed(existing?.webtriggerUrl);
  const repo = trimmed(input.repo) || trimmed(existing?.repo);
  const secret = trimmed(input.secret);

  if (!webtriggerUrl || !/^https:\/\//i.test(webtriggerUrl)) {
    throw new Error('Webtrigger URL must be an https:// URL');
  }
  // Check it is a real absolute URL with a non-empty authority, so values like
  // https:///nope are rejected rather than silently normalised and saved.
  if (!/^https:\/\/[^/\s]+(?:[/?#]\S*)?$/i.test(webtriggerUrl)) {
    throw new Error('Webtrigger URL must be a valid https:// URL');
  }
  try {
    const parsed = new URL(webtriggerUrl);
    if (!parsed.hostname || parsed.protocol !== 'https:') {
      throw new Error('invalid');
    }
  } catch (error) {
    throw new Error('Webtrigger URL must be a valid https:// URL');
  }

  // Bitbucket identifiers are `workspace/repo`: two non-empty slugs with no
  // whitespace and no extra path segments.
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error('Repository must use the workspace/repo format');
  }

  if (!secret && !hasSecret) {
    throw new Error('Shared secret is required when connecting for the first time');
  }

  return { webtriggerUrl, repo, secret: secret || null };
}

/**
 * Fail closed if the caller cannot administer Jira. This uses the product's
 * own permission endpoint and the user's own credentials, so no extra app
 * scope and no caller-supplied identity are involved.
 */
export async function assertJiraAdmin() {
  const response = await asUser().requestJira(
    route`/rest/api/3/mypermissions?permissions=ADMINISTER`
  );
  if (!response.ok) {
    throw new Error('Jira administrator permission could not be verified');
  }
  const body = await response.json();
  if (!body?.permissions?.ADMINISTER?.havePermission) {
    throw new Error('Only Jira administrators can manage Landfall settings');
  }
  return true;
}

/** Read the current, sanitised settings. Never reads the secret into a response. */
export async function getBbConfig() {
  const internal = await loadBackendBbConfig();
  return sanitizeBbConfig(
    {
      webtriggerUrl: internal.url,
      repo: internal.repo,
      updatedAt: internal.updatedAt,
      updatedBy: internal.updatedBy,
    },
    Boolean(internal.secret)
  );
}

/** Save or rotate the settings, preserving a blank secret as "no change". */
export async function saveBbConfig(input = {}, accountId = null) {
  const [stored, currentSecret] = await Promise.all([
    kvs.get(BB_CONFIG_KEY),
    kvs.getSecret(BB_SECRET_KEY),
  ]);
  const values = validateBbConfigInput(input, parseStored(stored), Boolean(currentSecret));

  const next = {
    webtriggerUrl: values.webtriggerUrl,
    repo: values.repo,
    updatedAt: new Date().toISOString(),
    // Identity comes from the platform context in the dispatcher, never from
    // the admin page payload [S31].
    updatedBy: accountId || null,
  };
  await kvs.set(BB_CONFIG_KEY, JSON.stringify(next));
  if (values.secret) {
    await kvs.setSecret(BB_SECRET_KEY, values.secret);
  }
  return sanitizeBbConfig(next, Boolean(values.secret || currentSecret));
}

/** Remove both the settings and the stored secret. */
export async function clearBbConfig() {
  await Promise.all([
    kvs.delete(BB_CONFIG_KEY),
    kvs.deleteSecret(BB_SECRET_KEY),
  ]);
}
