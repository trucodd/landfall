// Bitbucket context for the delivery bundle.
//
// The main Landfall app can never call Bitbucket directly: Forge forbids
// mixing Bitbucket workspace scopes with the Jira/Confluence site scopes this
// app already uses. Reads therefore travel over the same signed companion
// bridge as the writes (src/exec/bitbucket-client.js), and the companion
// returns a deliberately small summary:
//
//   - the repository's default branch
//   - branch names (capped)
//   - open pull requests (capped, mapped to a few safe fields)
//
// Everything in this module degrades instead of throwing. A Jira-only install
// (no companion configured) simply has no Bitbucket context, and a failed
// bridge read marks the context unverified rather than failing the whole
// bundle - the same policy bundle.js applies to a blocked Confluence page.

import { callBitbucketBridge } from '../exec/bitbucket-client.js';
import { loadBackendBbConfig } from '../resolvers/bb-config.js';

// Hard client-side caps. The companion also caps its payload, but the main app
// must not trust an upstream app to bound what enters the bundle (and KVS).
export const BB_CONTEXT_MAX_BRANCHES = 100;
export const BB_CONTEXT_MAX_PRS = 25;

/**
 * The shape every Bitbucket context consumer can rely on.
 *
 * `configured` says whether a companion connection exists at all;
 * `unverified` says whether we expected data and could not fully read it.
 * They are separate so a Jira-only install is not reported as "unverified".
 */
export function emptyBitbucketContext({
  configured = false,
  repo = null,
  unverified = false,
  reason = null,
} = {}) {
  return {
    configured,
    unverified,
    repo,
    defaultBranch: null,
    branches: [],
    pullRequests: [],
    reason,
  };
}

// Normalise one upstream value to a trimmed string, or null. Anything that is
// not a non-empty string is dropped rather than coerced.
function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Map the companion's response onto the bundle shape. Pure and defensive:
 * only known fields are copied, so a future upstream field (or a secret
 * accidentally added there) can never leak into the bundle by spread.
 */
export function normalizeBitbucketContext(data = {}, repo = null) {
  const branches = [];
  for (const value of Array.isArray(data?.branches) ? data.branches : []) {
    const name = cleanString(value);
    if (!name || branches.includes(name)) continue;
    branches.push(name);
    if (branches.length >= BB_CONTEXT_MAX_BRANCHES) break;
  }

  const pullRequests = [];
  for (const pr of Array.isArray(data?.pullRequests) ? data.pullRequests : []) {
    // A pull request without an id cannot be linked to a plan step or a UI
    // row, so it is not context - it is noise.
    if (!pr || pr.id === undefined || pr.id === null) continue;
    pullRequests.push({
      id: pr.id,
      title: cleanString(pr.title) || '',
      state: cleanString(pr.state) || 'OPEN',
      sourceBranch: cleanString(pr.sourceBranch),
      destinationBranch: cleanString(pr.destinationBranch),
      url: cleanString(pr.url),
      updatedOn: cleanString(pr.updatedOn),
    });
    if (pullRequests.length >= BB_CONTEXT_MAX_PRS) break;
  }

  const warnings = (Array.isArray(data?.warnings) ? data.warnings : [])
    .map(cleanString)
    .filter(Boolean);

  return {
    configured: true,
    // Partial data is unverified by definition. Never present a half-read
    // repository as complete.
    unverified: warnings.length > 0 || data?.partial === true,
    repo: cleanString(data?.repo) || repo,
    defaultBranch: cleanString(data?.defaultBranch),
    branches,
    pullRequests,
    reason: warnings.length > 0 ? warnings.join('; ') : null,
  };
}

/**
 * Read Bitbucket context for the bundle.
 *
 * `bridge` and `loadConfig` are injectable so unit tests stay offline; the
 * production caller in bundle.js passes nothing.
 */
export async function fetchBitbucketContext({
  bridge = callBitbucketBridge,
  loadConfig = loadBackendBbConfig,
} = {}) {
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    // Fail closed: an unreadable setting is treated like "no companion".
    return emptyBitbucketContext();
  }
  if (!config?.configured) {
    // Jira-only install: Bitbucket is out of scope, not unverified.
    return emptyBitbucketContext();
  }

  const result = await bridge('get-context');
  if (!result?.ok) {
    // The bridge error is already generic (no URL, no secret), so its reason
    // is safe to carry into a finding.
    return emptyBitbucketContext({
      configured: true,
      repo: config.repo,
      unverified: true,
      reason: result?.reason || 'Bitbucket context could not be read',
    });
  }
  return normalizeBitbucketContext(result.body, config.repo);
}
