// Stage 3 - structured verdict comment on the Jira issue [S73].
//
// A NO-GO is an escalation, not a dead end. The comment is ADF (Atlassian
// Document Format) so findings render as a real list in Jira, and each item
// names its typed recovery action. Posting is idempotent per run/band/score:
// re-running pre-flight cannot spam the issue with duplicate verdicts.
//
// Comments are product writes, so this runs AFTER the read-only engine, from
// the preflight-check resolver using asUser() and the existing write:jira-work
// scope. No issue content or user data is logged.

import kvs from '@forge/kvs';
import { asUser, route } from '@forge/api';

function text(value) {
  const content = String(value ?? '');
  return content ? { type: 'text', text: content } : null;
}

function richText(value) {
  const node = text(value);
  return node ? [node] : [];
}

// In ADF, `strong` is a MARK on a text node, not a content node. Using a
// `{ type: 'strong' }` node makes Jira reject the whole comment as INVALID_INPUT.
function strong(value) {
  const node = text(value);
  return node ? { ...node, marks: [{ type: 'strong' }] } : null;
}

function findingItem(finding) {
  const label = strong(`${finding.check} (${finding.severity})`);
  const parts = label ? [label] : [];
  if (finding.summary) parts.push(...richText(`: ${finding.summary}`));
  if (finding.evidence?.length) {
    parts.push(...richText(`. Evidence: ${finding.evidence.join(', ')}`));
  }
  if (finding.recovery?.kind) {
    parts.push(...richText(`. Recovery: ${finding.recovery.kind}`));
  }
  return { type: 'listItem', content: [{ type: 'paragraph', content: parts }] };
}

/**
 * One-paragraph blast-radius note for a HIGH-radius bundle. Mentions the
 * affected spec/blocker counts (and owners only when they are known). Every
 * lookup is guarded, so a bundle without owners never crashes the comment.
 */
function blastRadiusNote(blastRadius) {
  const owners = Number(blastRadius?.owners) || 0;
  const clauses = [
    `${Number(blastRadius?.specs) || 0} shared spec(s)`,
    `${Number(blastRadius?.blockers) || 0} linked ticket(s)`,
  ];
  if (owners > 0) clauses.push(`${owners} owner(s)`);
  const tail = blastRadius?.escalated
    ? 'Independent approval is enforced (auto-escalated).'
    : 'Consider independent approval.';
  return `Blast radius: HIGH - ${clauses.join(', ')} in scope. ${tail}`;
}

/** Build the ADF document the engine's verdict produces. Pure and testable. */
export function buildVerdictDocument(verdict, { blastRadius = null } = {}) {
  const actions = [...new Set(
    verdict.findings
      .map((item) => item.recovery?.kind)
      .filter(Boolean)
  )];

  const content = [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: richText(`Landfall pre-flight: ${verdict.band} (${verdict.score}/100)`),
    },
    {
      type: 'paragraph',
      content: richText(
        'Deterministic policy result computed in code. Pre-flight made no product writes. ' +
        `Plan approved: ${verdict.planApproved ? 'yes' : 'no'}.`
      ),
    },
  ];

  if (verdict.findings.length > 0) {
    content.push({ type: 'bulletList', content: verdict.findings.map(findingItem) });
  }

  // Only a HIGH blast radius gets a note; MEDIUM/LOW stay silent.
  if (String(blastRadius?.tier || '').toUpperCase() === 'HIGH') {
    content.push({ type: 'paragraph', content: richText(blastRadiusNote(blastRadius)) });
  }

  content.push({
    type: 'paragraph',
    content: richText(
      actions.length > 0
        ? `Typed recovery actions: ${actions.join(', ')}.`
        : 'No recovery action is required for this verdict.'
    ),
  });

  return { version: 1, type: 'doc', content };
}

/**
 * Post the verdict to the issue once per run/band/score.
 * Returns { posted, replayed, commentId } so the UI can show whether the
 * comment is new or was already present.
 */
export async function postVerdictComment({ issueKey, verdict, blastRadius = null } = {}) {
  if (!issueKey) return { posted: false, reason: 'No issue key available' };

  const key = `lf:verdict-comment:${verdict.runId || 'none'}:${verdict.band}:${verdict.score}`;
  const cached = await kvs.get(key);
  if (cached) {
    return { ...(typeof cached === 'string' ? JSON.parse(cached) : cached), posted: false, replayed: true };
  }

  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/comment`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: buildVerdictDocument(verdict, { blastRadius }) }),
    }
  );

  if (!response.ok) {
    const detail = typeof response.text === 'function' ? await response.text() : '';
    throw new Error(`Verdict comment failed (${response.status}): ${String(detail).slice(0, 200)}`);
  }

  const body = await response.json();
  const outcome = {
    posted: true,
    replayed: false,
    commentId: body.id || null,
    band: verdict.band,
    score: verdict.score,
  };
  await kvs.set(key, JSON.stringify(outcome));
  return outcome;
}
