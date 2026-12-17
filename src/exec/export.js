// Phase 9 / P9-5 - evidence export (export-ledger).
//
// Renders a run's ledger as a Confluence v2 page in storage representation.
// The page is the auditor-facing "change evidence":
//   - a heading `[Landfall Evidence] Run <runId>`
//   - the run summary (state, verdict, score, approved_by)
//   - one line per ledger event (seq, event_type, outcome, duration_ms, created_at)
//   - the write diffs captured in the WRITE_OK/WRITE event payloads
//   - the rollback lineage (the reversal rows: ROLLED_BACK / COMPENSATION*)
//   - a SOC 2 CC7.2/CC8.1 mapping block that assigns every event class to
//     either CC7.2 (tool-invocation telemetry) or CC8.1 (gated change,
//     independent approval) with the event timestamps.
//
// The export is idempotent per run: the idempotency key
// `lf:idem:export:<runId>` is stored in KVS only after a successful page
// create, so a replay returns the cached page instead of creating a second
// one. A successful export also appends exactly one EXPORT_OK ledger event.

import kvs from '@forge/kvs';
import { getLedger, appendLedgerEvent } from '../resolvers/ledger.js';
import { createPage, resolveSpaceIds } from '../demo/seed.js';

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable)
// ---------------------------------------------------------------------------

// The idempotency key for the evidence page of a run. Stored in KVS after
// the first successful create; a later call with the same runId replays it.
export function exportIdemKey(runId) {
  return `lf:idem:export:${runId}`;
}

// Confluence storage format is XML-ish; escape dynamic values so a run id
// or payload string can never break out of the generated list items.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Missing/null ledger fields render as "n/a" instead of "null".
function display(value) {
  if (value === null || value === undefined || value === '') return 'n/a';
  return String(value);
}

// Payloads may be objects or already-serialized JSON strings; render either
// as JSON, or pass strings through untouched.
function safeJson(value) {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? 'n/a';
  } catch (error) {
    return String(value);
  }
}

// Event types that mark a reversal of an earlier gated change. rollback.js
// appends ROLLED_BACK rows to the ORIGINAL run's ledger, and the saga's
// compensation rows (COMPENSATION_REGISTERED / COMPENSATION_APPLIED /
// COMPENSATION) live on the same run.
const ROLLBACK_EVENT_TYPES = new Set(['ROLLED_BACK', 'ROLLBACK', 'ROLLBACK_DONE']);

function isRollbackEventType(eventType) {
  const type = String(eventType || '');
  return ROLLBACK_EVENT_TYPES.has(type) || /COMPENSATION/.test(type);
}

// SOC 2 control mapping for the evidence page:
//  - CC8.1: gated changes and their reversals/verification. An independent
//    approval was required before the change, and verification happened
//    after it (the VERIFY rows are the CC8.1 staple, see exec/verify.js).
//  - CC7.2: tool-invocation telemetry - lifecycle bookkeeping, verdicts,
//    retries, replays, deferrals and refusals (refusals record that no
//    change was performed).
function controlForEventType(eventType) {
  const type = String(eventType || '');
  if (/^(WRITE|COMPENSATION|ROLLED_BACK|ROLLBACK|VERIFY|CANONICAL_SET|APPLIED_CRITERIA|LINKED_SPEC)/.test(type)) {
    return { control: 'CC8.1', description: 'gated change, independent approval' };
  }
  return { control: 'CC7.2', description: 'tool-invocation telemetry' };
}

// ---------------------------------------------------------------------------
// Body builders (pure)
// ---------------------------------------------------------------------------

// One line per ledger event: seq, event_type, outcome, duration_ms, created_at.
function eventLine(event) {
  const duration = event?.duration_ms === null || event?.duration_ms === undefined
    ? 'n/a'
    : `${event.duration_ms} ms`;
  return `<li>seq ${display(event?.seq)} | type ${escapeHtml(display(event?.event_type))}` +
    ` | outcome ${escapeHtml(display(event?.outcome))}` +
    ` | duration ${duration} | created ${escapeHtml(display(event?.created_at))}</li>`;
}

