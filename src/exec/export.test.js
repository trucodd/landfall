// P9-5 acceptance: the evidence body builder and the idempotency key are pure
// and unit-testable without any Forge runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exportIdemKey,
  buildEvidenceBody,
  buildExportIdemRecord,
  toExportResult,
} from './export.js';
import {
  GENESIS_HASH,
  computeEventHash,
  verifyLedgerChain,
} from '../resolvers/ledger-chain.js';

const run = {
  run_id: 'lfl-run-1',
  issue_ari: 'ari:cloud:jira::issue/DEMO-1',
  state: 'COMPLETED',
  verdict: 'GO',
  score: 82,
  approved_by: 'user@example.com',
  updated_at: '2026-01-01T00:00:00.000Z',
};

// A representative ledger: lifecycle bookkeeping, a gated write, and the
// rollback/compensations recorded on the original run.
const events = [
  {
    event_id: 'e0',
    run_id: 'lfl-run-1',
    seq: 0,
    event_type: 'STATE',
    payload: { from: null, to: 'ASSIGNED' },
    duration_ms: null,
    outcome: null,
    created_at: '2026-01-01T00:00:01.000Z',
  },
  {
    event_id: 'e1',
    run_id: 'lfl-run-1',
    seq: 1,
    event_type: 'VERDICT',
    payload: { band: 'GO', score: 82 },
    duration_ms: null,
    outcome: null,
    created_at: '2026-01-01T00:00:02.000Z',
  },
  {
    event_id: 'e2',
    run_id: 'lfl-run-1',
    seq: 2,
    event_type: 'WRITE_OK',
    payload: { type: 'update-page-section', diff: { section: 'Retry semantics' } },
    duration_ms: 12,
    outcome: 'OK',
    created_at: '2026-01-01T00:00:03.000Z',
  },
  {
    event_id: 'e3',
    run_id: 'lfl-run-1',
    seq: 3,
    event_type: 'ROLLED_BACK',
    payload: { step: 2, type: 'update-page-section', target: 'ari:cloud:confluence::page/1' },
    duration_ms: null,
    outcome: null,
    created_at: '2026-01-01T00:00:04.000Z',
  },
  {
    event_id: 'e4',
    run_id: 'lfl-run-1',
    seq: 4,
    event_type: 'COMPENSATION',
    payload: { step: 2, type: 'update-page-section', skipped: true },
    duration_ms: null,
    outcome: 'SKIPPED',
    created_at: '2026-01-01T00:00:05.000Z',
  },
];

test('exportIdemKey is the documented idempotency key', () => {
  assert.equal(exportIdemKey('lfl-run-1'), 'lf:idem:export:lfl-run-1');
  assert.equal(exportIdemKey('lfl-run-2'), 'lf:idem:export:lfl-run-2');
});

test('buildEvidenceBody renders the heading, run summary and event rows', () => {
  const body = buildEvidenceBody({ run, events });
  assert.ok(body.includes('<h1>[Landfall Evidence] Run lfl-run-1</h1>'), 'heading with run id');
  assert.ok(body.includes('<h2>Run summary</h2>'));
  assert.ok(body.includes('<li>State: COMPLETED</li>'));
  assert.ok(body.includes('<li>Verdict: GO</li>'));
  assert.ok(body.includes('<li>Score: 82</li>'));
  assert.ok(body.includes('<li>Approved by: user@example.com</li>'));
  // One line per event: seq, event_type, outcome, duration_ms, created_at.
  assert.ok(body.includes('seq 0 | type STATE | outcome n/a | duration n/a | created 2026-01-01T00:00:01.000Z'));
  assert.ok(body.includes('seq 2 | type WRITE_OK | outcome OK | duration 12 ms | created 2026-01-01T00:00:03.000Z'));
  assert.ok(body.includes('seq 4 | type COMPENSATION | outcome SKIPPED | duration n/a | created 2026-01-01T00:00:05.000Z'));
});

test('buildEvidenceBody renders write diffs from WRITE_OK payloads', () => {
  const body = buildEvidenceBody({ run, events });
  assert.ok(body.includes('diff {"section":"Retry semantics"}'), 'payload.diff is rendered as JSON');
  assert.ok(body.includes('<h2>Write diffs</h2>'));
});

test('buildEvidenceBody renders the rollback lineage', () => {
  const body = buildEvidenceBody({ run, events });
  assert.ok(body.includes('<h2>Rollback lineage</h2>'));
  assert.ok(body.includes('seq 3 | type ROLLED_BACK'));
  assert.ok(body.includes('seq 4 | type COMPENSATION'));
});

