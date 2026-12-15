// Shared dispatcher for the Landfall actions.
// All action keys route to this single function (context.moduleKey pattern).
// The manifest's function entry is: key: landfall-dispatch, handler: index.dispatch

export function dispatch(actionKey, input) {
  switch (actionKey) {
    case 'assemble-context':
      return { ok: true, action: 'assemble-context', input: input || {} };
    case 'preflight-check':
      return { ok: true, action: 'preflight-check', result: 'NO-GO' };
    case 'get-plan':
      return { ok: true, action: 'get-plan', plan: [] };
    case 'execute-plan':
      return { ok: false, action: 'execute-plan', reason: 'requires human approval' };
    case 'rollback-run':
      return { ok: false, action: 'rollback-run', reason: 'requires human approval' };
    case 'get-ledger':
      return { ok: true, action: 'get-ledger', rows: [] };
    default:
      throw new Error(`Unknown action: ${actionKey}`);
  }
}