// The run summary: state, verdict, score, approved_by.
function runSummaryLines(run) {
  if (!run) return ['<li>No run row available.</li>'];
  // The run's verdict is normally stored as a band string; tolerate an
  // object shape ({ band, score }) so the page never crashes on it.
  const verdict = run.verdict && typeof run.verdict === 'object'
    ? display(run.verdict.band ?? safeJson(run.verdict))
    : display(run.verdict);
  return [
    `<li>State: ${escapeHtml(display(run.state))}</li>`,
    `<li>Verdict: ${escapeHtml(verdict)}</li>`,
    `<li>Score: ${display(run.score)}</li>`,
    `<li>Approved by: ${escapeHtml(display(run.approved_by))}</li>`,
  ];
}

// Write diffs from the WRITE_OK / WRITE event payloads: payload.diff when
// present, otherwise the payload itself is the diff source.
function writeDiffLines(events) {
  const lines = [];
  for (const event of events) {
    if (event?.event_type !== 'WRITE_OK' && event?.event_type !== 'WRITE') continue;
    const payload = (event.payload && typeof event.payload === 'object') ? event.payload : {};
    const source = Object.prototype.hasOwnProperty.call(payload, 'diff')
      ? payload.diff
      : payload;
    lines.push(`<li>seq ${display(event.seq)} | ${escapeHtml(display(event.event_type))} | diff ${safeJson(source)}</li>`);
  }
  return lines;
}

// The rollback lineage: only the events flagged as rollback/compensations.
function rollbackLines(events) {
  return events
    .filter((event) => isRollbackEventType(event?.event_type))
    .map((event) =>
      `<li>seq ${display(event.seq)} | ${escapeHtml(display(event.event_type))}` +
      ` | outcome ${escapeHtml(display(event.outcome))}` +
      ` | payload ${safeJson(event.payload)}</li>`);
}

// Map each event class (distinct event_type, first-seen order) to its SOC 2
// control, with every event of that class and its timestamp.
function mappingLines(events) {
  const order = [];
  const groups = new Map();
  for (const event of events) {
    const type = display(event?.event_type);
    if (!groups.has(type)) {
      groups.set(type, []);
      order.push(type);
    }
    groups.get(type).push(event);
  }
  return order.map((type) => {
    const group = groups.get(type);
    const control = controlForEventType(type);
    const stamps = group
      .map((event) => `seq ${display(event.seq)} @ ${display(event.created_at)}`)
      .join('; ');
    return `<li>${escapeHtml(type)} — ${control.control} (${control.description}): ${stamps || 'no events'}</li>`;
  });
}