test('buildEvidenceBody maps every event class to CC7.2 or CC8.1 with timestamps', () => {
  const body = buildEvidenceBody({ run, events });
  assert.ok(body.includes('<h2>CC7.2/CC8.1 mapping</h2>'));
  // Tool-invocation telemetry classes map to CC7.2.
  assert.ok(/STATE — CC7\.2 \(tool-invocation telemetry\)/.test(body));
  assert.ok(/VERDICT — CC7\.2 \(tool-invocation telemetry\)/.test(body));
  // Gated change / reversal / compensation classes map to CC8.1.
  assert.ok(/WRITE_OK — CC8\.1 \(gated change, independent approval\)/.test(body));
  assert.ok(/ROLLED_BACK — CC8\.1 \(gated change, independent approval\)/.test(body));
  assert.ok(/COMPENSATION — CC8\.1 \(gated change, independent approval\)/.test(body));
  // Timestamps are present per mapped event.
  assert.ok(body.includes('seq 2 @ 2026-01-01T00:00:03.000Z'));
});

test('pageUrl is returned on both a fresh export and an idempotent replay', () => {
  const pageUrl = 'https://example.atlassian.net/wiki/spaces/DEMO/pages/123';
  const rootHash = 'a'.repeat(64);

  // Fresh export: createPage resolved _links.base + _links.webui.
  const fresh = toExportResult({
    replayed: false,
    pageId: '123',
    pageUrl,
    idemKey: 'lf:idem:export:lfl-run-1',
    verified: true,
    rootHash,
    eventCount: 5,
  });
  assert.equal(fresh.pageUrl, pageUrl);
  assert.equal(fresh.url, pageUrl);

  // Replay: the KVS idempotency record persisted the URL, so the result is
  // rebuilt from that record alone (no Confluence call).
  const record = buildExportIdemRecord({
    page: { id: '123', url: pageUrl },
    runId: 'lfl-run-1',
    at: '2026-01-01T00:00:06.000Z',
    integrity: { verified: true, rootHash },
  });
  assert.equal(record.pageUrl, pageUrl);
  const replay = toExportResult({ ...JSON.parse(JSON.stringify(record)), replayed: true });
  assert.equal(replay.replayed, true);
  assert.equal(replay.pageUrl, pageUrl);
  assert.equal(replay.url, pageUrl);
  assert.equal(replay.rootHash, rootHash);

  // A legacy record with only the url alias still resolves to pageUrl.
  assert.equal(toExportResult({ url: pageUrl, replayed: true }).pageUrl, pageUrl);
  // Without any stored link the result stays null rather than a broken href.
  assert.equal(toExportResult({ pageId: '123' }).pageUrl, null);
});

test('buildEvidenceBody stamps the Cryptographic Integrity block with the root hash', () => {
  const integrity = verifyLedgerChain(events);
  const stampedAt = '2026-01-01T00:00:06.000Z';
  const body = buildEvidenceBody({ run, events, integrity, stampedAt });
  assert.ok(body.includes('<h2>Cryptographic Integrity</h2>'));
  assert.ok(body.includes('<li>Status: Verified</li>'));
  assert.ok(body.includes(`<li>Events: ${events.length} (chained 0, legacy ${events.length})</li>`));
  assert.ok(body.includes(`<li>Stamped at: ${stampedAt}</li>`));
  // The full 64-character root hash is on the page, not a truncation.
  assert.ok(integrity.rootHash.length === 64);
  assert.ok(body.includes(`<li>Root hash: ${integrity.rootHash}</li>`));
});

test('buildEvidenceBody marks a broken chain as Broken with the first bad event', () => {
  // Chain the rows exactly like appendLedgerEvent({ chainHashes: true }),
  // then tamper with one payload to force a stored-hash mismatch.
  let prevHash = GENESIS_HASH;
  const chained = events.map((event) => {
    const eventHash = computeEventHash(prevHash, event);
    const stamped = { ...event, payload: { ...event.payload, prevHash, eventHash } };
    prevHash = eventHash;
    return stamped;
  });
  const broken = chained.map((event, index) => (
    index === 2 ? { ...event, payload: { ...event.payload, diff: { section: 'tampered' } } } : event
  ));
  const integrity = verifyLedgerChain(broken);
  assert.equal(integrity.verified, false);
  assert.equal(integrity.firstBrokenEventId, 'e2');
  const body = buildEvidenceBody({ run, events: broken, integrity, stampedAt: '2026-01-01T00:00:06.000Z' });
  assert.ok(body.includes('<li>Status: Broken</li>'));
  assert.ok(body.includes(`<li>First broken event: ${integrity.firstBrokenEventId} (index ${integrity.firstBrokenIndex})</li>`));
  assert.ok(body.includes('<li>Root hash: n/a (chain did not verify)</li>'));
});

test('buildEvidenceBody tolerates missing run and events', () => {
  const body = buildEvidenceBody({ run: null, events: null });
  assert.ok(body.includes('<h1>[Landfall Evidence] Run unknown</h1>'));
  assert.ok(body.includes('<li>No run row available.</li>'));
  assert.ok(body.includes('<li>No ledger events recorded for this run.</li>'));
  assert.ok(body.includes('<li>No write diffs recorded.</li>'));
  assert.ok(body.includes('<li>No rollback or compensation rows for this run.</li>'));
  assert.ok(body.includes('<li>No events to map.</li>'));
});
