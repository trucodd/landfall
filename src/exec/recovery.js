// Phase 9 / P9-3 - human-consented recovery actions (Beat 2.5).
//
// A NO_GO is an escalation, not a dead end. The engine already emits typed
// recovery kinds; this module makes three of them performable. Each action is
// an UPDATE verb invoked only by an interactive, consenting user, derives the
// actor from Forge context (never from an input), is idempotent per issue, and
// appends a specific ledger event so the intervention is auditable.
//
// Pure helpers are exported for unit tests; the I/O functions below are thin
// asUser() wrappers with route-tagged paths, matching the rest of the app.

import kvs from '@forge/kvs';
import { asUser, route } from '@forge/api';
import { appendLedgerEvent } from '../resolvers/ledger.js';
import { buildRemoteLinkBody } from '../demo/pages.js';

const CANONICAL_PREFIX = 'lf:canonical:';
const CRITERIA_IDEM_PREFIX = 'lf:idem:criteria:';
const LINK_IDEM_PREFIX = 'lf:idem:linkspec:';

// All keys stay in the lf: namespace. The canonical key is read by bundle.js
// so the next assemble-context clears the SPEC_CONFLICT hard gate.
export function canonicalKey(issueKey) {
  return `${CANONICAL_PREFIX}${issueKey}`;
}
export function criteriaIdemKey(issueKey) {
  return `${CRITERIA_IDEM_PREFIX}${issueKey}`;
}
export function linkIdemKey(issueKey, pageId) {
  return `${LINK_IDEM_PREFIX}${issueKey}:${pageId}`;
}
export function recoveryRunId(issueKey) {
  return `lfl-recovery:${issueKey}`;
}

/**
 * Accept either an array of criteria or one criterion per newline. Strips a
 * leading list marker so a human can paste a bullet list from chat verbatim.
 */
export function parseCriteria(input) {
  const lines = Array.isArray(input)
    ? input
    : String(input ?? '').split(/\r?\n/);
  return lines
    .map((line) => String(line).replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean);
}

function textNode(value) {
  const text = String(value ?? '');
  return text ? { type: 'text', text } : null;
}

function asDocument(description) {
  if (description && typeof description === 'object' && Array.isArray(description.content)) {
    return {
      ...description,
      version: description.version || 1,
      type: 'doc',
      content: [...description.content],
    };
  }
  const paragraph = textNode(typeof description === 'string' ? description : '');
  return {
    version: 1,
    type: 'doc',
    content: paragraph ? [{ type: 'paragraph', content: [paragraph] }] : [],
  };
}

/**
 * Append an "Acceptance criteria" heading and bullet list to an ADF document.
 * The heading is the exact string facts.js searches for, so the next
 * pre-flight run finds real criteria with a live asUser read.
 */
export function appendCriteriaSection(description, criteria = []) {
  const items = parseCriteria(criteria);
  const document = asDocument(description);
  if (items.length === 0) return document;
  return {
    ...document,
    content: [
      ...document.content,
      {
        type: 'heading',
        attrs: { level: 3 },
        content: [textNode('Acceptance criteria')].filter(Boolean),
      },
      {
        type: 'bulletList',
        content: items.map((item) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: [textNode(item)].filter(Boolean) }],
        })),
      },
    ],
  };
}

/**
 * Remote-link payload for a human-linked spec page. Pure. Delegates to the
 * shared minimal payload builder from src/demo/pages.js so `link-spec` uses
 * the same absolute-URL contract as the seed remote links: Jira rejects a
 * relative `object.url` with 400. When no absolute URL can be resolved
 * (no `url` and no LANDFALL_DEMO_CONFLUENCE_BASE_URL), the shared builder
 * throws and callers must treat that as a failed link, not a silent 400.
 */
export function buildSpecRemoteLink({ pageId, title, spaceKey = 'landfall', url } = {}) {
  return buildRemoteLinkBody({
    url,
    baseUrl: process.env.LANDFALL_DEMO_CONFLUENCE_BASE_URL || '',
    spaceKey,
    pageId: String(pageId || ''),
    title,
  });
}

/** Map a product response to a typed outcome without doing any I/O. */
export function interpretWriteResponse(response, body = null) {
  return {
    ok: Boolean(response?.ok),
    status: response?.status ?? null,
    resourceId: body?.id || null,
  };
}

async function readJson(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function writeJson(key, value) {
  await kvs.set(key, JSON.stringify(value));
}

async function responseBody(response) {
  if (typeof response?.text !== 'function') return null;
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return { raw };
  }
}

