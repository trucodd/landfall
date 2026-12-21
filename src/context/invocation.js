// Invocation-shape helpers shared by every Landfall action.
//
// Forge calls a function with two arguments: the invocation `payload` and a
// `context` object. The same action can be reached from several surfaces, and
// each surface nests identity fields differently:
//
//   * Rovo agent / Rovo action / MCP calls route action context through
//     `payload.context` (for example `payload.context.accountId` and
//     `payload.context.jira.issueKey`).
//   * UI Kit `invoke()` calls wrap the action input in `payload.call.payload`
//     and put the requesting user in `payload.call.context.principal`.
//   * Different platform versions put the account on `context.accountId` or on
//     `context.principal.accountId`.
//
// These helpers read identity from the platform only. They never read an
// account id from caller input, so a model or a user cannot impersonate another
// account by crafting an action input [S31].

/**
 * Resolve the requesting account id from every invocation shape Forge uses.
 * Order: the direct context account first, then the principal, then the Rovo
 * `payload.context`, then the UI Kit `payload.call.context`.
 */
export function accountIdFrom(payload, context) {
  return (
    context?.accountId ||
    context?.principal?.accountId ||
    payload?.context?.accountId ||
    payload?.context?.principal?.accountId ||
    payload?.call?.context?.accountId ||
    payload?.call?.context?.principal?.accountId
  );
}

/**
 * Resolve the issue an action is about. An explicit input wins (the UI passes
 * the open issue), then the Rovo payload fields, then the Jira extension on
 * the platform context. Never trust an issue from anywhere else.
 */
export function issueKeyFrom(input, payload, context) {
  return (
    input?.issueKey ||
    payload?.issueKey ||
    payload?.context?.jira?.issueKey ||
    context?.extension?.issue?.key ||
    payload?.context?.extension?.issue?.key
  );
}

/**
 * True for a Rovo/MCP invocation, false for a UI Kit `invoke()` call.
 *
 * UI Kit always wraps its input in `payload.call.payload`. Rovo instead carries
 * a `payload.context` and identifies the action module in `context.moduleKey`
 * (see the dispatcher header comment).
 */
export function isRovoActionCall(payload, context) {
  if (payload?.call?.payload) return false;
  return Boolean(context?.moduleKey || payload?.context?.moduleKey || payload?.context);
}

/**
 * A precondition the caller can fix by invoking another action first (for
 * example: approve-plan needs get-plan to have stored a plan). Carrying the
 * status and next action on the error lets the dispatcher turn it into a
 * structured Rovo response without changing the UI Kit throw contract.
 */
export class PreconditionError extends Error {
  constructor(message, { status = 'PRECONDITION_FAILED', nextAction = null } = {}) {
    super(message);
    this.name = 'PreconditionError';
    this.status = status;
    this.nextAction = nextAction;
  }
}

/**
 * Convert a PreconditionError into the structured result Rovo/MCP needs.
 *
 * Returns null when the error is not a precondition or the caller is UI Kit;
 * in both cases the dispatcher rethrows the original error, so UI Kit behavior
 * is unchanged. This never decides whether a gate passes: it only shapes the
 * refusal after the gate has already refused.
 */
export function preconditionResult(error, { action, payload, context } = {}) {
  if (!(error instanceof PreconditionError)) return null;
  if (!isRovoActionCall(payload, context)) return null;
  return {
    ok: false,
    action,
    status: error.status,
    error: error.message,
    nextAction: error.nextAction,
  };
}

/**
 * Build the graceful failure a Rovo action needs when platform identity is
 * missing. Throwing makes the agent retry the same broken call in a loop; a
 * typed `{ ok: false, error }` result lets the conversation explain what is
 * missing and stop.
 *
 * Only key names are logged, never values, so a support engineer can verify the
 * invocation shape without leaking customer data. Returns null when both fields
 * are present.
 */
export function missingIdentityResult({
  action,
  issueKey,
  accountId,
  payload,
  context,
  logger = console,
} = {}) {
  const missing = [];
  if (!issueKey) missing.push('issueKey');
  if (!accountId) missing.push('accountId');
  if (missing.length === 0) return null;

  logger.warn('[landfall] Rovo action is missing platform identity', {
    action,
    missing,
    contextKeys: Object.keys(context || {}).sort(),
    payloadContextKeys: Object.keys(payload?.context || {}).sort(),
  });

  return {
    ok: false,
    action,
    error: `${action} requires ${missing.join(' and ')} from platform context`,
    missing,
  };
}
