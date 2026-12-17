// Phase 9 / P9-2 - builders for the seeded Confluence pages and remote links.
//
// These are PURE string/object builders: no Forge SDK, no network, no clock
// unless a caller passes one. Keeping them here means seed.js only deals with
// I/O, and the demo shape is unit-testable on any machine.
//
// Both pages carry the same demo label so a human can find and remove them,
// even though purge is driven by the ids recorded in the KVS marker.

export const DEMO_LABEL = 'landfall-demo-seed';
export const SPEC_TITLE_BASE = 'Payouts v2 Integration Spec';
export const ADR_TITLE_BASE = 'ADR-014 Exactly-once retry semantics';
export const SPEC_REVIEWED_AT = '2025-06-01';

/**
 * Titles are unique per seeded run because purge overwrites pages instead of
 * deleting them (we deliberately have no delete:page:confluence scope). A
 * second seed in the same space would otherwise hit Confluence's "a page
 * already exists with the same TITLE" 400.
 *
 * The authority words stay exactly where P9-1's pure classifier expects them:
 * "Spec" for the spec and "ADR-014" / "decision record" for the decision.
 */
export function specTitle(mainIssueKey) {
  return `[Landfall Demo · ${mainIssueKey || 'run'}] ${SPEC_TITLE_BASE}`;
}

export function adrTitle(mainIssueKey) {
  return `[Landfall Demo · ${mainIssueKey || 'run'}] ${ADR_TITLE_BASE}`;
}

// The spec deliberately declares an old review date and has NO acceptance
// criteria section. That gives P9-1 a real freshness signal and gives the
// pre-flight engine a genuine ACCEPTANCE_CRITERIA hard gate on the demo issue.
export function buildSpecBody() {
  return [
    '<h1>Payouts v2 Integration Spec</h1>',
    `<p><em>Last reviewed: ${SPEC_REVIEWED_AT}</em></p>`,
    '<p>Integration contract for payouts v2. Delivery is at-least-once with idempotent consumers.</p>',
    '<h2>Retry semantics</h2>',
    '<p>Retry failed webhook deliveries with exponential backoff. Consumers must tolerate duplicate events.</p>',
    '<h2>Notes</h2>',
    '<p>Seeded by the Landfall demo. Safe to remove with the Purge demo data button.</p>',
  ].join('');
}

// The ADR is created after the spec, so its platform version timestamp is
// strictly newer. Its title carries ADR-014, which P9-1 classifies as a
// decision authority and pairs with the older spec.
export function buildAdrBody() {
  return [
    '<h1>ADR-014 Exactly-once retry semantics</h1>',
    '<p><strong>Status: Accepted.</strong> This decision record supersedes the at-least-once position in the Payouts v2 Integration Spec.</p>',
    '<p>Payouts v2 delivery MUST be exactly-once. Producers must deduplicate on the event id before invoking a consumer.</p>',
    '<p>Seeded by the Landfall demo. Safe to remove with the Purge demo data button.</p>',
  ].join('');
}

/**
 * The documented P9-2 fallback body. Deleting a Confluence page would require
 * the new delete:page:confluence scope and an admin re-consent prompt; we keep
 * zero new scopes by rewriting the body to a single, honest purge note.
 */
export function buildPurgeNoteBody(title, at = Date.now()) {
  const when = new Date(at).toISOString();
  return [
    `<h1>[Purged] ${String(title || 'Landfall demo page')}</h1>`,
    `<p>Purged by Landfall demo at ${when}. The page is intentionally left in place: this site has no delete:page:confluence scope.</p>`,
  ].join('');
}

/**
 * Build the authoritative page URL from a Confluence v2 create response.
 * `_links.base` + `_links.webui` are guaranteed to point at the real page on
 * this site, so they are the preferred source for a Jira remote link.
 */
export function confluencePageUrl(page) {
  const base = String(page?._links?.base || '').trim().replace(/\/+$/, '');
  const webui = String(page?._links?.webui || '').trim();
  if (!base || !webui) return null;
  // Defensive: if webui already carries the host, trust it wholesale.
  if (/^https?:\/\//i.test(webui)) return webui;
  return `${base}${webui.startsWith('/') ? '' : '/'}${webui}`;
}

/**
 * Jira v3 remotelink rejects a relative `object.url` with 400, so never emit
 * one. Prefer the v2 URL; fall back to an https base supplied by the operator;
 * otherwise return null and let the caller report an actionable error.
 */
export function buildRemoteLinkUrl({ url, baseUrl = '', spaceKey, pageId } = {}) {
  const candidate = String(url || '').trim();
  if (/^https:\/\/\S+$/i.test(candidate)) return candidate;

  const base = String(baseUrl || '').trim()
    .replace(/\/wiki\/?$/i, '')
    .replace(/\/+$/, '');
  if (/^https:\/\/\S+$/i.test(base)) {
    const path = `/wiki/spaces/${encodeURIComponent(spaceKey || 'DEMO')}/pages/${encodeURIComponent(String(pageId || ''))}`;
    return `${base}${path}`;
  }
  return null;
}

/**
 * Minimal, valid Jira v3 remotelink payload: globalId plus an object with an
 * absolute https url and a non-empty title. We omit `relationship`,
 * `application` and `icon` - none are required by the RemoteIssueLinkRequest
 * schema (only `object` with its required `title`/`url` subfields is), and each
 * is another field a stricter site could reject. P9-1's link reader still
 * matches because the resolved URL always contains `/wiki/`.
 *
 * Throws when no absolute URL can be resolved: the schema requires
 * `object.url`, so we must not emit an invalid payload.
 */
export function buildRemoteLinkBody({ url, baseUrl = '', spaceKey, pageId, title } = {}) {
  const resolvedUrl = buildRemoteLinkUrl({ url, baseUrl, spaceKey, pageId });
  if (!resolvedUrl) {
    throw new Error('Remote link payload requires an absolute Confluence URL');
  }
  return {
    globalId: `landfall-demo-page-${pageId}`,
    object: {
      url: resolvedUrl,
      title: String(title || `Confluence page ${pageId}`),
    },
  };
}
