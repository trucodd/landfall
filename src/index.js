import kvs from '@forge/kvs';
import { getLedger, seedSyntheticRun } from './resolvers/ledger.js';
import { assembleBundle } from './context/bundle.js';
import { evaluate } from './preflight/engine.js';
import { loadPreflightFacts } from './preflight/facts.js';
import { normalizePlan } from './preflight/plan.js';
import { postVerdictComment } from './preflight/comment.js';

function readAction(payload, context) {
  if (typeof payload === 'string') {
    return { actionKey: payload, input: context || {} };
  }

  const body = payload?.call?.payload || payload || {};
  const moduleKey = context?.moduleKey || body.moduleKey;
  return {
    actionKey: body.actionKey || moduleKey || payload?.call?.functionKey,
    input: body.input || body,
  };
}

function accountIdFrom(payload, context) {
  return (
    context?.principal?.accountId ||
    context?.accountId ||
    payload?.call?.context?.principal?.accountId
  );
}

function issueKeyFrom(input, payload, context) {
  return (
    input?.issueKey ||
    context?.extension?.issue?.key ||
    payload?.call?.context?.extension?.issue?.key ||
    context?.context?.extension?.issue?.key
  );
}

function parseKvs(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function loadBundleForPreflight(input, payload, context) {
  const issueKey = issueKeyFrom(input, payload, context);
  if (input.runId) {
    const stored = await kvs.get(`lf:bundle:${input.runId}`);
    if (stored) {
      const parsed = parseKvs(stored);
      if (parsed.issueKey || !issueKey) return parsed;
    }
  }
  return assembleBundle({
    accountId: accountIdFrom(payload, context),
    issueKey,
    issueAri: input.issueAri,
    runId: input.runId,
  });
}

export async function dispatch(payload = {}, context = {}) {
  const { actionKey, input } = readAction(payload, context);

  switch (actionKey) {
    case 'assemble-context': {
      const bundle = await assembleBundle({
        accountId: accountIdFrom(payload, context),
        issueKey: issueKeyFrom(input, payload, context),
        issueAri: input.issueAri,
        runId: input.runId,
      });
      return { ok: true, action: 'assemble-context', bundle };
    }

    case 'preflight-check': {
      const bundle = await loadBundleForPreflight(input, payload, context);
      const issueKey = bundle.issueKey || issueKeyFrom(input, payload, context);
      const plan = normalizePlan(input.plan || {});
      const facts = await loadPreflightFacts({ bundle, issueKey });
      const verdict = evaluate({ bundle, facts, plan });
      await kvs.set(
        `lf:verdict:${bundle.runId}`,
        JSON.stringify({
          verdict,
          issueKey: issueKey || null,
        })
      );
      return { ok: true, action: 'preflight-check', verdict, plan };
    }

    case 'post-verdict': {
      const stored = await kvs.get(`lf:verdict:${input.runId}`);
      if (!stored) {
        throw new Error('No stored verdict for this runId; run preflight-check first');
      }
      const { verdict, issueKey } = parseKvs(stored);
      const posted = await postVerdictComment({ issueKey, verdict });
      return { ok: true, action: 'post-verdict', ...posted };
    }

    case 'get-plan': {
      const plan = normalizePlan(input.plan || {});
      return {
        ok: true,
        action: 'get-plan',
        plan,
        dryRun: plan.writes.map((write) => ({
          seq: write.seq,
          type: write.type,
          target: write.target,
          diff: write.diff,
        })),
      };
    }

    case 'execute-plan':
      return { ok: false, action: 'execute-plan', reason: 'requires human approval' };
    case 'rollback-run':
      return { ok: false, action: 'rollback-run', reason: 'requires human approval' };
    case 'get-ledger':
      return { ok: true, action: 'get-ledger', ...(await getLedger(input)) };
    case 'seed-synthetic-run':
      return { ok: true, action: 'seed-synthetic-run', ...(await seedSyntheticRun(input)) };
    default:
      throw new Error(`Unknown action: ${actionKey}`);
  }
}
