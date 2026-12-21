// Shared dispatcher for the Landfall actions.
//
// One function module routes every action key. Forge passes two arguments to a
// function: the invocation payload and a context object. Rovo action modules
// identify themselves in `context.moduleKey`; UI Kit `invoke()` calls wrap the
// payload in `payload.call.payload`. Both shapes are handled below [S40].
//
// Separation of powers: preflight-check is GET and never writes to a product.
// Posting the verdict, approving a plan and executing it are separate,
// consent-bearing actions [S70].

import kvs from '@forge/kvs';
import {
  getLedger,
  getUndoLineage,
  seedSyntheticRun,
  getTrustSummary,
  verifyLedgerChain,
} from './resolvers/ledger.js';
import { assembleBundle } from './context/bundle.js';
import {
  accountIdFrom,
  issueKeyFrom,
  isRovoActionCall,
  missingIdentityResult,
  PreconditionError,
  preconditionResult,
} from './context/invocation.js';
import { evaluate } from './preflight/engine.js';
import { loadPreflightFacts } from './preflight/facts.js';
import { normalizePlan } from './preflight/plan.js';
import { postVerdictComment } from './preflight/comment.js';
import { buildExecutionPlan } from './exec/plan.js';
import {
  buildApproval,
  signApproval,
  loadApproval,
  saveApproval,
} from './exec/approval.js';
import { executePlan } from './exec/saga.js';
import { executeRollback } from './exec/rollback.js';
import {
  chooseCanonical,
  applyCriteria,
  linkSpec,
} from './exec/recovery.js';
import { seedDemoData, purgeDemoData } from './demo/seed.js';
import { exportLedger } from './exec/export.js';
import { draftCriteria } from './preflight/draft.js';
import {
  approvalPolicy,
  blastRadiusFacts,
  escalateFlag,
  escalationKey,
  isHalted,
  haltKey,
  resolveEffectivePolicy,
} from './exec/controls.js';
import {
  assertJiraAdmin,
  getBbConfig,
  saveBbConfig,
  clearBbConfig,
  loadBackendBbConfig,
} from './resolvers/bb-config.js';

function readAction(payload, context) {
  if (typeof payload === 'string') {
    return { actionKey: payload, input: context || {} };
  }

  const body = payload?.call?.payload || payload || {};
  const moduleKey = context?.moduleKey || payload?.context?.moduleKey || body.moduleKey;
  return {
    actionKey: body.actionKey || moduleKey || payload?.call?.functionKey,
    input: body.input || body,
  };
}

