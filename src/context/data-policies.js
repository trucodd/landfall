// Stage 2 - Data security policy pre-check [S60].
//
// Org admins can block an app from reading content in specific Confluence
// spaces and Jira projects. A blocked read looks exactly like missing data:
// Jira returns 404 or an empty search, and the Teamwork Graph simply omits
// rows. The detection endpoints below are app-access-rule-exempt, so they keep
// working even when the content itself is blocked. Policy-change events fire
// on changes, not on install, so an app installed after a policy exists MUST
// query these endpoints instead of waiting for an event [S60].
//
// Path note: the Jira developer guide spells its routes `/api/v3/data-policies`
// (plural), but the live REST API and field reports use
// `/rest/api/3/data-policy` (singular). We try singular first and fall back to
// the documented plural form on a 404, so either site version is handled.

import { asUser, route } from '@forge/api';

// Forge requires every product REST path - static or interpolated - to be
// built with the `route` template tag. It also blocks path traversal from
// untrusted values [S70]. These are all static setup-time constants.
const CONFLUENCE_METADATA = route`/wiki/api/v2/data-policies/metadata`;
const CONFLUENCE_SPACES = route`/wiki/api/v2/data-policies/spaces`;
const JIRA_POLICY = route`/rest/api/3/data-policy`;
const JIRA_POLICY_FALLBACK = route`/rest/api/3/data-policies`;
const JIRA_PROJECTS = route`/rest/api/3/data-policy/project`;
const JIRA_PROJECTS_FALLBACK = route`/rest/api/3/data-policies/project`;

/** Parse a product response into JSON without throwing on an empty body. */
async function jsonOf(response) {
  if (!response || !response.ok) return null;
  try {
    return await response.json();
  } catch (error) {
    // A malformed policy response should surface as a finding, not crash the
    // whole bundle assembly.
    return { parseError: error.message };
  }
}

/** GET one endpoint, optionally retrying a second path when the first is 404. */
async function getJson(request, primaryPath, fallbackPath) {
  let response = await request(primaryPath);
  if (!response.ok && response.status === 404 && fallbackPath) {
    response = await request(fallbackPath);
  }
  return jsonOf(response);
}

function blockedContainers(body, containerKey) {
  const rows = Array.isArray(body)
    ? body
    : body?.results || body?.values || body?.projectDataPolicies || [];
  return rows
    .filter((row) => row?.dataPolicy?.anyContentBlocked === true)
    .map((row) => ({
      id: row.id,
      key: row.key || row.name,
      type: containerKey,
    }));
}

/**
 * Return a typed DATA_POLICY finding. `blocked` is true when either product
 * reports blocked content; `errors` records endpoints we could not read, so a
 * failed check is never presented as a clean bill of health.
 */
export async function checkDataPolicies() {
  const errors = [];
  let confluenceAnyBlocked = false;
  let jiraAnyBlocked = false;
  let blockedSpaces = [];
  let blockedProjects = [];

  try {
    const metadata = await getJson(
      (path) => asUser().requestConfluence(path),
      CONFLUENCE_METADATA
    );
    confluenceAnyBlocked = metadata?.anyContentBlocked === true;
  } catch (error) {
    errors.push(`Confluence metadata: ${error.message}`);
  }

  try {
    const spaces = await getJson(
      (path) => asUser().requestConfluence(path),
      CONFLUENCE_SPACES
    );
    blockedSpaces = blockedContainers(spaces, 'confluence-space');
  } catch (error) {
    errors.push(`Confluence spaces: ${error.message}`);
  }

  try {
    const metadata = await getJson(
      (path) => asUser().requestJira(path),
      JIRA_POLICY,
      JIRA_POLICY_FALLBACK
    );
    jiraAnyBlocked = metadata?.anyContentBlocked === true;
  } catch (error) {
    errors.push(`Jira metadata: ${error.message}`);
  }

  try {
    const projects = await getJson(
      (path) => asUser().requestJira(path),
      JIRA_PROJECTS,
      JIRA_PROJECTS_FALLBACK
    );
    blockedProjects = blockedContainers(projects, 'jira-project');
  } catch (error) {
    errors.push(`Jira projects: ${error.message}`);
  }

  const blocked = confluenceAnyBlocked || jiraAnyBlocked;
  return {
    check: 'DATA_POLICY',
    // A blocked container is a hard gate for later writes. An unreadable
    // endpoint is INFO here but must be surfaced in the UI as unverified.
    severity: blocked ? 'HARD_GATE' : 'INFO',
    points: 0,
    evidence: [
      ...blockedSpaces.map((space) => `ari:cloud:confluence::space/${space.id}`),
      ...blockedProjects.map((project) => `ari:cloud:jira::project/${project.id}`),
    ],
    anyContentBlocked: blocked,
    confluenceAnyBlocked,
    jiraAnyBlocked,
    blockedSpaces,
    blockedProjects,
    errors,
    unverified: errors.length > 0,
  };
}
