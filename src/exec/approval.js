// Stage 4 - approval card and signature (P5-1).
//
// The spec's approval UX requires six elements - intent, actions, scope, risk,
// evidence and control - plus a grant that is scoped to this plan, single-use
// and expiring after 15 minutes [S73]. The signature is derived from the
// approving user's accountId read from Forge context, never from an action
// input [S31]. Old/denied/expired approvals can never be reused.
//
// Pure helpers below make the state machine testable without Forge. Storage
// wrappers are thin and keep the KVS key run-scoped.

import crypto from 'node:crypto';
import kvs from '@forge/kvs';
import { approvalPolicy, computePlanHash, INDEPENDENT_POLICY, sodViolation } from './controls.js';

export const APPROVAL_TTL_MS = 15 * 60 * 1000;

// Bind the signature to the user AND the approved scope, so changing the
// target list after signing invalidates the grant [S51].
function signature(approval) {
  return crypto
    .createHmac('sha256', approval.runId)
    .update(
      `${approval.approvalId}|${approval.runId}|${approval.approvedBy || approval.requestedBy}` +
      `|${JSON.stringify(approval.scope || {})}`
    )
    .digest('hex');
}

/** Build a pending approval from the verdict and plan. No signature yet. */
export function buildApproval({ runId, issueKey, accountId, verdict, plan, now = Date.now() }) {
  if (!runId || !accountId) throw new Error('runId and context accountId are required');
  const writes = plan?.writes || [];
  return {
    approvalId: `appr-${runId}`,
    runId,
    issueKey: issueKey || null,
    // Six elements the card must explain, not just an Allow button [S73].
    intent: `Land ${issueKey || 'this issue'}: ${verdict?.band || 'NO_GO'} plan`,
    actions: writes.map((step) => `${step.seq}: ${step.type} on ${step.target || 'issue'}`),
    scope: {
      runId,
      targets: writes.map((step) => step.target).filter(Boolean),
      products: plan?.products || [],
      // P9-8/10.1 TOCTOU freeze: bind the approval to the exact write set.
      // Additive field; signature() already covers scope via JSON.stringify.
      planHash: computePlanHash(writes),
    },
    risk: {
      band: verdict?.band || 'NO_GO',
      score: verdict?.score ?? 0,
      maxTier: writes.some((step) => step.risk === 'IRREVERSIBLE')
        ? 'IRREVERSIBLE'
        : 'MEDIUM',
    },
    evidence: writes.flatMap((step) => step.evidence || []),
    control: {
      singleUse: true,
      expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(),
      usesRemaining: 1,
    },
    state: 'pending',
    requestedBy: accountId,
    createdAt: new Date(now).toISOString(),
    signature: null,
  };
}

/** Sign a pending approval for one authenticated user. */
export function signApproval(approval, accountId, now = Date.now(), options = {}) {
  if (!approval || approval.state !== 'pending') {
    throw new Error('Approval is not pending');
  }
  const policy = approvalPolicy(options.policy || process.env.LANDFALL_APPROVAL_POLICY);
  if (!accountId) {
    throw new Error('A context accountId is required to approve this plan');
  }
  // Default REQUESTER_ONLY keeps solo tester/judge flows working.
  // INDEPENDENT is an explicit opt-in hard block against self-approval.
  if (policy === INDEPENDENT_POLICY) {
    if (approval.requestedBy === accountId) {
      throw new Error('Independent approval required: requester cannot approve this plan');
    }
  } else if (approval.requestedBy !== accountId) {
    throw new Error('Only the requesting user can approve this plan');
  }
  if (now >= Date.parse(approval.control.expiresAt)) {
    throw new Error('Approval has expired');
  }
  const signed = {
    ...approval,
    state: 'approved',
    approvedBy: accountId,
    approvedAt: new Date(now).toISOString(),
    policy,
    selfApproval: sodViolation({ requestedBy: approval.requestedBy, approvedBy: accountId }),
  };
  return {
    ...signed,
    signature: signature(signed),
  };
}

/** Verify a stored signature before any write primitive can run. */
export function isApprovalValid(approval, accountId, now = Date.now()) {
  return Boolean(
    approval &&
    approval.state === 'approved' &&
    approval.approvedBy === accountId &&
    approval.control?.usesRemaining > 0 &&
    now < Date.parse(approval.control.expiresAt) &&
    approval.signature === signature(approval)
  );
}

/** Mark an approval consumed so it cannot authorise a second execution. */
export function consumeApproval(approval) {
  return {
    ...approval,
    state: 'used',
    control: { ...approval.control, usesRemaining: 0 },
  };
}

export function approvalKey(runId) {
  return `lf:approval:${runId}`;
}

export async function loadApproval(runId) {
  const value = await kvs.get(approvalKey(runId));
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export async function saveApproval(approval) {
  await kvs.set(approvalKey(approval.runId), JSON.stringify(approval));
  return approval;
}
