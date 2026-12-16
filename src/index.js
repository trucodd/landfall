// Shared dispatcher for the Landfall actions.
//
// One function module routes every action key. Forge passes two arguments to a
// function: the invocation payload and a context object. Rovo action modules
// identify themselves in `context.moduleKey`; UI Kit `invoke()` calls wrap the
// payload in `payload.call.payload`. Both shapes are handled below [S40].

import { getLedger, seedSyntheticRun } from './resolvers/ledger.js';
import { assembleBundle } from './context/bundle.js';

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

export async function dispatch(payload = {}, context = {}) {
  const { actionKey, input } = readAction(payload, context);

  switch (actionKey) {
    // Phase 3: accountId is taken from the Forge invocation context, never
    // from the action input. Model-extracted inputs are untrusted [S31].
    case 'assemble-context': {
      const accountId =
        context?.principal?.accountId ||
        context?.accountId ||
        payload?.call?.context?.principal?.accountId;
      const bundle = await assembleBundle({
        accountId,
        issueKey: input.issueKey || context?.extension?.issue?.key,
        issueAri: input.issueAri,
        runId: input.runId,
      });
      return { ok: true, action: 'assemble-context', bundle };
    }
    case 'preflight-check':
      return { ok: true, action: 'preflight-check', result: 'NO-GO' };
    case 'get-plan':
      return { ok: true, action: 'get-plan', plan: [] };
    case 'execute-plan':
      return { ok: false, action: 'execute-plan', reason: 'requires human approval' };
    case 'rollback-run':
      return { ok: false, action: 'rollback-run', reason: 'requires human approval' };
    case 'get-ledger':
      return { ok: true, action: 'get-ledger', ...(await getLedger(input)) };
    // Dev-only acceptance hook for P2-2; not exposed as a Rovo action.
    case 'seed-synthetic-run':
      return { ok: true, action: 'seed-synthetic-run', ...(await seedSyntheticRun(input)) };
    default:
      throw new Error(`Unknown action: ${actionKey}`);
  }
}
