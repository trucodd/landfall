// Stage 3 - live facts for the deterministic engine.
//
// The engine itself is pure; this module is the I/O boundary that reads the
// issue's live state and the user's permissions as the signed-in user [S73].
// Anything we cannot read is reported in `facts.unverified` and, where the
// spec requires least privilege, fails closed rather than pretending the
// check passed [S31].
//
// Field coverage note: acceptance criteria are read from the issue description
// (a paragraph/list beneath an "Acceptance criteria" heading). If a site uses
// a custom field instead, set LANDFALL_AC_FIELD to its id to read it directly.

import { asUser, route } from '@forge/api';

const MAX_BLOCKERS = 5;
const MAX_CRITERIA = 20;
const ISSUE_FIELDS = 'summary,description,status,issuelinks';

function plainText(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'text' && typeof node.text === 'string') out.push(node.text);
  if (node.type === 'listItem' || node.type === 'paragraph') out.push('\n');
  (node.content || []).forEach((child) => plainText(child, out));
  return out.join('');
}

function criteriaFromDescription(description) {
  if (!description) return [];
  const text = typeof description === 'string'
    ? description
    : plainText(description);

  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const start = lines.findIndex((line) => /acceptance criteria/i.test(line));
  if (start === -1) return [];

  const criteria = [];
  for (const line of lines.slice(start + 1)) {
    // Stop at the next section heading of comparable authority.
    if (/^[A-Z][A-Za-z ]{2,40}:$/.test(line) || /^#{1,3}\s/.test(line)) break;
    criteria.push(line.replace(/^[-*\d.)\s]+/, ''));
    if (criteria.length >= MAX_CRITERIA) break;
  }
  return criteria.filter(Boolean);
}

async function readJson(response) {
  if (!response?.ok) return null;
  try {
    return await response.json();
  } catch (error) {
    return null;
  }
}

async function blockerDone(key) {
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${key}?fields=status`
  );
  const body = await readJson(response);
  if (!body) return null; // null = unverified; engine treats as open (fail closed)
  return body.fields?.status?.statusCategory?.key === 'done';
}

/**
 * Assemble the deterministic inputs the engine needs. Never throws for a
 * partial read: gaps become `unverified` entries so the UI can show them.
 */
export async function loadPreflightFacts({ bundle, issueKey } = {}) {
  const facts = {
    blockers: [],
    duplicates: [],
    acceptanceCriteria: [],
    specStale: false,
    specEvidence: [],
    userCanWriteJira: false,
    elevatedWrites: 0,
    unverified: [],
  };

  const key = issueKey || bundle?.issueKey;
  if (!key) {
    facts.unverified.push('Issue key is unavailable; live state was not checked');
    return facts;
  }

  const issue = await readJson(await asUser().requestJira(
    route`/rest/api/3/issue/${key}?fields=${ISSUE_FIELDS}`
  ));

  if (!issue) {
    facts.unverified.push('Issue read failed or was blocked by policy');
  } else {
    const customField = process.env.LANDFALL_AC_FIELD;
    if (customField && issue.fields?.[customField]) {
      facts.acceptanceCriteria = criteriaFromDescription(issue.fields[customField]);
    } else {
      facts.acceptanceCriteria = criteriaFromDescription(issue.fields?.description);
    }

    const linked = (issue.fields?.issuelinks || [])
      .filter((link) => /block/i.test(link.type?.name || ''))
      .map((link) => link.outwardIssue || link.inwardIssue)
      .filter(Boolean)
      .slice(0, MAX_BLOCKERS);

    for (const item of linked) {
      const done = await blockerDone(item.key);
      facts.blockers.push({ id: item.key, done });
      if (done === null) facts.unverified.push(`Blocker status could not be read: ${item.key}`);
    }

    // Fall back to the graph's blockers when Jira has no links. Without a
    // status we fail closed, and say so explicitly.
    if (linked.length === 0) {
      (bundle?.sections?.blockers || []).slice(0, MAX_BLOCKERS).forEach((item) => {
        facts.blockers.push({ id: item.id, done: false });
      });
      if (facts.blockers.length > 0) {
        facts.unverified.push('Blocker status came from the graph without a live status; treated as open');
      }
    }

    const duplicate = (bundle?.findings || []).find((item) => item.check === 'DUPLICATE');
    if (duplicate) facts.duplicates = duplicate.evidence || [];
  }

  const permissions = await readJson(await asUser().requestJira(route`/rest/api/3/mypermissions`));
  if (permissions) {
    facts.userCanWriteJira = Boolean(permissions.permissions?.EDIT_ISSUES?.havePermission);
  } else {
    facts.unverified.push('Jira edit permission could not be verified');
  }

  // Spec freshness is a real deduction in the pure engine, but the current
  // graph query only returns spec ids (not lastUpdatedAt). Reading the page
  // REST API would require an extra read:page:confluence scope, so we report
  // the gap instead of widening permissions. Once the typed field is available,
  // set facts.specStale from it here [S35][S73].
  const spec = (bundle?.sections?.specs || [])[0];
  if (spec) {
    facts.specEvidence = [spec.id];
    facts.unverified.push('Spec freshness not verified: no lastUpdatedAt in the bundle');
  }

  return facts;
}