// Build the storage-format Confluence body. Pure: no I/O, no clock.
export function buildEvidenceBody({ run, events } = {}) {
  const runRow = run || null;
  const eventList = Array.isArray(events) ? events : [];
  // The heading carries the run id; it can come from the run row or, if the
  // caller only has events, from the first event.
  const runId = runRow?.run_id || (eventList[0]?.run_id) || 'unknown';

  const diffLines = writeDiffLines(eventList);
  const rollback = rollbackLines(eventList);
  const mapping = mappingLines(eventList);

  const blocks = [];
  // Heading: [Landfall Evidence] Run <runId>
  blocks.push(`<h1>[Landfall Evidence] Run ${escapeHtml(runId)}</h1>`);

  // Run summary (state, verdict, score, approved_by)
  blocks.push('<h2>Run summary</h2>');
  blocks.push(`<ul>${runSummaryLines(runRow).join('')}</ul>`);

  // Event rows: seq, event_type, outcome, duration_ms, created_at
  blocks.push('<h2>Events</h2>');
  if (eventList.length === 0) {
    blocks.push('<ul><li>No ledger events recorded for this run.</li></ul>');
  } else {
    blocks.push(`<ul>${eventList.map(eventLine).join('')}</ul>`);
  }

  // Write diffs from the WRITE_OK/WRITE payloads
  blocks.push('<h2>Write diffs</h2>');
  if (diffLines.length === 0) {
    blocks.push('<ul><li>No write diffs recorded.</li></ul>');
  } else {
    blocks.push(`<ul>${diffLines.join('')}</ul>`);
  }

  // Rollback lineage: the reversal rows for this run
  blocks.push('<h2>Rollback lineage</h2>');
  if (rollback.length === 0) {
    blocks.push('<ul><li>No rollback or compensation rows for this run.</li></ul>');
  } else {
    blocks.push(`<ul>${rollback.join('')}</ul>`);
  }

  // CC7.2/CC8.1 mapping block
  blocks.push('<h2>CC7.2/CC8.1 mapping</h2>');
  if (mapping.length === 0) {
    blocks.push('<ul><li>No events to map.</li></ul>');
  } else {
    blocks.push(`<ul>${mapping.join('')}</ul>`);
  }

  return blocks.join('\n');
}

// ---------------------------------------------------------------------------
// exportLedger
// ---------------------------------------------------------------------------

function parseKvs(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function loadCachedIdem(key) {
  const value = await kvs.get(key);
  if (value === undefined || value === null) return null;
  return parseKvs(value);
}

/**
 * Export a run's ledger as a Confluence evidence page.
 * Idempotent per run: the second call replays the cached page.
 */
export async function exportLedger({ runId } = {}) {
  if (!runId || typeof runId !== 'string') {
    throw new Error('runId is required for exportLedger');
  }
  const idemKey = exportIdemKey(runId);

  // Idempotency: a replay returns the stored page without touching the
  // ledger or Confluence again.
  const cached = await loadCachedIdem(idemKey);
  if (cached) return { ok: true, replayed: true, ...cached };

  // Read the run and its events; fail clearly when the run is unknown.
  const ledger = await getLedger({ runId });
  if (!ledger.run || !Array.isArray(ledger.events) || ledger.events.length === 0) {
    throw new Error(`No run or ledger events found for runId ${runId}`);
  }
  const { run, events } = ledger;

  const body = buildEvidenceBody({ run, events });
  const title = `[Landfall Evidence] Run ${runId}`;

  // Reuse the demo seed's multi-space fallback: resolveSpaceIds finds the
  // candidate spaceIds and createPage tries each until one accepts the
  // page. createPage performs the POST as the current user.
  const spaces = await resolveSpaceIds();
  if (!spaces || spaces.length === 0) {
    throw new Error(
      'No Confluence spaceId available for the evidence page; ' +
      'set LANDFALL_DEMO_SPACE_ID to a writable Confluence space id'
    );
  }
  const page = await createPage({ spaceIds: spaces, title, body });
  if (!page.ok) {
    throw new Error(
      `Failed to create evidence page for runId ${runId}: ` +
      `${page.detail || `status ${page.status}`}`
    );
  }

  // Store the idempotency key only after a successful create, so a crash
  // before this point can retry the export without duplicating a page.
  const idemRecord = { pageId: page.id, runId, at: new Date().toISOString() };
  await kvs.set(idemKey, JSON.stringify(idemRecord));

  // The export itself is ledgered exactly once per run.
  const lastSeq = events.reduce((max, event) => Math.max(max, event?.seq || 0), 0);
  await appendLedgerEvent({
    runId,
    seq: lastSeq + 1,
    eventType: 'EXPORT_OK',
    payload: { runId, pageId: page.id, idempotencyKey: idemKey },
  });
  console.log('EXPORT_OK');

  // page.url may be null when no absolute URL is resolvable; that is fine.
  return { ok: true, replayed: false, pageId: page.id, url: page.url || null, idemKey };
}