function parseKvs(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function readJson(key) {
  const value = await kvs.get(key);
  return value ? parseKvs(value) : null;
}

// Approval controls are one opt-in boolean in KVS next to the halt flag.
// Default OFF keeps REQUESTER_ONLY, so solo testers are never blocked.
async function loadApprovalControls() {
  const stored = await kvs.get(escalationKey());
  return {
    escalateHighBlastRadius: escalateFlag(stored),
    basePolicy: approvalPolicy(process.env.LANDFALL_APPROVAL_POLICY),
  };
}

// Bundle-scoped policy resolution shared by get-plan, approve-plan and
// post-verdict. Missing sections are tolerated by blastRadiusFacts().
function policyForBundle(bundle, controls) {
  const blastRadius = blastRadiusFacts(bundle);
  const policy = resolveEffectivePolicy({
    basePolicy: controls.basePolicy,
    blastRadiusTier: blastRadius.tier,
    escalateHighBlastRadius: controls.escalateHighBlastRadius,
  });
  return { blastRadius, policy };
}

async function loadBundleForPreflight(input, payload, context) {
  const acct = accountIdFrom(payload, context);
  // The issue this invocation is actually about. Jira panel calls always
  // carry it; chat/MCP calls may omit it.
  const requestedIssueKey = issueKeyFrom(input, payload, context) || null;
  const explicitRunId = input.runId || null;
  // `latestRun` is an account-wide pointer. On a fresh issue it can still
  // reference an older - possibly purged - issue, so it is only a fallback.
  const implicitLatestRunId = explicitRunId || !acct
    ? null
    : parseKvs(await kvs.get(`lf:latestRun:${acct}`));
  const runId = explicitRunId || implicitLatestRunId;
  if (runId) {
    const stored = await kvs.get(`lf:bundle:${runId}`);
    if (stored) {
      const bundle = parseKvs(stored);
      // Reuse an explicit run (the caller asked for it), or the latestRun
      // snapshot only when it belongs to the requested issue. Without this
      // guard a fresh issue would inherit another issue's bundle and post
      // its verdict there. No issue requested (chat follow-up) keeps the
      // old latestRun behaviour.
      if (!implicitLatestRunId || !requestedIssueKey || bundle?.issueKey === requestedIssueKey) {
        return bundle;
      }
    }
  }
  // No matching snapshot: assemble one. This is a storage write only, not a
  // product write, so the GET verb remains accurate [S70].
  return assembleBundle({
    accountId: acct,
    issueKey: requestedIssueKey,
    issueAri: input.issueAri,
    runId: explicitRunId,
  });
}

async function requireRun(runId) {
  if (!runId) {
    throw new PreconditionError('runId is required for this action', {
      nextAction: 'assemble-context',
    });
  }
  const verdict = await readJson(`lf:verdict:${runId}`);
  const bundle = await readJson(`lf:bundle:${runId}`);
  if (!verdict || !bundle) {
    throw new PreconditionError(
      'No stored verdict and bundle for this runId; run pre-flight first',
      { nextAction: 'preflight-check' }
    );
  }
  return { verdict, bundle };
}

const LEDGER_CHAT_CAP = 100;

async function resolveLatestRunId(input, payload, context) {
  if (input?.runId) return { runId: input.runId, source: 'input' };
  const acct = accountIdFrom(payload, context);
  if (!acct) return { runId: null, source: 'none' };
  const stored = parseKvs(await kvs.get(`lf:latestRun:${acct}`));
  return stored ? { runId: stored, source: 'latest' } : { runId: null, source: 'none' };
}

async function routeAction({ actionKey, input, payload, context }) {
  switch (actionKey) {
    case 'assemble-context': {
      const bundle = await assembleBundle({
        accountId: accountIdFrom(payload, context),
        issueKey: issueKeyFrom(input, payload, context),
        issueAri: input.issueAri,
        runId: input.runId,
      });
      const acct = accountIdFrom(payload, context);
      if (acct) await kvs.set(`lf:latestRun:${acct}`, JSON.stringify(bundle.runId));
      return { ok: true, action: 'assemble-context', bundle };
    }

    // Phase 4: pure evaluation + live reads. Store the verdict under the run
    // so the CREATE-verb action below can post it without trusting caller data.
    case 'preflight-check': {
      const bundle = await loadBundleForPreflight(input, payload, context);
      const plan = normalizePlan(input.plan || {});
      const facts = await loadPreflightFacts({
        bundle,
        issueKey: bundle.issueKey || issueKeyFrom(input, payload, context),
      });
      const verdict = evaluate({ bundle, facts, plan });
      await kvs.set(
        `lf:verdict:${bundle.runId}`,
        JSON.stringify({
          verdict,
          issueKey: bundle.issueKey || input.issueKey || null,
        })
      );
      return { ok: true, action: 'preflight-check', verdict, plan };
    }

    case 'post-verdict': {
      const stored = await readJson(`lf:verdict:${input.runId}`);
      if (!stored) {
        throw new PreconditionError('No stored verdict for this runId; run preflight-check first', {
          nextAction: 'preflight-check',
        });
      }
      // The comment gets a blast-radius note when the bundle is HIGH. It is
      // best effort: a missing bundle or owner section never blocks posting.
      const bundle = await readJson(`lf:bundle:${input.runId}`);
      const controls = await loadApprovalControls();
      const { blastRadius, policy } = policyForBundle(bundle, controls);
      const posted = await postVerdictComment({
        issueKey: stored.issueKey,
        verdict: stored.verdict,
        blastRadius: { ...blastRadius, escalated: policy.escalated },
      });
      return { ok: true, action: 'post-verdict', ...posted };
    }

    // Phase 5: build the six-write plan from the stored verdict and snapshot.
    case 'get-plan': {
      if (!input.runId) {
        const plan = normalizePlan(input.plan || {});
        return { ok: true, action: 'get-plan', plan, dryRun: [] };
      }
      const { verdict, bundle } = await requireRun(input.runId);
      // Read the saved companion settings only to decide whether steps 5 and
      // 6 are executable, and to give them a readable repository target. The
      // config (including its secret) never enters the plan or any response;
      // the bridge client loads it again when writing.
      let bbConfig = { configured: false, repo: '' };
      try {
        bbConfig = await loadBackendBbConfig();
      } catch (error) {
        // Fail closed: an unreadable setting means the companion stays off,
        // so the plan keeps the two Bitbucket steps deferred.
        bbConfig = { configured: false, repo: '' };
      }
      const bbConfigured = bbConfig.configured;
      const plan = buildExecutionPlan({
        bundle,
        verdict: verdict.verdict,
        issueKey: verdict.issueKey,
        pageId: input.pageId,
        repo: input.repo,
        bbConfigured,
        bbRepo: bbConfig.repo,
      });
      // Report the approval policy this plan would face. Default OFF keeps the
      // base policy (REQUESTER_ONLY); HIGH + the opt-in escalates to
      // INDEPENDENT. Nothing is saved or signed here.
      const controls = await loadApprovalControls();
      const { blastRadius, policy } = policyForBundle(bundle, controls);
      await kvs.set(`lf:plan:${input.runId}`, JSON.stringify(plan));
      return {
        ok: true,
        action: 'get-plan',
        plan,
        blastRadius,
        approvalPolicy: policy,
        dryRun: plan.writes.map((step) => ({
          seq: step.seq,
          type: step.type,
          target: step.target,
          diff: step.diff,
        })),
      };
    }

    // Single-use, expiring approval signed with the context accountId [S51].
    case 'approve-plan': {
      const accountId = accountIdFrom(payload, context);
      const { verdict, bundle } = await requireRun(input.runId);
      // Stage 4 only runs after a GO or CONDITIONAL GO verdict; a NO_GO run
      // can never be approved [S73].
      if (verdict.verdict?.band === 'NO_GO') {
        throw new PreconditionError(
          'Pre-flight verdict is NO_GO; a plan can only be approved for GO or CONDITIONAL GO',
          { nextAction: 'preflight-check' }
        );
      }
      const plan = await readJson(`lf:plan:${input.runId}`);
      if (!plan) {
        throw new PreconditionError('No plan for this runId; call get-plan first.', {
          nextAction: 'get-plan',
        });
      }

      // Effective policy for THIS plan: the base policy unless the operator
      // opted into escalation and the bundle's blast radius is HIGH.
      const controls = await loadApprovalControls();
      const { blastRadius, policy } = policyForBundle(bundle, controls);
      const approval = {
        ...buildApproval({
          runId: input.runId,
          issueKey: verdict.issueKey,
          accountId,
          verdict: verdict.verdict,
          plan,
        }),
        // Additive audit fields; they are outside `scope`, so they do not
        // change the single-use signature.
        blastRadius,
        escalation: policy,
      };
      let signed;
      try {
        signed = signApproval(approval, accountId, Date.now(), {
          policy: policy.effectivePolicy,
        });
      } catch (error) {
        // Approval refusals (expired, wrong user, SoD policy) stay strict, but
        // Rovo gets a typed stop instead of a raw error it could retry forever.
        throw new PreconditionError(error.message, {
          nextAction: /accountId/i.test(error.message) ? 'assemble-context' : null,
        });
      }
      await saveApproval(signed);
      return {
        ok: true,
        action: 'approve-plan',
        approval: {
          approvalId: signed.approvalId,
          state: signed.state,
          intent: signed.intent,
          scope: signed.scope,
          risk: signed.risk,
          control: signed.control,
          escalation: signed.escalation,
          blastRadius: signed.blastRadius,
        },
      };
    }

    // A missing or used signature is a no-op WITH an audit row (P5-1).
    case 'execute-plan': {
      // requireRun validates the run (stored verdict and bundle) before any
      // plan execution, mirroring get-plan and approve-plan.
      await requireRun(input.runId);
      const plan = await readJson(`lf:plan:${input.runId}`);
      if (!plan) {
        throw new PreconditionError('No plan for this runId; call get-plan first.', {
          nextAction: 'get-plan',
        });
      }
      const result = await executePlan({
        runId: input.runId,
        plan,
        accountId: accountIdFrom(payload, context),
      });
      return { ok: result.ok, action: 'execute-plan', ...result };
    }

    case 'rollback-run': {
      const resolved = await resolveLatestRunId(input, payload, context);
      if (!resolved.runId) {
        return {
          ok: false,
          action: 'rollback-run',
          error: 'No runId provided and no latest run found for this account. Run pre-flight/execute first, or pass runId explicitly.',
        };
      }
      const result = await executeRollback({ runId: resolved.runId });
      return { ok: result.ok, action: 'rollback-run', runId: resolved.runId, ...result };
    }
    case 'get-ledger': {
      const resolved = await resolveLatestRunId(input, payload, context);
      if (!resolved.runId) {
        return {
          ok: false,
          action: 'get-ledger',
          run: null,
          events: [],
          error: 'No runId provided and no latest run found for this account. Assemble context / run pre-flight first, or pass runId explicitly.',
        };
      }
      const ledger = await getLedger({ runId: resolved.runId });
      const total = (ledger.events || []).length;
      const capped = total > LEDGER_CHAT_CAP;
      const events = capped ? ledger.events.slice(0, LEDGER_CHAT_CAP) : ledger.events;
      return {
        ok: true,
        action: 'get-ledger',
        ...ledger,
        events,
        totalEvents: total,
        truncated: capped,
        cap: LEDGER_CHAT_CAP,
        runId: resolved.runId,
      };
    }

    // Read-only side-by-side undo lineage: pairs each executed step of the run
    // with its compensation event from the linked `${runId}-rb` rollback run.
    // No writes and no DDL; the -rb run may not exist yet (hasRollback false).
    case 'get-undo-lineage': {
      const resolved = await resolveLatestRunId(input, payload, context);
      if (!resolved.runId) {
        return {
          ok: false,
          action: 'get-undo-lineage',
          runId: null,
          rollbackRunId: null,
          hasRollback: false,
          totalApplied: 0,
          totalReversed: 0,
          pairs: [],
          error: 'No runId provided and no latest run found for this account.',
        };
      }
      const lineage = await getUndoLineage({ runId: resolved.runId });
      return { ok: true, action: 'get-undo-lineage', ...lineage };
    }

    // P9-9: deterministic draft criteria (GET, zero egress).
    case 'draft-criteria': {
      const resolved = await resolveLatestRunId(input, payload, context);
      let bundle = null;
      let verdict = null;
      if (resolved.runId) {
        bundle = await readJson(`lf:bundle:${resolved.runId}`);
        const storedVerdict = await readJson(`lf:verdict:${resolved.runId}`);
        verdict = storedVerdict?.verdict || storedVerdict || null;
      }
      if (!bundle) {
        // Best-effort: assemble context so chat can draft without a prior run.
        try {
          bundle = await assembleBundle({
            accountId: accountIdFrom(payload, context),
            issueKey: issueKeyFrom(input, payload, context),
            issueAri: input.issueAri,
          });
        } catch (error) {
          bundle = { issueKey: issueKeyFrom(input, payload, context) || null, sections: {} };
        }
      }
      const draft = draftCriteria({ bundle, verdict });
      return { ok: true, action: 'draft-criteria', runId: resolved.runId, ...draft };
    }

    // P9-8: kill switch controls (KVS flag; env LANDFALL_HALT also respected by saga).
    case 'halt-landfall': {
      await kvs.set(haltKey(), true);
      return { ok: true, action: 'halt-landfall', halted: true, key: haltKey() };
    }
    case 'resume-landfall': {
      await kvs.set(haltKey(), false);
      return { ok: true, action: 'resume-landfall', halted: false, key: haltKey() };
    }
    case 'get-halt-status': {
      const kvsFlag = await kvs.get(haltKey());
      const env = process.env.LANDFALL_HALT;
      const halted = isHalted(env, kvsFlag === true || kvsFlag === 'true');
      return { ok: true, action: 'get-halt-status', halted, env: env ?? null, kvs: kvsFlag ?? false };
    }

    // Opt-in approval controls. The setting is installation-wide KVS state;
    // reading it is GET, saving it is UPDATE and returns the stored value.
    case 'get-approval-controls': {
      const controls = await loadApprovalControls();
      return { ok: true, action: 'get-approval-controls', ...controls };
    }
    case 'save-approval-controls': {
      const next = escalateFlag(input.escalateHighBlastRadius);
      await kvs.set(escalationKey(), next);
      return {
        ok: true,
        action: 'save-approval-controls',
        escalateHighBlastRadius: next,
        basePolicy: approvalPolicy(process.env.LANDFALL_APPROVAL_POLICY),
      };
    }

    // Bitbucket companion settings. These three actions back the dedicated
    // jira:adminPage UI. The page is admin-only, but the dispatcher is also
    // reachable from other modules, so each action verifies ADMINISTER again
    // with a live asUser() read before touching any configuration [S31].
    case 'get-bb-config': {
      await assertJiraAdmin();
      return { ok: true, action: 'get-bb-config', config: await getBbConfig() };
    }
    case 'save-bb-config': {
      await assertJiraAdmin();
      const config = await saveBbConfig(input, accountIdFrom(payload, context));
      return { ok: true, action: 'save-bb-config', config };
    }
    case 'clear-bb-config': {
      await assertJiraAdmin();
      await clearBbConfig();
      return { ok: true, action: 'clear-bb-config', config: await getBbConfig() };
    }

    // P9-3 recovery actions. All three are UPDATE verbs, so Rovo can only
    // invoke them from an interactive, consent-bearing conversation. The
    // accountId is read from platform context, never from the input [S31].
    case 'record-decision': {
      const issueKey = issueKeyFrom(input, payload, context);
      const accountId = accountIdFrom(payload, context);
      // A Rovo call must never loop on missing platform identity. Return a
      // typed failure instead of letting chooseCanonical throw; UI Kit calls
      // keep their existing resolver behaviour.
      if (isRovoActionCall(payload, context)) {
        const failure = missingIdentityResult({
          action: 'record-decision', issueKey, accountId, payload, context,
        });
        if (failure) return failure;
      }
      const result = await chooseCanonical({
        issueKey,
        ari: input.ari,
        accountId,
        runId: input.runId,
      });
      return { ok: result.ok, action: 'record-decision', ...result };
    }
    case 'apply-criteria': {
      const issueKey = issueKeyFrom(input, payload, context);
      const accountId = accountIdFrom(payload, context);
      // Same guard as record-decision: a Rovo-shaped call with no identity is
      // reported as { ok: false, error } so the agent can explain it and stop.
      if (isRovoActionCall(payload, context)) {
        const failure = missingIdentityResult({
          action: 'apply-criteria', issueKey, accountId, payload, context,
        });
        if (failure) return failure;
      }
      const result = await applyCriteria({
        issueKey,
        criteria: input.criteria,
        accountId,
        runId: input.runId,
      });
      return { ok: result.ok, action: 'apply-criteria', ...result };
    }
    case 'link-spec': {
      const issueKey = issueKeyFrom(input, payload, context);
      const accountId = accountIdFrom(payload, context);
      if (isRovoActionCall(payload, context)) {
        const failure = missingIdentityResult({
          action: 'link-spec', issueKey, accountId, payload, context,
        });
        if (failure) return failure;
      }
      const result = await linkSpec({
        issueKey,
        pageId: input.pageId,
        title: input.title,
        accountId,
        runId: input.runId,
      });
      return { ok: result.ok, action: 'link-spec', ...result };
    }
    // P9-5: evidence export. The input runId is optional; without it the
    // latest run for the account is exported.
    case 'export-ledger': {
      let runId = input?.runId || null;
      if (!runId) {
        const acct = accountIdFrom(payload, context);
        if (!acct) {
          throw new PreconditionError('runId is required for export-ledger', {
            nextAction: 'assemble-context',
          });
        }
        const stored = parseKvs(await kvs.get(`lf:latestRun:${acct}`));
        if (!stored) {
          throw new PreconditionError('No latest run for the account; assemble a run first', {
            nextAction: 'assemble-context',
          });
        }
        runId = stored;
      }
      const result = await exportLedger({ runId });
      return { ok: result.ok, action: 'export-ledger', ...result };
    }
    // Read-only SHA-256 hash-chain integrity check for the active run's SQL
    // ledger. Pure replay: no writes, no schema change. The UI calls this
    // through the bridge to render the "Verify integrity" SectionMessage and
    // the compact per-event Hash column.
    case 'verify-ledger-integrity': {
      const resolved = await resolveLatestRunId(input, payload, context);
      if (!resolved.runId) {
        return {
          ok: false,
          action: 'verify-ledger-integrity',
          runId: null,
          verified: false,
          eventCount: 0,
          chainedCount: 0,
          legacyCount: 0,
          rootHash: null,
          firstBrokenEventId: null,
          firstBrokenIndex: null,
          reason: 'No runId provided and no latest run found for this account.',
          hashesByEventId: {},
        };
      }
      const ledger = await getLedger({ runId: resolved.runId });
      const rows = Array.isArray(ledger.events) ? ledger.events : [];
      const result = verifyLedgerChain(rows);
      return {
        ok: true,
        action: 'verify-ledger-integrity',
        runId: resolved.runId,
        verified: result.verified,
        eventCount: result.eventCount,
        chainedCount: result.chainedCount,
        legacyCount: result.legacyCount,
        rootHash: result.rootHash || null,
        firstBrokenEventId: result.firstBrokenEventId ?? null,
        firstBrokenIndex: result.firstBrokenIndex ?? null,
        reason: result.reason || null,
        hashesByEventId: result.hashesByEventId || {},
      };
    }
    // Read-only blast-radius trust summary (dev/judge hook).
    case 'get-trust-status': {
      const trust = await getTrustSummary();
      return { ok: true, action: 'get-trust-status', trust };
    }
    // Dev/judge hooks; not exposed as Rovo actions.
    case 'seed-demo-data':
      return { ok: true, action: 'seed-demo-data', ...(await seedDemoData({
        issueKey: input.issueKey || context?.extension?.issue?.key,
      })) };
    case 'purge-demo-data':
      return { ok: true, action: 'purge-demo-data', ...(await purgeDemoData()) };
    case 'seed-synthetic-run':
      return { ok: true, action: 'seed-synthetic-run', ...(await seedSyntheticRun(input)) };
    default:
      throw new Error(`Unknown action: ${actionKey}`);
  }
}

export async function dispatch(payload = {}, context = {}) {
  const { actionKey, input } = readAction(payload, context);
  try {
    return await routeAction({ actionKey, input, payload, context });
  } catch (error) {
    // Rovo/MCP gets a typed refusal (with the action that resolves it) so the
    // agent stops looping on a confirmation it cannot satisfy. UI Kit keeps
    // the original thrown error because preconditionResult returns null.
    const failure = preconditionResult(error, { action: actionKey, payload, context });
    if (failure) return failure;
    throw error;
  }
}


