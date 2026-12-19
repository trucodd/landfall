// Stage 4 - build the typed execution plan from the snapshot and verdict.
//
// A plan is a data structure the app owns; the model may draft it but never
// decides what executes. Each write carries a diff, a pre-registered inverse,
// a risk tier and the ARIs that justify it. Bitbucket steps are part of the
// six-write demo plan. Forge forbids mixing Bitbucket workspace scopes with
// Jira/Confluence site scopes, so those two writes are always sent to the
// companion app. They stay DEFERRED unless an administrator has saved a
// companion connection (`bbConfigured`), in which case the saga executes them
// through the signed bridge client [S73].

// One branch name per land, shared by the create-branch step, the draft PR
// and the rollback inverse so all three refer to the same Bitbucket ref.
export const LANDFALL_BRANCH = 'feature/landfall-land';

export function pageIdFromAri(ari) {
  if (typeof ari !== 'string') return null;
  const match = ari.match(/(?:page|content)\/(\d+)/i) || ari.match(/\/(\d{4,})$/);
  return match ? match[1] : null;
}

// `bbConfigured` defaults to false so a Jira-only install keeps the two
// Bitbucket steps DEFERRED, exactly as before. The dispatcher passes true only
// when an administrator has saved a working companion connection.
//
// `bbRepo` is the repository saved in that companion connection. It is the
// last fallback for the step 5/6 `target` so an executed Bitbucket step always
// carries a readable `bitbucket:<workspace/repo>` target - the rollback stack
// uses it to identify the step. A caller-supplied `repo` (or the environment
// override) still wins.
export function buildExecutionPlan({
  bundle,
  verdict,
  issueKey,
  pageId,
  repo,
  bbConfigured = false,
  bbRepo = '',
} = {}) {
  const bitbucketReady = bbConfigured === true;
  const key = issueKey || bundle?.issueKey || null;
  const specAri = bundle?.sections?.specs?.[0]?.id || null;
  const effectivePageId = pageId || pageIdFromAri(specAri);
  const evidence = [
    ...(bundle?.sources || []).slice(0, 10),
    `verdict:${verdict?.band || 'NO_GO'}/${verdict?.score ?? 0}`,
  ];
  const repository = repo || process.env.LANDFALL_BITBUCKET_REPO || bbRepo || null;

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
      diff: { branch: LANDFALL_BRANCH },
      inverse: { type: 'delete-branch' },
      evidence,
      // Without a saved companion connection these remain ledger-only, as
      // they were before the Bitbucket bridge was wired in.
      deferred: !bitbucketReady,
      deferReason: bitbucketReady
        ? undefined
        : 'Bitbucket companion is not configured for this site',
    },
    {
      type: 'create-pr-draft',
      product: 'bitbucket',
      target: repository ? `bitbucket:${repository}` : '',
      risk: 'MEDIUM',
      diff: { title: 'Landfall: context-complete draft PR', branch: LANDFALL_BRANCH },
      // When the bridge is live the PR step only declines the PR; the
      // preceding create-branch step separately deletes the branch in LIFO
      // order. Legacy plans keep the combined inverse type.
      inverse: { type: bitbucketReady ? 'decline-pr' : 'decline-and-delete-pr' },
      evidence,
      deferred: !bitbucketReady,
      deferReason: bitbucketReady
        ? undefined
        : 'Bitbucket companion is not configured for this site',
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
