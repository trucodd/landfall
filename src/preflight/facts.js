import { asUser, route } from '@forge/api';
import kvs from '@forge/kvs';
import { classifyAuthority } from '../context/conflict.js';
import { isStale } from './freshness.js';
import { FRESHNESS_WINDOW_MS } from './engine.js';

const MAX_BLOCKERS = 5;
const MAX_CRITERIA = 20;
const ISSUE_FIELDS = 'summary,description,status,issuelinks';

function plainText(node, out = []) {
  if (!node || typeof node !== 'object') return out.join('');
  if (node.type === 'text' && typeof node.text === 'string') out.push(node.text);
  if (node.type === 'hardBreak') out.push('\n');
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
  if (!body) return null;
  return body.fields?.status?.statusCategory?.key === 'done';
}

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

  const permissions = await readJson(
    await asUser().requestJira(
      route`/rest/api/3/mypermissions?permissions=EDIT_ISSUES&issueKey=${key}`
    )
  );
  if (permissions) {
    facts.userCanWriteJira = Boolean(permissions.permissions?.EDIT_ISSUES?.havePermission);
  } else {
    facts.unverified.push('Jira edit permission could not be verified');
  }

  // P9-1: the bundle now enriches every linked spec with an authority class
  // and a timestamp. Prefer a spec-class source over an ADR so the -20 stale
  // deduction is computed from the canonical spec, not from the decision that
  // supersedes it. A missing timestamp stays UNVERIFIED, never fabricated.
  const specs = bundle?.sections?.specs || [];
  const spec = specs.find((item) =>
    (item.authority || classifyAuthority(item.title, item.labels)) === 'spec'
  ) || specs[0];
  if (spec) {
    const updatedAt = spec.updatedAt || spec.reviewedAt || spec.versionWhen || null;
    facts.specEvidence = [spec.id, updatedAt];
    if (updatedAt) {
      facts.specStale = isStale(updatedAt, Date.now(), FRESHNESS_WINDOW_MS);
    } else {
      facts.unverified.push('Spec freshness not verified: no version timestamp in the bundle');
    }
  }

  // P9-8: surface recorded approval signals through the existing deductions
  // channel (engine accepts facts.deductions; no band-math change).
  if (bundle?.runId) {
    try {
      const raw = await kvs.get(`lf:signals:${bundle.runId}`);
      const signals = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
      if (Array.isArray(signals?.deductions) && signals.deductions.length > 0) {
        facts.deductions = [...(facts.deductions || []), ...signals.deductions];
      }
    } catch (error) {
      // Signals are best-effort; absence must not block pre-flight.
    }
  }

  return facts;
}
