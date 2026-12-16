// Stage 4 - build the typed execution plan from the snapshot and verdict.
//
// A plan is a data structure the app owns; the model may draft it but never
// decides what executes. Each write carries a diff, a pre-registered inverse,
// a risk tier and the ARIs that justify it. Bitbucket steps are part of the
// six-write demo plan but are marked deferred here: Forge forbids mixing
// Bitbucket workspace scopes with Jira/Confluence site scopes, so those two
// writes belong in the companion app documented in the blueprint [S73].

export function pageIdFromAri(ari) {
  if (typeof ari !== 'string') return null;
  const match = ari.match(/(?:page|content)\/(\d+)/i) || ari.match(/\/(\d{4,})$/);
  return match ? match[1] : null;
}

export function buildExecutionPlan({ bundle, verdict, issueKey, pageId, repo } = {}) {
  const key = issueKey || bundle?.issueKey || null;
  const specAri = bundle?.sections?.specs?.[0]?.id || null;
  const effectivePageId = pageId || pageIdFromAri(specAri);
  const evidence = [
    ...(bundle?.sources || []).slice(0, 10),
    `verdict:${verdict?.band || 'NO_GO'}/${verdict?.score ?? 0}`,
  ];
  const repository = repo || process.env.LANDFALL_BITBUCKET_REPO || null;

  const steps = [
    {
      type: 'update-issue-fields',
      product: 'jira',
      target: key ? `ari:cloud:jira::issue/${key}` : '',
      risk: 'LOW',
      diff: { labels: ['landfall-managed'] },
      inverse: { type: 'restore-issue-fields' },
      evidence,
    },
    {
      type: 'transition-issue',
      product: 'jira',
      target: key ? `ari:cloud:jira::issue/${key}` : '',
      risk: 'LOW',
      diff: { to: 'In Progress' },
      inverse: { type: 'revert-transition' },
      evidence,
    },
    {
      type: 'post-comment',
      product: 'jira',
      target: key ? `ari:cloud:jira::issue/${key}` : '',
      risk: 'LOW',
      diff: { summary: 'bundle summary and GO score' },
      inverse: { type: 'delete-own-comment' },
      evidence,
    },
    {
      type: 'update-page-section',
      product: 'confluence',
      target: effectivePageId ? `ari:cloud:confluence::page/${effectivePageId}` : '',
      risk: 'MEDIUM',
      diff: { section: 'Retry semantics', note: 'changelog entry appended' },
      inverse: { type: 'restore-page-version' },
      evidence,
      deferred: !effectivePageId,
      deferReason: effectivePageId ? undefined : 'No spec page id in the bundle',
    },
    {
      type: 'create-branch',
      product: 'bitbucket',
      target: repository ? `bitbucket:${repository}` : '',
      risk: 'MEDIUM',
      diff: { branch: 'feature/landfall-land' },
      inverse: { type: 'delete-branch' },
      evidence,
      deferred: true, // requires the separate Bitbucket companion app
      deferReason: 'Bitbucket workspace scopes cannot be used with site scopes in one manifest',
    },
    {
      type: 'create-pr-draft',
      product: 'bitbucket',
      target: repository ? `bitbucket:${repository}` : '',
      risk: 'MEDIUM',
      diff: { title: 'Landfall: context-complete draft PR' },
      inverse: { type: 'decline-and-delete-pr' },
      evidence,
      deferred: true,
      deferReason: 'Bitbucket workspace scopes cannot be used with site scopes in one manifest',
    },
  ];

  const writes = steps.map((step, index) => ({
    seq: index + 1,
    permitted: true, // refined by the live permission facts in pre-flight
    ...step,
  }));

  return {
    runId: bundle?.runId || null,
    issueKey: key,
    verdict: verdict?.band || null,
    writes,
    products: [...new Set(writes.map((step) => step.product))],
    summary: `Prepared ${writes.length} writes (${writes.filter((step) => step.deferred).length} deferred)`,
  };
}
