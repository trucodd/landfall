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
import { getLedger, seedSyntheticRun } from './resolvers/ledger.js';
import { assembleBundle } from './context/bundle.js';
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

// The accountId is identity data from the platform, never a caller input [S31].
function accountIdFrom(payload, context) {
  return (
    context?.principal?.accountId ||
    context?.accountId ||
    payload?.call?.context?.principal?.accountId
  );
}

function parseKvs(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function readJson(key) {
  const value = await kvs.get(key);
  return value ? parseKvs(value) : null;
}

async function loadBundleForPreflight(input, payload, context) {
  const acct = accountIdFrom(payload, context);
  const runId = input.runId || (acct ? parseKvs(await kvs.get(`lf:latestRun:${acct}`)) : null);
  if (runId) {
    const stored = await kvs.get(`lf:bundle:${runId}`);
    if (stored) return parseKvs(stored);
  }
  // No snapshot yet: assemble one. This is a storage write only, not a
  // product write, so the GET verb remains accurate [S70].
  return assembleBundle({
    accountId: accountIdFrom(payload, context),
    issueKey: input.issueKey || context?.extension?.issue?.key,
    issueAri: input.issueAri,
    runId: input.runId,
  });
}

async function requireRun(runId) {
  if (!runId) throw new Error('runId is required for this action');
  const verdict = await readJson(`lf:verdict:${runId}`);
  const bundle = await readJson(`lf:bundle:${runId}`);
  if (!verdict || !bundle) {
    throw new Error('No stored verdict and bundle for this runId; run pre-flight first');
  }
  return { verdict, bundle };
}

export async function dispatch(payload = {}, context = {}) {
  const { actionKey, input } = readAction(payload, context);

  switch (actionKey) {
    case 'assemble-context': {
      const bundle = await assembleBundle({
        accountId: accountIdFrom(payload, context),
        issueKey: input.issueKey || context?.extension?.issue?.key,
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
        issueKey: bundle.issueKey || input.issueKey || context?.extension?.issue?.key,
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
        throw new Error('No stored verdict for this runId; run preflight-check first');
      }
      const posted = await postVerdictComment({
        issueKey: stored.issueKey,
        verdict: stored.verdict,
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
      const plan = buildExecutionPlan({
        bundle,
        verdict: verdict.verdict,
        issueKey: verdict.issueKey,
        pageId: input.pageId,
        repo: input.repo,
      });
      await kvs.set(`lf:plan:${input.runId}`, JSON.stringify(plan));
      return {
        ok: true,
        action: 'get-plan',
        plan,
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
      const { verdict } = await requireRun(input.runId);
      // Stage 4 only runs after a GO or CONDITIONAL GO verdict; a NO_GO run
      // can never be approved [S73].
      if (verdict.verdict?.band === 'NO_GO') {
        throw new Error('Pre-flight verdict is NO_GO; a plan can only be approved for GO or CONDITIONAL GO');
      }
      const plan = await readJson(`lf:plan:${input.runId}`);
      if (!plan) throw new Error('No plan for this runId; call get-plan first');

      const approval = buildApproval({
        runId: input.runId,
        issueKey: verdict.issueKey,
        accountId,
        verdict: verdict.verdict,
        plan,
      });
      const signed = signApproval(approval, accountId);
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
        },
      };
    }

    // A missing or used signature is a no-op WITH an audit row (P5-1).
    case 'execute-plan': {
      // requireRun validates the run (stored verdict and bundle) before any
      // plan execution, mirroring get-plan and approve-plan.
      await requireRun(input.runId);
      const plan = await readJson(`lf:plan:${input.runId}`);
      if (!plan) throw new Error('No plan for this runId; call get-plan first');
      const result = await executePlan({
        runId: input.runId,
        plan,
        accountId: accountIdFrom(payload, context),
      });
      return { ok: result.ok, action: 'execute-plan', ...result };
    }

    case 'rollback-run': {
      const result = await executeRollback({ runId: input.runId });
      return { ok: result.ok, action: 'rollback-run', ...result };
    }
    case 'get-ledger':
      return { ok: true, action: 'get-ledger', ...(await getLedger(input)) };

    // P9-3 recovery actions. All three are UPDATE verbs, so Rovo can only
    // invoke them from an interactive, consent-bearing conversation. The
    // accountId is read from platform context, never from the input [S31].
    case 'record-decision': {
      const result = await chooseCanonical({
        issueKey: input.issueKey || context?.extension?.issue?.key,
        ari: input.ari,
        accountId: accountIdFrom(payload, context),
        runId: input.runId,
      });
      return { ok: result.ok, action: 'record-decision', ...result };
    }
    case 'apply-criteria': {
      const result = await applyCriteria({
        issueKey: input.issueKey || context?.extension?.issue?.key,
        criteria: input.criteria,
        accountId: accountIdFrom(payload, context),
        runId: input.runId,
      });
      return { ok: result.ok, action: 'apply-criteria', ...result };
    }
    case 'link-spec': {
      const result = await linkSpec({
        issueKey: input.issueKey || context?.extension?.issue?.key,
        pageId: input.pageId,
        title: input.title,
        accountId: accountIdFrom(payload, context),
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
        if (!acct) throw new Error('runId is required for export-ledger');
        const stored = parseKvs(await kvs.get(`lf:latestRun:${acct}`));
        if (!stored) throw new Error('No latest run for the account; assemble a run first');
        runId = stored;
      }
      const result = await exportLedger({ runId });
      return { ok: result.ok, action: 'export-ledger', ...result };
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