async function appendRecoveryEvent({ runId, eventType, payload, targetAri = '' }) {
  // Recovery actions are useful even before a plan exists. We use the run id
  // supplied by the caller when available, otherwise a stable per-issue run
  // id; the target ARI keeps separate decisions from sharing an idempotency
  // key. No product write depends on this row.
  await appendLedgerEvent({
    runId,
    seq: 0,
    eventType,
    payload,
    targetAri,
    outcome: 'OK',
  });
}

/** Record which source is canonical. Clears the conflict on the next bundle. */
export async function chooseCanonical({
  issueKey,
  ari,
  accountId,
  runId,
  chosenAt = Date.now(),
} = {}) {
  if (!issueKey || !ari || !accountId) {
    throw new Error('issueKey, ari and context accountId are required');
  }
  const key = canonicalKey(issueKey);
  const previous = await readJson(key);
  if (previous && previous.ari === ari) {
    return { ok: true, replayed: true, canonical: previous };
  }

  const record = {
    issueKey,
    ari,
    chosenBy: accountId,
    chosenAt: new Date(chosenAt).toISOString(),
    runId: runId || null,
  };
  await writeJson(key, record);
  await appendRecoveryEvent({
    runId: runId || recoveryRunId(issueKey),
    eventType: 'CANONICAL_SET',
    targetAri: ari,
    payload: {
      issueKey,
      ari,
      chosenBy: accountId,
      chosenAt: record.chosenAt,
      previousAri: previous?.ari || null,
    },
  });
  return { ok: true, replayed: false, canonical: record };
}

/** Write human-reviewed criteria to the issue description, once per issue. */
export async function applyCriteria({ issueKey, criteria, accountId, runId } = {}) {
  if (!issueKey || !accountId) {
    throw new Error('issueKey and context accountId are required');
  }
  const items = parseCriteria(criteria);
  if (items.length === 0) throw new Error('criteria must contain at least one line');

  const key = criteriaIdemKey(issueKey);
  const cached = await readJson(key);
  if (cached) {
    return { ok: true, replayed: true, issueKey, count: cached.count, criteria: items };
  }

  const current = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=description`
  );
  const currentBody = await responseBody(current);
  if (!current.ok) {
    return { ok: false, replayed: false, status: current.status, body: currentBody };
  }

  const description = appendCriteriaSection(currentBody?.fields?.description, items);
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { description } }),
    }
  );
  if (!response.ok) {
    return { ok: false, replayed: false, status: response.status, body: await responseBody(response) };
  }

  // Cache only the count, not the customer-authored text [S18].
  const outcome = { ok: true, replayed: false, issueKey, count: items.length, writtenBy: accountId };
  await writeJson(key, { count: items.length, writtenBy: accountId, at: new Date().toISOString() });
  await appendRecoveryEvent({
    runId: runId || recoveryRunId(issueKey),
    eventType: 'APPLIED_CRITERIA',
    payload: { issueKey, count: items.length, writtenBy: accountId },
    targetAri: `ari:cloud:jira::issue/${issueKey}`,
  });
  return { ...outcome, criteria: items };
}

/** Add a Confluence remote link so pre-flight can verify spec presence. */
export async function linkSpec({ issueKey, pageId, accountId, runId, title } = {}) {
  if (!issueKey || !pageId || !accountId) {
    throw new Error('issueKey, pageId and context accountId are required');
  }
  const key = linkIdemKey(issueKey, pageId);
  const cached = await readJson(key);
  if (cached) return { ok: true, replayed: true, ...cached, pageId };

  // The payload builder throws when no absolute URL can be resolved; surface
  // that as a failed link instead of sending a payload Jira will reject.
  let payload;
  try {
    payload = buildSpecRemoteLink({ pageId, title });
  } catch (error) {
    return { ok: false, replayed: false, status: null, detail: error.message };
  }

  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/remotelink`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  const body = await responseBody(response);
  const interpreted = interpretWriteResponse(response, body);
  if (!interpreted.ok) {
    return { ok: false, replayed: false, ...interpreted, body };
  }

  const outcome = {
    ok: true,
    replayed: false,
    issueKey,
    pageId: String(pageId),
    linkId: interpreted.resourceId,
    linkedBy: accountId,
  };
  await writeJson(key, outcome);
  await appendRecoveryEvent({
    runId: runId || recoveryRunId(issueKey),
    eventType: 'LINKED_SPEC',
    payload: { issueKey, pageId: String(pageId), linkedBy: accountId },
    targetAri: `ari:cloud:confluence::page/${pageId}`,
  });
  return outcome;
}
