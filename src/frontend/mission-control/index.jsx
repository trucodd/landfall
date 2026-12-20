// Landfall Mission Control — the Jira issue panel UI.
//
// This file is deliberately FRONTEND ONLY. Every button still calls the same
// `landfall-dispatch` actions it always did; no resolver, manifest, scope or
// schema changes are involved in this redesign.
//
// The previous layout was one very long vertical stack: every section had a
// heading, then a full-width column of grey buttons. It worked, but it read
// like a form rather than a product. This version keeps every action and every
// piece of data, but reorganises them the way a flagship Atlassian app would:
//
//   1. A compact header card: product name + a single status lozenge on the
//      left, the two primary actions on the right.
//   2. A tab bar (Safety check / Preview & approve / Timeline & Undo /
//      Admin & Demo) so only one job is on screen at a time.
//   3. Dense, two-column tables with lozenges instead of paragraphs of text.
//   4. Action buttons in horizontal ButtonGroups/Inlines instead of full-width
//      stacked blocks.
//   5. Admin tools in two clearly separated, bordered cards.
//
// Only UI Kit components from @forge/react are used, per platform rules.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  EmptyState,
  Heading,
  Icon,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Toggle,
  xcss,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
// Shared busy-aware action button, so every surface spins and gates the same way.
import { ActionButton, actionButtonElement } from '../shared/action-button';

// Deterministic ids used by the ledger self-test button in the Admin tab.
const SELFTEST_RUN_ID = 'lfl-synthetic-1';
const SELFTEST_ISSUE_ARI = 'ari:cloud:jira::issue/DEMO-1';

// ---------------------------------------------------------------------------
// Card styling.
//
// UI Kit Box exposes `xcss` for the small, safe subset of CSS it supports.
// Using design tokens (rather than raw hex values) keeps the cards consistent
// with the surrounding Jira surface in both light and dark themes.
// ---------------------------------------------------------------------------
const headerCardXcss = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: '1px',
  borderRadius: '8px',
  padding: 'space.200',
  backgroundColor: 'color.background.neutral.subtle',
});

const sectionCardXcss = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: '1px',
  borderRadius: '8px',
  padding: 'space.200',
});

// Compact outcome card from the latest reference designs: a bordered row with
// a green check, a bold label, a short lozenge, a grey detail line and an
// optional right-aligned action. It replaces full green SectionMessage banners
// for *successful* outcomes; error/warning banners keep their colour.
const summaryCardXcss = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: '1px',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

// ---------------------------------------------------------------------------
// Pure presentation helpers. These never mutate data and never call APIs.
// ---------------------------------------------------------------------------

// Extract a numeric Confluence page id from an ARI so we can show a friendly
// "page 12345" label instead of a long opaque identifier.
function pageIdFromAri(ari) {
  const match = String(ari || '').match(/ari:cloud:confluence::page\/(\d+)/);
  return match ? match[1] : null;
}

function firstEvidence(ariList) {
  return Array.isArray(ariList) && ariList.length > 0 ? String(ariList[0]) : null;
}

// Render unknown values consistently. A diff can be an object, so stringify it
// rather than letting React throw on an invalid child.
function asText(value) {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

// Small pluralisation helper so "STOP — 1 checks failed" never appears.
function countNoun(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// Ledger timestamps are ISO strings; the compact tables only need the clock
// part (HH:MM:SS). Anything unparseable is shown verbatim rather than dropped.
function shortTime(value) {
  const match = String(value || '').match(/(\d{2}:\d{2}:\d{2})/);
  return match ? match[1] : (value || '-');
}

// DynamicTable helpers: a row is a key plus an array of cells.
function cell(key, content) {
  return { key, content };
}

function row(key, cells) {
  return { key, cells };
}

// The policy engine uses stable machine codes. Translate the common ones into
// short, human phrases for the "Check" column, and prettify any unknown code
// (e.g. MISSING_SPEC -> "Missing spec") so a new engine check still reads well.
const CHECK_LABELS = {
  DEPENDENCY: 'Blocked by open ticket',
  SPEC_MISSING: 'No linked spec',
  SPEC_CONFLICT: 'Two docs disagree',
  ACCEPTANCE_CRITERIA: 'Missing acceptance criteria',
  PERMISSION: 'Jira write permission unverified',
  BUDGET: 'Plan exceeds safe budget',
  RISK: 'Irreversible operation blocked',
  DATA_POLICY: 'Content blocked by policy',
  BUNDLE_LOSS: 'Context could not be verified',
  SPEC_STALE: 'Spec is stale',
  DUPLICATE: 'Overlapping work detected',
  UNVERIFIED: 'Context partially unverified',
  SELF_APPROVAL: 'Self-approval recorded',
  RUBBER_STAMP: 'Fast approval recorded',
  CANONICAL_SOURCE: 'Canonical source recorded',
  TWG_ERROR: 'Context unavailable',
  EMPTY_BUNDLE: 'No linked context found',
};

function checkLabel(check) {
  if (CHECK_LABELS[check]) return CHECK_LABELS[check];
  return String(check || 'Check')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^./, (character) => character.toUpperCase());
}

// Friendly labels for the plan's typed write codes in the preview table.
// These must match the `type` strings produced by buildExecutionPlan in
// src/exec/plan.js (kebab-case), otherwise every row falls back to a
// mechanically prettified code such as "Update-issue-fields".
const WRITE_LABELS = {
  'update-issue-fields': 'Labels',
  'transition-issue': 'Status',
  'post-comment': 'Jira comment',
  'update-page-section': "Confluence 'Retry semantics'",
  'create-branch': 'Bitbucket branch',
  'create-pr-draft': 'Bitbucket PR draft',
};

function writeLabel(type) {
  if (WRITE_LABELS[type]) return WRITE_LABELS[type];
  return String(type || 'Change')
    .replace(/[_-]/g, ' ')
    .replace(/^./, (character) => character.toUpperCase());
}

// The backend stores each write's diff as a small object (for example
// `{ labels: ['landfall-managed'] }`). Showing the raw JSON in a green lozenge
// looks like an error to a user, so translate the known shapes into the same
// readable "what changes" language used by the approval preview. Unknown
// shapes still fall back to the stringified value so nothing is hidden.
function describeDiff(diff) {
  if (diff === null || diff === undefined) return '-';
  if (typeof diff === 'string') return diff;
  if (typeof diff === 'object' && !Array.isArray(diff)) {
    if (Array.isArray(diff.labels)) return `+ ${diff.labels.join(', ')}`;
    if (diff.to !== undefined) return `→ ${asText(diff.to)}`;
    if (diff.summary !== undefined) return `+ ${asText(diff.summary)}`;
    if (diff.section !== undefined) return `+1 changelog line in ${asText(diff.section)}`;
    if (diff.branch !== undefined) return `+ ${asText(diff.branch)}`;
    if (diff.title !== undefined) return `+ ${asText(diff.title)}`;
  }
  return asText(diff);
}

// Ledger outcomes are short uppercase tokens; map them to lozenge colours.
function outcomeAppearance(outcome) {
  const value = String(outcome || '').toUpperCase();
  if (value === 'OK' || value === 'SUCCESS') return 'success';
  if (value === 'NO_OP' || value === 'DEFERRED') return 'moved';
  if (value === 'ERROR' || value === 'FAILED') return 'removed';
  return 'default';
}

// Blast radius summary for a context bundle. It is a read-only summary of
// how much the bundle's context covers: blockers (open tickets), specs
// (shared docs) and goals. The tier drives the lozenge colour so the summary
// is scannable at a glance.
function blastRadiusInfo(bundle) {
  const blockers = (bundle?.sections?.blockers || []).length;
  const specs = (bundle?.sections?.specs || []).length;
  const goals = (bundle?.sections?.goals || []).length;
  const total = blockers + specs + goals;
  // HIGH when at least four combined items or any goal exists.
  const tier = total >= 4 || goals > 0 ? 'HIGH' : total >= 2 ? 'MEDIUM' : 'LOW';
  const clauses = [];
  if (blockers > 0) clauses.push(`${blockers} linked ticket${blockers === 1 ? '' : 's'}`);
  if (specs > 0) clauses.push(`${specs} shared spec${specs === 1 ? '' : 's'}`);
  if (goals > 0) clauses.push(`${goals} goal${goals === 1 ? '' : 's'}`);
  const text = total > 0 ? clauses.join(' · ') : 'Isolated ticket';
  const appearance = tier === 'HIGH' ? 'removed' : tier === 'MEDIUM' ? 'moved' : 'success';
  return { tier, text, appearance };
}

// Plain-English caption for the trust level summary.
function trustCaption(trust) {
  if (!trust) return 'Trust unknown';
  if (trust.level === 'SHADOW') return 'Shadow Mode (0 completed runs)';
  if (trust.level === 'SUPERVISED') {
    return `Supervised (${trust.completed} completed, ${trust.rollbacks} rollbacks)`;
  }
  return 'Eligible for Guided Autonomy (5+ clean runs, 0 rollbacks)';
}

// Map feedback kinds to the four SectionMessage appearances: neutral info,
// green success, amber warning and red error. SectionMessage is the UI Kit
// component that renders the coloured strip (icon plus tinted background), and
// it handles dark mode and screen-reader labelling for us.
const FEEDBACK_APPEARANCE = {
  info: 'information',
  success: 'success',
  warning: 'warning',
  error: 'error',
};

// The shared header feedback strip. Every tab reports through the same status
// state, so a single strip at the top replaces the quiet line that used to sit
// at the bottom of the panel. While an action is in flight a small Spinner is
// shown inside the strip, so the busy state is visible from every tab.
function FeedbackStrip({ kind, text, isBusy }) {
  return (
    <SectionMessage appearance={FEEDBACK_APPEARANCE[kind] || 'information'}>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {isBusy && <Spinner size="small" label="Action in progress" />}
        <Text>{text}</Text>
      </Inline>
    </SectionMessage>
  );
}

// One successful outcome, rendered in the reference design's card language
// instead of a full green banner. `tag` is the short green lozenge (APPLIED,
// REVERSED, VERIFIED · 22/22, EXPORTED...), `detail` the grey supporting line
// and `action` an optional link on the right.
function SummaryCard({ label, tag, detail, action }) {
  return (
    <Box xcss={summaryCardXcss}>
      <Inline space="space.100" alignBlock="center" spread shouldWrap>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Icon glyph="success" label="" color="color.icon.success" />
          <Strong>{label}</Strong>
          {tag && <Lozenge appearance="success">{tag}</Lozenge>}
          {detail && (
            <Text size="small" color="color.text.subtle">{detail}</Text>
          )}
        </Inline>
        {action}
      </Inline>
    </Box>
  );
}



export function MissionControl() {
  const productContext = useProductContext();
  const issueKey = productContext?.extension?.issue?.key || null;

  // --- State: all pre-existing values are kept exactly as before. ----------
  // Feedback shown in the shared header strip. `kind` picks the strip colour:
  // info (neutral), success (green), warning (amber) or error (red).
  const [status, setStatusState] = useState({ kind: 'info', text: 'Ready.' });
  // Existing call sites keep their one-line style: a message alone is neutral
  // info, and an optional second argument colours it.
  const setStatus = (text, kind = 'info') => setStatusState({ kind, text });
  // Which action is in flight, or null when idle. One value keeps the whole
  // panel in one of two modes: everything enabled, or exactly one action
  // spinning while every other action is disabled.
  const [busyAction, setBusyAction] = useState(null);
  const [bundle, setBundle] = useState(null);
  // True when an action changed something the bundle snapshot was built from
  // (a recorded canonical source, edited criteria, a linked spec). Kept
  // separate from `bundle` so the existing summary stays on screen, while the
  // next "Run safety check" knows to assemble fresh context first.
  const [bundleStale, setBundleStale] = useState(false);
  const [verdict, setVerdict] = useState(null);
  const [posted, setPosted] = useState(null);
  const [plan, setPlan] = useState(null);
  const [approval, setApproval] = useState(null);
  const [execution, setExecution] = useState(null);
  const [rollback, setRollback] = useState(null);
  const [ledger, setLedger] = useState(null);
  const [exportResult, setExportResult] = useState(null);
  const [halted, setHalted] = useState(null);
  // Result of the read-only SHA-256 hash-chain verification. Null until the
  // user presses "Verify integrity"; when set it also unlocks the Hash column
  // on the existing ledger table.
  const [integrity, setIntegrity] = useState(null);
  // Side-by-side apply/undo pairs for the current run (get-undo-lineage).
  const [undoLineage, setUndoLineage] = useState(null);
  // Opt-in approval controls. OFF is the safe default: REQUESTER_ONLY stays
  // in force so a solo tester can approve their own plan.
  const [approvalControls, setApprovalControls] = useState({
    escalateHighBlastRadius: false,
    basePolicy: 'REQUESTER_ONLY',
  });
  // --- New, view-only state for the flagship layout. -----------------------
  // Which tab is visible. Controlled so an action can reveal its own result.
  const [selectedTab, setSelectedTab] = useState(0);
  // The two "show technical details" disclosures keep the main view clean.
  const [showTechnical, setShowTechnical] = useState(false);
  const [showRawLedger, setShowRawLedger] = useState(false);
  // Blast-radius trust summary (read-only resolver action).
  const [trust, setTrust] = useState(null);

  const runId = plan?.runId || verdict?.runId || bundle?.runId || null;

  // True while any action runs; drives the header spinner and button gating.
  const isBusy = busyAction !== null;
  // The hash-chain check keeps its own name because the integrity banner reads
  // better that way, but it is just one more busy action id.
  const verifying = busyAction === 'verify';

  // Run one async action at a time. The action id decides which button shows
  // the native LoadingButton spinner; every other action is disabled until it
  // settles, whether it succeeds or throws.
  const runAction = async (actionId, action) => {
    if (busyAction !== null) return;
    setBusyAction(actionId);
    try {
      await action();
    } finally {
      setBusyAction(null);
    }
  };

  // Read the stored approval controls once when the panel opens. A failure
  // keeps the OFF defaults instead of blocking the panel.
  const loadApprovalControls = async () => {
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'get-approval-controls',
        input: {},
      });
      setApprovalControls({
        escalateHighBlastRadius: Boolean(result?.escalateHighBlastRadius),
        basePolicy: result?.basePolicy || 'REQUESTER_ONLY',
      });
    } catch (error) {
      console.error('Landfall approval controls load failed:', error.message);
    }
  };

  useEffect(() => {
    loadApprovalControls();
  }, []);

  // --- Action handlers (unchanged behaviour). ------------------------------
  const runLedgerSelfTest = async () => {
    setStatus('Running ledger self-test...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'seed-synthetic-run',
        input: { runId: SELFTEST_RUN_ID, issueAri: SELFTEST_ISSUE_ARI },
      });
      console.log('Landfall ledger self-test:', result);
      setStatus(`Self-test OK: ${JSON.stringify(result)}`, 'success');
    } catch (error) {
      console.error('Landfall ledger self-test failed:', error.message);
      setStatus(`Self-test error: ${error.message}`, 'error');
    }
  };

  const assembleContext = async () => {
    setStatus('Assembling context bundle...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'assemble-context',
        input: { issueKey },
      });
      setBundle(result.bundle);
      setBundleStale(false);
      setStatus(`Bundle captured for run ${result.bundle.runId}.`, 'success');
    } catch (error) {
      console.error('Landfall context assembly failed:', error.message);
      setStatus(`Assembly error: ${error.message}`, 'error');
    }
  };

  const runPreflight = async () => {
    setStatus('Running deterministic pre-flight...');
    try {
      // A freshly opened issue panel has no bundle yet, while the account's
      // `latestRun` pointer may still reference an older - possibly purged -
      // issue. preflight-check would silently reuse that snapshot and post
      // its verdict to the wrong issue (404: Issue does not exist). So if the
      // loaded bundle is missing, stale, or belongs to a different issue,
      // capture context for THIS issue first.
      let activeBundle = bundle;
      if (!activeBundle || bundleStale || (issueKey && activeBundle.issueKey !== issueKey)) {
        setStatus(`Capturing context for ${issueKey || 'this issue'} before pre-flight...`);
        const assembled = await invoke('landfall-dispatch', {
          actionKey: 'assemble-context',
          input: { issueKey },
        });
        activeBundle = assembled.bundle;
        setBundle(activeBundle);
        setBundleStale(false);
      }
      const result = await invoke('landfall-dispatch', {
        actionKey: 'preflight-check',
        input: activeBundle ? { runId: activeBundle.runId, issueKey } : { issueKey },
      });
      setVerdict(result.verdict);

      const comment = await invoke('landfall-dispatch', {
        actionKey: 'post-verdict',
        input: { runId: result.verdict.runId },
      });
      setPosted(comment);

      const drafted = await invoke('landfall-dispatch', {
        actionKey: 'get-plan',
        input: { runId: result.verdict.runId },
      });
      setPlan(drafted.plan);
      setApproval(null);
      // A fresh verdict drafts a new plan and resets the approval, so every
      // execution-scoped result from the previous plan is stale. Clearing them
      // also re-arms "Apply", which is gated on !execution?.ok and on the
      // signed approval.
      setExecution(null);
      setRollback(null);
      setExportResult(null);
      // Reveal the findings in the Safety check tab after the header action.
      setSelectedTab(0);
      setStatus(
        `Pre-flight ${result.verdict.band} (${result.verdict.score}/100); ` +
        `comment ${comment.posted ? 'posted' : comment.replayed ? 'already present' : 'not posted'}; ` +
        `${drafted.plan.writes.length} writes planned.`,
        // Red for NO_GO, amber for CONDITIONAL GO, green for GO: the strip
        // colour matches the verdict banner the run reveals.
        result.verdict.band === 'GO'
          ? 'success'
          : result.verdict.band === 'CONDITIONAL_GO' ? 'warning' : 'error'
      );
    } catch (error) {
      console.error('Landfall pre-flight failed:', error.message);
      setStatus(`Pre-flight error: ${error.message}`, 'error');
    }
  };

  const approvePlan = async () => {
    setStatus('Signing single-use approval...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'approve-plan',
        input: { runId },
      });
      setApproval(result.approval);
      // A newly signed approval re-arms "Apply", so results from the previous
      // approval must not linger and keep the button disabled.
      setExecution(null);
      setRollback(null);
      setExportResult(null);
      setStatus(`Approval ${result.approval.state}; expires ${result.approval.control.expiresAt}.`, 'success');
    } catch (error) {
      console.error('Landfall approval failed:', error.message);
      setStatus(`Approval error: ${error.message}`, 'error');
    }
  };

  const executePlan = async () => {
    setStatus('Executing approved plan...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'execute-plan',
        input: { runId },
      });
      setExecution(result);
      const reason = result.reason ? ` (${result.reason})` : '';
      setStatus(`Execution ${result.state}${result.failedStep ? ` at ${result.failedStep}` : ''}${reason}: ${(result.results || []).map((step) => step.state).join(', ')}.`, result.ok ? 'success' : 'warning');
    } catch (error) {
      console.error('Landfall execution failed:', error.message);
      setStatus(`Execution error: ${error.message}`, 'error');
    }
  };

  // Load the side-by-side apply/undo pairs. Called by the button and right
  // after a rollback completes; quiet mode keeps the rollback status line.
  const loadUndoLineage = async (targetRunId = runId, { quiet = false } = {}) => {
    if (!targetRunId) {
      if (!quiet) setStatus('No run id yet; run pre-flight first.', 'warning');
      return;
    }
    if (!quiet) setStatus(`Loading undo lineage for ${targetRunId}...`);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'get-undo-lineage',
        input: { runId: targetRunId },
      });
      // Stamp the run this snapshot belongs to, so a later run switch can
      // never show (or gate Undo on) another run's lineage.
      setUndoLineage({ ...result, sourceRunId: targetRunId });
      if (!quiet) {
        setStatus(result?.hasRollback
          ? `Undo lineage: ${result.totalReversed}/${result.totalApplied} change(s) reversed.`
          : 'Undo lineage loaded; no rollback run yet.', result?.hasRollback ? 'success' : 'info');
      }
      setSelectedTab(2);
    } catch (error) {
      console.error('Landfall undo lineage load failed:', error);
      if (!quiet) setStatus(`Undo lineage error: ${error?.message || String(error)}`, 'error');
    }
  };

  const runRollback = async () => {
    setStatus('Executing rollback run...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'rollback-run',
        input: { runId },
      });
      // rollback-run returns the NEW rollback run's id in `runId`, so keep the
      // run that was actually undone alongside it for the render guard.
      setRollback({ ...result, sourceRunId: runId });
      setStatus(`Rollback run ${result.runId}: reversed ${result.reversed} write(s).`, 'success');
      // Refresh the lineage viewer immediately with the new rollback rows.
      await loadUndoLineage(runId, { quiet: true });
      // The rollback also appends ROLLED_BACK rows to the ORIGINAL run's
      // ledger (the compensation detail lives in the separate `${runId}-rb`
      // run). Reload the timeline so it never keeps showing a pre-rollback
      // snapshot until the user clicks "View ledger" again.
      try {
        const fresh = await invoke('landfall-dispatch', {
          actionKey: 'get-ledger',
          input: { runId },
        });
        setLedger(fresh);
      } catch (error) {
        // Non-fatal: the rollback banner above is the authoritative result.
        console.error('Landfall ledger refresh after rollback failed:', error.message);
      }
    } catch (error) {
      console.error('Landfall rollback failed:', error.message);
      setStatus(`Rollback error: ${error.message}`, 'error');
    }
  };

  const seedDemoData = async () => {
    setStatus('Seeding demo data...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'seed-demo-data',
        input: { issueKey },
      });
      console.log('Landfall demo seed:', result);
      setStatus(result.seeded
        ? `Seeded ${result.issues?.length || 0} issue(s), ${result.pages?.length || 0} page(s) and ${result.linksCreated ?? (result.links || []).filter((link) => link.ok).length} remote link(s); main issue ${result.issues?.[0]?.key || '(created)'}.${result.partial ? ` Errors: ${(result.errors || []).join('; ')}` : ''}`
        : `Seed: ${result.reason || 'no change'}.`, result.seeded ? 'success' : 'info');
    } catch (error) {
      console.error('Landfall demo seed failed:', error.message);
      setStatus(`Seed error: ${error.message}`, 'error');
    }
  };

  const purgeDemoData = async () => {
    setStatus('Purging demo data...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'purge-demo-data',
        input: {},
      });
      console.log('Landfall demo purge:', result);
      setStatus(result.purged
        ? `Purged ${result.removed || 0} issue(s), removed ${(result.results?.links || []).filter((link) => link.ok).length} remote link(s) and noted ${result.pagesNoted || 0} page(s).`
        : `Purge: ${result.reason || `${result.remaining || 0} remaining`}.`, result.purged ? 'success' : 'info');
    } catch (error) {
      console.error('Landfall demo purge failed:', error.message);
      setStatus(`Purge error: ${error.message}`, 'error');
    }
  };

  const viewLedger = async () => {
    if (!runId) {
      setStatus('No run id yet; run pre-flight first.', 'warning');
      return;
    }
    setStatus(`Loading ledger for ${runId}...`);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'get-ledger',
        input: { runId },
      });
      console.log('Landfall get-ledger result:', result);
      setLedger(result);
      const count = Array.isArray(result?.events) ? result.events.length : 0;
      const runState = result?.run?.state || 'no-run-row';
      setStatus(`Ledger loaded for ${runId}: ${count} event(s), run state ${runState}.`, 'success');
      // Show the timeline that the user just asked to load.
      setSelectedTab(2);
    } catch (error) {
      console.error('Landfall ledger load failed:', error);
      const message = error?.message || String(error);
      setStatus(`Ledger error for ${runId}: ${message}`, 'error');
    }
  };

  const exportEvidence = async () => {
    if (!runId) {
      setStatus('No run id yet; run pre-flight first.', 'warning');
      return;
    }
    setStatus(`Exporting evidence for ${runId}...`);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'export-ledger',
        input: { runId },
      });
      console.log('Landfall export-ledger result:', result);
      setExportResult(result);
      if (!result?.ok) {
        setStatus(`Export failed for ${runId}: ${result?.detail || result?.error || 'unknown error'}.`, 'error');
        return;
      }
      // The full detail already appears in the timeline's SectionMessage;
      // keep the quiet status line short so the same sentence is not repeated.
      setStatus(result.replayed
        ? `Evidence export replayed for ${runId}.`
        : `Evidence export completed for ${runId}.`, 'success');
    } catch (error) {
      console.error('Landfall evidence export failed:', error);
      const message = error?.message || String(error);
      setStatus(`Export error for ${runId}: ${message}`, 'error');
    }
  };

  // Read-only hash-chain verification. The dispatcher replays the run's SQL
  // ledger rows and returns the root hash plus a per-event truncated hash map;
  // nothing is written and no schema is touched.
  const verifyIntegrity = async () => {
    if (!runId) {
      setStatus('No run id yet; run pre-flight first.', 'warning');
      return;
    }
    setStatus(`Verifying ledger integrity for ${runId}...`);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'verify-ledger-integrity',
        input: { runId },
      });
      setIntegrity(result);
      setStatus(result?.verified
        ? `Ledger integrity verified for ${runId} (root ${String(result?.rootHash || '').slice(0, 12)}…).`
        : `Ledger integrity check failed for ${runId}.`, result?.verified ? 'success' : 'error');
      // Refresh the timeline view so it matches the rows just verified; this
      // also clears the "new events recorded" banner right after re-verify.
      try {
        const fresh = await invoke('landfall-dispatch', { actionKey: 'get-ledger', input: { runId } });
        setLedger(fresh);
      } catch (error) {
        // Non-fatal: the verification result above is authoritative.
      }
    } catch (error) {
      // Surface a failed invoke as a broken result so the error banner still
      // renders instead of leaving the previous (possibly green) state up.
      setIntegrity({
        verified: false,
        firstBrokenEventId: 'unknown',
        reason: error?.message || String(error),
        eventCount: 0,
        hashesByEventId: {},
      });
      setStatus(`Integrity error for ${runId}: ${error?.message || String(error)}`, 'error');
    }
  };

  const refreshHaltStatus = async () => {
    try {
      const result = await invoke('landfall-dispatch', { actionKey: 'get-halt-status', input: {} });
      setHalted(Boolean(result?.halted));
      setStatus(result?.halted ? 'Kill switch is ON (executions halted).' : 'Kill switch is OFF.', result?.halted ? 'warning' : 'success');
    } catch (error) {
      setStatus(`Halt status error: ${error?.message || String(error)}`, 'error');
    }
  };

  // Read-only blast-radius trust summary (new dispatcher action).
  const refreshTrustStatus = async () => {
    try {
      const result = await invoke('landfall-dispatch', { actionKey: 'get-trust-status', input: {} });
      setTrust(result?.trust || null);
    } catch (error) {
      setTrust(null);
    }
  };

  const toggleHalt = async () => {
    const nextAction = halted ? 'resume-landfall' : 'halt-landfall';
    setStatus(halted ? 'Resuming Landfall...' : 'Halting Landfall...');
    try {
      const result = await invoke('landfall-dispatch', { actionKey: nextAction, input: {} });
      setHalted(Boolean(result?.halted));
      setStatus(result?.halted ? 'Kill switch ON: executions will be refused (ledger preserved).' : 'Kill switch OFF: executions allowed.', result?.halted ? 'warning' : 'success');
    } catch (error) {
      setStatus(`Kill switch error: ${error?.message || String(error)}`, 'error');
    }
  };

  // Persist the escalation toggle immediately (no Save button). Local state
  // updates first so the Safety/Preview hint flips at once; it is reconciled
  // with the stored KVS value on success and reverted on failure.
  const persistEscalation = async (next) => {
    const previous = approvalControls.escalateHighBlastRadius;
    setApprovalControls((current) => ({ ...current, escalateHighBlastRadius: next }));
    setStatus(`Saving approval controls (HIGH blast-radius escalation ${next ? 'ON' : 'OFF'})...`);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'save-approval-controls',
        input: { escalateHighBlastRadius: next },
      });
      setApprovalControls((current) => ({
        ...current,
        escalateHighBlastRadius: Boolean(result?.escalateHighBlastRadius),
        basePolicy: result?.basePolicy || current.basePolicy,
      }));
      setStatus(next
        ? 'HIGH blast radius will require INDEPENDENT approval.'
        : 'Approval policy unchanged: REQUESTER_ONLY by default.', next ? 'warning' : 'info');
    } catch (error) {
      // Put the switch back where it was: nothing was persisted.
      setApprovalControls((current) => ({ ...current, escalateHighBlastRadius: previous }));
      console.error('Landfall approval controls save failed:', error.message);
      setStatus(`Approval controls error: ${error.message}`, 'error');
    }
  };

  // The Toggle reports a ChangeEvent; accept a plain boolean too so the
  // handler stays correct if the runtime passes the value directly. The save
  // runs through runAction so the switch is disabled while it persists.
  const toggleEscalation = (event) => {
    const next = typeof event === 'boolean'
      ? event
      : Boolean(event?.target?.checked ?? !approvalControls.escalateHighBlastRadius);
    runAction('escalation', () => persistEscalation(next));
  };

  // Recovery actions wired to the engine's typed recovery kinds. Each one is
  // invoked only after an explicit button click from the user.
  const applyRecovery = async (finding, chosenAri = null) => {
    const kind = finding?.recovery?.kind;
    try {
      if (kind === 'RESOLVE_CONFLICT') {
        const ari = chosenAri || firstEvidence(finding.evidence) || firstEvidence(finding?.recovery?.payload?.sources);
        if (!ari) {
          setStatus('Cannot record decision: no source ARI in the finding evidence.', 'warning');
          return;
        }
        setStatus(`Recording canonical decision: ${ari}...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'record-decision',
          input: { runId, issueKey, ari },
        });
        // The conflict lives in the bundle snapshot, so the next safety check
        // must assemble fresh context before it can clear "Two docs disagree".
        setBundleStale(true);
        setStatus(result.replayed ? `Decision already recorded for ${ari}.` : `Canonical decision recorded for ${ari}. Re-run pre-flight.`, 'success');
      } else if (kind === 'APPLY_CRITERIA') {
        let criteria = Array.isArray(finding?.recovery?.payload?.draft) ? finding.recovery.payload.draft : [];
        if (criteria.length === 0) {
          setStatus('Drafting acceptance criteria...');
          try {
            const draft = await invoke('landfall-dispatch', {
              actionKey: 'draft-criteria',
              input: { runId, issueKey },
            });
            if (Array.isArray(draft?.criteria) && draft.criteria.length > 0) {
              criteria = draft.criteria;
              setStatus(`Drafted ${criteria.length} criteria. Applying...`);
            }
          } catch (error) {
            // Fall back to a minimal safe placeholder below.
          }
        }
        if (criteria.length === 0) criteria = ['Acceptance criteria to be defined'];
        setStatus(`Applying ${criteria.length} acceptance criteria...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'apply-criteria',
          input: { runId, issueKey, criteria },
        });
        setBundleStale(true);
        setStatus(result.replayed
          ? 'Acceptance criteria already applied.'
          : `Applied ${result.count || criteria.length} acceptance criteria (drafted). Re-run pre-flight.`, result.replayed ? 'info' : 'success');
      } else if (kind === 'LINK_SPEC') {
        const spec = (bundle?.sections?.specs || [])[0];
        const pageId = pageIdFromAri(spec?.id) || pageIdFromAri(spec?.url);
        if (!pageId) {
          setStatus('Cannot link spec: no Confluence page id found in the bundle sources. Use a page link with a numeric id.', 'warning');
          return;
        }
        setStatus(`Linking spec page ${pageId}...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'link-spec',
          input: { runId, issueKey, pageId, title: spec?.title || undefined },
        });
        setBundleStale(true);
        setStatus(result.replayed ? `Spec page ${pageId} already linked.` : `Spec page ${pageId} linked. Re-run pre-flight.`, result.replayed ? 'info' : 'success');
      } else {
        setStatus(`No automatic recovery action for ${kind || 'this finding'}.`);
      }
    } catch (error) {
      console.error('Landfall recovery action failed:', error.message);
      setStatus(`Recovery error: ${error.message}`, 'error');
    }
  };

  // --- Derived values ------------------------------------------------------
  const policyFinding = bundle?.findings?.find((item) => item.check === 'DATA_POLICY');
  const policyBlocked = policyFinding?.anyContentBlocked === true;

  // Hard gates are the checks that drive the "STOP — N checks failed" badge.
  const failedChecks = (verdict?.findings || []).filter((item) => item.severity === 'HARD_GATE');
  const failedCount = failedChecks.length;

  // The header status lozenge carries ONLY the machine status. The numeric
  // score is rendered as its own element beside it (see the header card) so a
  // reader can scan "Landfall [GO] 85/100" without parsing one compound string.
  // The failed-check count is not lost: the Safety check tab still shows it.
  const headerBadge = (() => {
    if (halted === true) return { text: 'HALTED', appearance: 'removed' };
    if (!verdict) return { text: 'READY', appearance: 'default' };
    if (verdict.band === 'GO') return { text: 'GO', appearance: 'success' };
    if (verdict.band === 'CONDITIONAL_GO') return { text: 'CONDITIONAL GO', appearance: 'moved' };
    return { text: 'STOP', appearance: 'removed' };
  })();

  // Turn a spec ARI into the short title used by the recovery buttons, e.g.
  // "Use Payouts v2 Spec" instead of a full ARI string.
  const specTitleForAri = (ari) => {
    const specs = bundle?.sections?.specs || [];
    const match = specs.find((s) => s?.id === ari || s?.ari === ari);
    if (match?.title) return match.title;
    const pageId = pageIdFromAri(ari);
    return pageId ? `page ${pageId}` : String(ari);
  };

  // Build the "Action" cell for one finding. Each recovery kind gets either a
  // clickable button (where the app has a real action) or short guidance. The
  // row index makes each button's busy id unique, so only the clicked recovery
  // shows the spinner (several findings can be on screen at once).
  //
  // Table cells are serialised as props, so they must contain only UI Kit host
  // elements: actionButtonElement returns the Button/LoadingButton element
  // directly instead of a custom component.
  const recoveryContent = (item, index) => {
    const kind = item?.recovery?.kind;
    if (kind === 'RESOLVE_CONFLICT') {
      const aris = (Array.isArray(item.evidence) && item.evidence.length > 0)
        ? item.evidence
        : (Array.isArray(item?.recovery?.payload?.sources) ? item.recovery.payload.sources : []);
      if (aris.length > 0) {
        return (
          <Inline space="space.100" shouldWrap>
            {aris.map((ari, ariIndex) => actionButtonElement({
              key: String(ari),
              actionId: `recovery-${index}-${ariIndex}`,
              busyAction,
              onClick: () => runAction(`recovery-${index}-${ariIndex}`, () => applyRecovery(item, String(ari))),
              children: `Use ${specTitleForAri(ari)}`,
            }))}
          </Inline>
        );
      }
      return actionButtonElement({
        actionId: `recovery-${index}`,
        busyAction,
        onClick: () => runAction(`recovery-${index}`, () => applyRecovery(item)),
        children: 'Choose canonical source',
      });
    }
    if (kind === 'APPLY_CRITERIA') {
      return actionButtonElement({
        actionId: `recovery-${index}`,
        busyAction,
        onClick: () => runAction(`recovery-${index}`, () => applyRecovery(item)),
        children: 'Draft & add',
      });
    }
    if (kind === 'LINK_SPEC') {
      return actionButtonElement({
        actionId: `recovery-${index}`,
        busyAction,
        onClick: () => runAction(`recovery-${index}`, () => applyRecovery(item)),
        children: 'Link spec',
      });
    }
    if (kind === 'RESOLVE_BLOCKER') {
      return (
        <Text size="small" color="color.text.subtle">
          Guidance: resolve the blocking issue, then re-run pre-flight.
        </Text>
      );
    }
    if (kind === 'NARROW_PLAN') {
      return (
        <Text size="small" color="color.text.subtle">
          Guidance: narrow the plan, then re-run pre-flight.
        </Text>
      );
    }
    // Deductions and informational findings have no action; show their weight.
    const points = Number(item?.points) || 0;
    return (
      <Text size="small" color="color.text.subtle">
        {points > 0 ? `−${points} pts` : '-'}
      </Text>
    );
  };

  // These derived values MUST be declared before the table builders below,
  // because previewRows/approvalRows read them. Declaring them after those
  // builders creates a temporal dead zone: the first render evaluates the
  // builders before the consts are initialised and throws
  // "Cannot access '...' before initialization" in the minified bundle.
  // The plan contains six demo writes, but the two Bitbucket steps are
  // deferred to a companion app and are never executed by this app. Counting
  // all six in "Apply N changes" / "Undo all N changes" would promise writes
  // the saga deliberately skips.
  const plannedWrites = plan?.writes || [];
  const deferredCount = plannedWrites.filter((step) => step.deferred).length;
  const executableCount = plannedWrites.filter((step) => !step.deferred).length;
  const sourceCount = (bundle?.sources || []).length;

  // approve-plan returns an approval card WITHOUT `actions` or `evidence`.
  // Rebuild both from the plan, using the same shapes buildApproval uses, so
  // the table does not show a misleading "-" for evidence that exists.
  const approvalActions = (Array.isArray(approval?.actions) && approval.actions.length > 0)
    ? approval.actions
    : plannedWrites.map((step) => `${step.seq}: ${step.type} on ${step.target || 'issue'}`);
  const approvalEvidence = (() => {
    if (Array.isArray(approval?.evidence) && approval.evidence.length > 0) return approval.evidence;
    return [...new Set(plannedWrites.flatMap((step) => step.evidence || []))];
  })();

  // Run-scoped result guards. A result row is only rendered while it still
  // belongs to the run currently on screen, so switching runs can never show
  // "Executed"/"Rolled back"/"Audit page exported" for the wrong run.
  // executePlan and export-ledger echo the run id back; rollback-run returns
  // the rollback run's own id (sourceRunId is stored when it starts), and the
  // undo lineage is stamped with the run it was loaded for.
  const executionForCurrentRun = Boolean(execution) && execution.runId === runId;
  const rollbackForCurrentRun = Boolean(rollback) && rollback.sourceRunId === runId;
  // An export error object may not carry a run id; show it rather than hide it.
  const exportForCurrentRun = Boolean(exportResult)
    && (!exportResult.runId || exportResult.runId === runId);
  const undoLineageForCurrentRun = Boolean(undoLineage) && undoLineage.sourceRunId === runId;

  // Gate the write buttons on the same conditions the saga enforces.
  // Signing is also paused while the kill switch is on, matching Apply.
  // (The backend refuses execution while halted; this keeps approval from
  //  handing out a grant that cannot be used.)
  const canApprove = Boolean(runId) && verdict?.band !== 'NO_GO' && halted !== true;
  const canApply = Boolean(runId) && verdict?.band !== 'NO_GO' && approval?.state === 'approved'
    && !execution?.ok && halted !== true;
  // Nothing left to undo once a rollback finished without failures. A skipped
  // step does not re-enable Undo: selectRollbackSteps re-selects every
  // WRITE_OK step, so a retry would re-run the inverses that already
  // succeeded (a double undo), and a skip means there was nothing to undo.
  // Deferred steps never applied, so they are not pending reversals either.
  const appliedUndoPairs = (undoLineageForCurrentRun ? undoLineage.pairs || [] : [])
    .filter((pair) => pair.applyOutcome !== 'DEFERRED');
  const fullyReversed =
    (rollbackForCurrentRun && rollback.ok && rollback.failed === 0)
    || (appliedUndoPairs.length > 0
      && appliedUndoPairs.every((pair) => pair.undoOutcome === 'COMPENSATION_APPLIED'
        || pair.undoOutcome === 'SKIPPED'));
  const canUndo = Boolean(runId) && !fullyReversed && (
    execution?.ok === true || (ledger?.events || []).some((event) => event.event_type === 'WRITE_OK')
  );
  // The saga only sets state=COMPLETED after every verification check passes.
  // Do not claim "all changes verified" merely because a plan was drafted.
  const verifiedLabel = execution?.state === 'COMPLETED'
    ? `All ${executableCount} changes verified`
    : (execution?.ok ? `${executableCount} executed change(s)` : `${executableCount} executable change(s) planned`);

  // Blast radius summary for the current bundle (Safety check tab).
  const blastRadius = bundle ? blastRadiusInfo(bundle) : null;

  // HIGH blast-radius hint, shared by Safety check and Preview & approve.
  // Mirrors resolveEffectivePolicy: escalation only applies when the opt-in
  // setting is ON and the tier is HIGH.
  const highBlastHint = blastRadius?.tier === 'HIGH'
    ? (approvalControls.escalateHighBlastRadius
      ? 'Escalated to INDEPENDENT approval (HIGH blast radius)'
      : 'HIGH blast radius — consider independent approval')
    : null;

  // Export result message, shared by the Preview and Timeline tabs so the
  // clickable Confluence link is visible wherever the export button lives.
  // pageUrl is present on both a fresh export and an idempotent replay (the
  // backend persists it in the idempotency record); rootHash is only present
  // when the backend returned it.

  // Export result, shared by the Preview and Timeline tabs. A failure gets its
  // own red banner with the backend detail, instead of the success sentence
  // claiming a page that was never created.
  const exportStatusMessage = exportForCurrentRun ? (
    exportResult.ok === false ? (
      <SectionMessage appearance="error" title="Export failed">
        <Text>
          {`Run ${exportResult.runId || runId || 'unknown'}: ${exportResult.detail || exportResult.error || 'unknown error'}.`}
        </Text>
      </SectionMessage>
    ) : (
      // Success uses the compact outcome card; the error branch above keeps
      // its red banner so a failure can never look like an export.
      <SummaryCard
        label="Audit export"
        tag={exportResult.replayed ? 'REPLAYED' : 'EXPORTED'}
        detail={`Run ${exportResult.runId || runId || 'unknown'} · Confluence page ${exportResult.pageId || 'unknown'}${exportResult.rootHash ? ` · root: ${String(exportResult.rootHash).slice(0, 12)}…` : ''}`}
        action={exportResult.pageUrl
          ? <Link href={exportResult.pageUrl} openNewTab>Open in Confluence</Link>
          : null}
      />
    )
  ) : null;

  // Rollback outcome, shared by the Preview and Timeline tabs. Success is the
  // compact "Rolled back / REVERSED" card; a partial rollback keeps its amber
  // banner with the failure count.
  const rollbackStatusMessage = rollbackForCurrentRun ? (
    rollback.ok ? (
      <SummaryCard
        label="Rolled back"
        tag="REVERSED"
        detail={`Run ${rollback.runId} · ${rollback.reversed}/${rollback.total ?? rollback.reversed} write(s) reversed${rollback.failed ? ` · ${rollback.failed} failed` : ''}`}
      />
    ) : (
      <SectionMessage appearance="warning" title="Rollback partially completed">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="moved">PARTIAL</Lozenge>
          <Text>{`Run ${rollback.runId}: ${rollback.reversed}/${rollback.total ?? rollback.reversed} write(s) reversed${rollback.failed ? ` · ${rollback.failed} failed` : ''}.`}</Text>
        </Inline>
      </SectionMessage>
    )
  ) : null;

  // ---- table builders (pure render helpers) ----

  // Safety check: a compact two-column table — Check and Action — as in the
  // reference design. The check cell carries the label plus its evidence.
  const safetyRows = (verdict?.findings || []).map((item, index) => {
    const summary = item.summary || '-';
    const evidenceText = (item.evidence || []).slice(0, 2).join(', ');
    return row(`${item.check}-${index}`, [
      cell('check', (
        <Stack space="space.025">
          <Strong>{checkLabel(item.check)}</Strong>
          <Text size="small" color="color.text.subtle">
            {evidenceText ? `${summary} · ${evidenceText}` : summary}
          </Text>
        </Stack>
      )),
      cell('action', recoveryContent(item, index)),
    ]);
  });

  // Preview: one row per planned write, showing what changes and the effect.
  const previewRows = plannedWrites.map((step) => {
    const deferred = Boolean(step.deferred);
    const diffText = describeDiff(step.diff);
    return row(String(step.seq), [
      cell('change', <Strong>{writeLabel(step.type)}</Strong>),
      cell('target', <Text size="small">{step.target || step.product || '-'}</Text>),
      cell('effect', deferred ? (
        <Inline space="space.100" shouldWrap>
          <Lozenge appearance="moved">DEFERRED</Lozenge>
          <Text size="small" color="color.text.subtle">Companion app required</Text>
        </Inline>
      ) : (
        <Inline space="space.100" shouldWrap>
          <Text size="small" color="color.text.subtle">→</Text>
          <Lozenge appearance="success">{diffText}</Lozenge>
        </Inline>
      )),
    ]);
  });

  // The approval card is a two-column Field / Value table rather than a stack
  // of labelled paragraphs.
  const approvalRows = [
    row('intent', [
      cell('field', <Strong>Intent</Strong>),
      cell('value', approval?.intent || plan?.summary || `Land ${issueKey || 'this issue'}`),
    ]),
    row('actions', [
      cell('field', <Strong>Actions</Strong>),
      cell('value', approvalActions.join(' | ') || '-'),
    ]),
    row('scope', [
      cell('field', <Strong>Scope</Strong>),
      cell('value', `run ${approval?.scope?.runId || runId || '-'} · products ${(approval?.scope?.products || plan?.products || []).join(', ') || '-'}`),
    ]),
    row('risk', [
      // Before signing, this is the current verdict's risk, not a signed
      // grant's risk. Label it so the red STOP header and the NO_GO band read
      // as one consistent story instead of a contradictory approval card.
      cell('field', <Strong>{approval?.state ? 'Risk' : 'Risk (from verdict)'}</Strong>),
      cell('value', `band ${approval?.risk?.band || verdict?.band || '-'} · score ${approval?.risk?.score ?? verdict?.score ?? '-'}`),
    ]),
    row('evidence', [
      cell('field', <Strong>Evidence</Strong>),
      cell('value', approvalEvidence.length > 0
        ? `${approvalEvidence.length} evidence item(s) · ${approvalEvidence.slice(0, 2).join(', ')}${approvalEvidence.length > 2 ? ' …' : ''}`
        : '-'),
    ]),
    row('control', [
      cell('field', <Strong>Control</Strong>),
      cell('value', `single-use ${approval?.control?.singleUse ?? true} · expires ${approval?.control?.expiresAt || 'on approval'}`),
    ]),
    row('state', [
      cell('field', <Strong>State</Strong>),
      // A signed grant reads as a green APPROVED lozenge; any other recorded
      // state stays visible in red rather than being hidden.
      cell('value', approval?.state === 'approved'
        ? <Lozenge appearance="success">APPROVED</Lozenge>
        : approval?.state
          ? <Lozenge appearance="removed">{String(approval.state).toUpperCase()}</Lozenge>
          : 'not signed'),
    ]),
  ];

  // Hash column support. The compact hash for an event comes from the
  // verification map (keyed by event id) when it is loaded; otherwise a row
  // that was written with hash stamping still carries it in its payload.
  const hashForEvent = (event, index) => {
    // Same fallback the backend uses (event_id, else the row index), so the
    // lookup still matches for synthetic rows without a database event id.
    const id = String(event?.event_id ?? index);
    const verifiedHash = integrity?.hashesByEventId?.[id];
    if (verifiedHash) return String(verifiedHash);
    const stored = event?.payload && typeof event.payload === 'object' ? event.payload.eventHash : null;
    return stored ? String(stored).slice(0, 8) : null;
  };
  // Show the Hash column only when there is something to show: either a
  // verification result is loaded, or the rows themselves carry hashes.
  const showHashColumn = Boolean(integrity?.hashesByEventId)
    || (ledger?.events || []).some((event) => event?.payload?.eventHash);

  // The verification is stale when the timeline now shows a different number
  // of events than were verified (for example an export appended EXPORT_OK).
  // totalEvents is get-ledger's un-truncated count, so the 100-event chat cap
  // cannot produce a false mismatch.
  const ledgerEventCount = Array.isArray(ledger?.events)
    ? (Number.isInteger(ledger?.totalEvents) ? ledger.totalEvents : ledger.events.length)
    : null;
  const ledgerLoaded = Array.isArray(ledger?.events) && ledger.events.length > 0;
  const integrityStale = Boolean(
    integrity?.verified
    && ledgerEventCount !== null
    && Number.isInteger(integrity?.eventCount)
    && ledgerEventCount !== integrity.eventCount
  );

  // Timeline: Step / Event / Result / Time / Hash from the append-only ledger.
  // The Hash column is the only addition; the existing columns keep their
  // order and meaning.
  const timelineRows = (ledger?.events || []).map((event, index) => {
    const hash = hashForEvent(event, index);
    const cells = [
      cell('step', String(event.seq ?? '-')),
      cell('event', event.event_type || '-'),
      cell('result', (
        <Lozenge appearance={outcomeAppearance(event.outcome)}>{event.outcome || '-'}</Lozenge>
      )),
      cell('time', event.created_at || '-'),
    ];
    if (showHashColumn) {
      // Truncated digest with a trailing ellipsis, like the reference design.
      cells.push(cell('hash', hash ? `${hash.slice(0, 6)}…` : '-'));
    }
    return row(String(event.event_id || index), cells);
  });

  // Raw technical view (behind the disclosure link).
  const ledgerRows = (ledger?.events || []).map((event, index) =>
    row(String(event.event_id || index), [
      cell('seq', String(event.seq ?? '-')),
      cell('event_type', event.event_type || '-'),
      cell('outcome', event.outcome || '-'),
      cell('duration_ms', event.duration_ms === null || event.duration_ms === undefined ? '-' : String(event.duration_ms)),
      cell('created_at', event.created_at || '-'),
    ])
  );

  // Side-by-side undo lineage: one row per executed step, pairing what the
  // saga applied with what the rollback run reversed.
  const lineageRows = (undoLineage?.pairs || []).map((pair) => {
    // A deferred step was never applied, so it is not "pending reversal":
    // render it as DEFERRED with a neutral lozenge.
    const deferred = pair.applyOutcome === 'DEFERRED';
    const status = deferred
      ? 'DEFERRED'
      : pair.undoOutcome === 'COMPENSATION_APPLIED'
        ? 'REVERSED'
        : pair.undoOutcome === 'FAILED' ? 'FAILED' : 'PENDING';
    const appearance = status === 'REVERSED'
      ? 'success'
      : status === 'FAILED'
        ? 'removed'
        : status === 'DEFERRED' ? 'default' : 'moved';
    return row(`lineage-${pair.seq}`, [
      cell('step', String(pair.seq)),
      cell('applied', `${pair.applyOutcome || '-'} · ${shortTime(pair.applyTime)}`),
      cell('reversed', pair.undoOutcome === 'none'
        ? '-'
        : `${pair.undoOutcome} · ${shortTime(pair.undoTime)}`),
      cell('status', (
        <Stack space="space.025">
          <Lozenge appearance={appearance}>{status}</Lozenge>
          {/* The rollback records a short reason on failure; show it inline. */}
          {status === 'FAILED' && pair.undoReason && (
            <Text size="small" color="color.text.subtle">{pair.undoReason}</Text>
          )}
        </Stack>
      )),
    ]);
  });

  const sectionRows = Object.entries(bundle?.sections || {}).map(([name, rowsValue]) =>
    row(name, [cell('section', name), cell('count', String((rowsValue || []).length))])
  );

  const sourceRows = (bundle?.sources || []).map((ari, index) =>
    row(`${ari}-${index}`, [
      cell('ari', String(ari)),
      cell('capturedAt', bundle?.capturedAt || '-'),
    ])
  );

  // -------------------------------------------------------------------------
  // Render.
  // -------------------------------------------------------------------------
  return (
    <Stack space="space.200">
      {/* 1. Header card. The left-hand reading order is deliberate:
             - product name + status lozenge + score on the first line,
             - a green check with "All checks passed" when the gate is clean,
             - a grey, low-emphasis subtitle describing the governed issue.
          The right-hand side keeps the secondary action before the primary. */}
      <Box xcss={headerCardXcss}>
        <Stack space="space.100">
          <Inline space="space.200" alignBlock="center" spread shouldWrap>
            <Stack space="space.050">
              {/* Line 1: name, status lozenge, then the score as its own token. */}
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Heading size="medium">Landfall</Heading>
                <Lozenge appearance={headerBadge.appearance}>{headerBadge.text}</Lozenge>
                {verdict && <Text weight="bold">{`${verdict.score}/100`}</Text>}
              </Inline>
              {/* Line 2: only shown for a clean gate. The green check glyph
                  reinforces the passing status at a glance. */}
              {verdict?.band === 'GO' && (
                <Inline space="space.050" alignBlock="center">
                  <Icon glyph="check-circle" label="" color="color.icon.success" size="small" />
                  <Text size="small" color="color.text.success">All checks passed</Text>
                </Inline>
              )}
              {/* Line 3: grey context subtitle. */}
              <Text size="small" color="color.text.subtle">
                {issueKey ? `Governed delivery for ${issueKey}` : 'Governed delivery for the current issue'}
              </Text>
            </Stack>
            {/* Right side: secondary action first, then the blue primary action. */}
            <Inline space="space.100" alignBlock="center">
              <ActionButton
                actionId="assemble"
                busyAction={busyAction}
                onClick={() => runAction('assemble', assembleContext)}
              >
                Refresh context
              </ActionButton>
              <ActionButton
                actionId="preflight"
                busyAction={busyAction}
                appearance="primary"
                onClick={() => runAction('preflight', runPreflight)}
              >
                Run safety check
              </ActionButton>
            </Inline>
          </Inline>

          {/* Shared feedback strip: the quiet status line that used to sit below
              the tabs now lives here, so every tab sees the latest action result,
              each message is coloured by its severity, and a small Spinner shows
              while an action is in flight. */}
          <FeedbackStrip kind={status.kind} text={status.text} isBusy={isBusy} />
        </Stack>
      </Box>

      {/* 2. Tabbed workspace — one job on screen at a time.
          Each TabPanel's Stack uses grow="fill": the Tabs component renders
          [role=tabpanel] as a ROW flex container, so without it the Stack is a
          flex item that hugs its widest child, and the whole tab visibly
          narrows whenever the findings table loses its wide rows (for example
          after the blocking checks are resolved and the safety check re-runs). */}
      <Tabs id="landfall-mission-control-tabs" selected={selectedTab} onChange={setSelectedTab}>
        <TabList>
          <Tab>Safety check</Tab>
          <Tab>Preview &amp; approve</Tab>
          <Tab>Timeline &amp; Undo</Tab>
          <Tab>Admin &amp; Demo</Tab>
        </TabList>

        {/* ---- Tab 1: Safety check ---- */}
        <TabPanel>
          <Stack space="space.200" grow="fill">
            {!verdict ? (
              // No verdict yet: an empty state with the real first action,
              // instead of a passive info paragraph.
              <EmptyState
                header="Nothing checked yet"
                description="Run the safety check to evaluate this issue against the delivery policy. Context for this issue is captured automatically first if it isn't loaded yet."
                primaryAction={actionButtonElement({
                  actionId: 'preflight',
                  busyAction,
                  appearance: 'primary',
                  onClick: () => runAction('preflight', runPreflight),
                  children: 'Run safety check',
                })}
              />
            ) : (
              <Stack space="space.200">
                {/* A NO_GO verdict does not always mean a hard-gate check
                    failed: the score can simply be below the threshold. Only
                    claim "N checks failed" when there really are failed
                    checks, otherwise explain the score instead of the
                    nonsensical "STOP — 0 checks failed". */}
                {verdict.band === 'NO_GO' && (
                  failedCount > 0 ? (
                    <SectionMessage appearance="error" title={`STOP — ${countNoun(failedCount, 'check')} failed`}>
                      <Text>{`Blocked by ${countNoun(failedCount, 'check')} — fix below to unlock approval.`}</Text>
                    </SectionMessage>
                  ) : (
                    <SectionMessage appearance="error" title={`STOP — score below threshold (${verdict.score}/100)`}>
                      <Text>Review deductions below to bring the score up before approving.</Text>
                    </SectionMessage>
                  )
                )}
                {verdict.band === 'CONDITIONAL_GO' && (
                  <SectionMessage appearance="warning" title="CONDITIONAL GO">
                    <Text>A human must approve each deducted check before execution.</Text>
                  </SectionMessage>
                )}
                {verdict.band === 'GO' && (
                  <SectionMessage appearance="success" title="All checks passed">
                    <Text>The plan passes the deterministic gate; approval is still required to execute.</Text>
                  </SectionMessage>
                )}

                {safetyRows.length > 0 && (
                  <DynamicTable
                    head={{
                      cells: [
                        { key: 'check', content: 'Check' },
                        { key: 'action', content: 'Action' },
                      ],
                    }}
                    rows={safetyRows}
                  />
                )}

                {/* The verdict comment is idempotent, so "posted" and the
                    "replayed" (already present) case get distinct lozenges. */}
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Text size="small" color="color.text.subtle">
                    {`Sources cited: ${sourceCount} item(s)`}
                  </Text>
                  {posted?.posted ? (
                    <Lozenge appearance="success">COMMENT POSTED</Lozenge>
                  ) : posted?.replayed ? (
                    <Lozenge appearance="moved">COMMENT REPLAYED</Lozenge>
                  ) : (
                    <Lozenge appearance="default">COMMENT NOT POSTED</Lozenge>
                  )}
                </Inline>

                {/* Collapsed technical detail, like the reference design. */}
                <Button appearance="link" onClick={() => setShowTechnical(!showTechnical)}>
                  {showTechnical ? 'Hide technical details' : 'Show technical details'}
                </Button>
                {showTechnical && (
                  <Stack space="space.200">
                    {sectionRows.length > 0 && (
                      <DynamicTable
                        head={{
                          cells: [
                            { key: 'section', content: 'Section' },
                            { key: 'count', content: 'Rows' },
                          ],
                        }}
                        rows={sectionRows}
                      />
                    )}
                    {sourceRows.length > 0 && (
                      <DynamicTable
                        head={{
                          cells: [
                            { key: 'ari', content: 'Source ARI' },
                            { key: 'capturedAt', content: 'Captured at' },
                          ],
                        }}
                        rows={sourceRows}
                      />
                    )}
                  </Stack>
                )}
              </Stack>
            )}

            {bundle && (
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text size="small" color="color.text.subtle">
                  {`Context captured ${bundle.capturedAt} for ${bundle.issueKey || 'this issue'} (run ${bundle.runId}).`}
                </Text>
                {/* The snapshot is kept for reference, but the next safety
                    check will re-assemble context before running. */}
                {bundleStale && <Lozenge appearance="moved">CONTEXT STALE</Lozenge>}
              </Inline>
            )}
            {blastRadius && (
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Lozenge appearance={blastRadius.appearance}>{`Blast radius: ${blastRadius.tier}`}</Lozenge>
                <Text size="small" color="color.text.subtle">{blastRadius.text}</Text>
              </Inline>
            )}
            {highBlastHint && (
              <Text size="small" color="color.text.subtle">{highBlastHint}</Text>
            )}
            {(bundle?.findings || [])
              .filter((finding) => ['TWG_ERROR', 'EMPTY_BUNDLE', 'BUNDLE_LOSS'].includes(finding.check))
              .map((finding, index) => (
                <SectionMessage appearance="warning" key={`${finding.check}-${index}`}>
                  <Text>{finding.summary || finding.check}</Text>
                </SectionMessage>
              ))}
            {bundle?.unverified && !(bundle.findings || []).some((finding) => finding.summary) && (
              <SectionMessage appearance="warning">
                <Text>
                  This bundle is unverified: some sections may be missing because of permissions or
                  organisation policy, not because no related work exists.
                </Text>
              </SectionMessage>
            )}
            {policyBlocked && (
              <SectionMessage appearance="warning">
                <Text>
                  Some content is blocked by your organisation&apos;s data security policy.
                  Ask an administrator if results look incomplete.
                </Text>
              </SectionMessage>
            )}
          </Stack>
        </TabPanel>

        {/* ---- Tab 2: Preview & approve ---- */}
        <TabPanel>
          <Stack space="space.200" grow="fill">
            {!plan ? (
              // No plan yet: an empty state with the real action that creates
              // one, instead of a passive info paragraph.
              <EmptyState
                header="No plan to preview"
                description="Run the safety check first. It drafts the exact list of changes, the approval card and the controls that gate execution."
                primaryAction={actionButtonElement({
                  actionId: 'preflight',
                  busyAction,
                  appearance: 'primary',
                  onClick: () => runAction('preflight', runPreflight),
                  children: 'Run safety check',
                })}
              />
            ) : (
              <Stack space="space.200">
                {verdict?.band === 'NO_GO' && (
                  <SectionMessage appearance="error" title="Writes are blocked">
                    <Text>
                      Resolve the checks in Safety check, then re-run the safety check before approving this plan.
                    </Text>
                  </SectionMessage>
                )}
                <Stack space="space.050">
                  <Heading size="small">Preview: exactly what will change</Heading>
                  <Text size="small" color="color.text.subtle">
                    {`Review each change. Nothing is written until you apply the plan. ${deferredCount} of ${plannedWrites.length} step(s) are deferred to the companion app.`}
                  </Text>
                  {highBlastHint && (
                    <Text size="small" color="color.text.subtle">{highBlastHint}</Text>
                  )}
                </Stack>

                {previewRows.length > 0 && (
                  <DynamicTable
                    head={{
                      cells: [
                        { key: 'change', content: 'Change' },
                        { key: 'target', content: 'Target' },
                        { key: 'effect', content: 'Effect' },
                      ],
                    }}
                    rows={previewRows}
                  />
                )}

                <Box xcss={sectionCardXcss}>
                  <Stack space="space.100">
                    <Heading size="small">Approval</Heading>
                    <DynamicTable
                      head={{
                        cells: [
                          { key: 'field', content: 'Field' },
                          { key: 'value', content: 'Value' },
                        ],
                      }}
                      rows={approvalRows}
                    />
                  </Stack>
                </Box>

                {/* Horizontal action row instead of full-width stacked buttons.
                    The existing gates (canApprove / canApply / canUndo) are kept;
                    on top of them the busy lock disables every action while one
                    runs and turns the clicked one into a LoadingButton. */}
                <Inline space="space.100" shouldWrap>
                  <ActionButton
                    actionId="approve"
                    busyAction={busyAction}
                    appearance="primary"
                    isDisabled={!canApprove}
                    onClick={() => runAction('approve', approvePlan)}
                  >
                    {approval?.state === 'approved' ? 'Re-approve plan' : 'Approve plan'}
                  </ActionButton>
                  <ActionButton
                    actionId="apply"
                    busyAction={busyAction}
                    isDisabled={!canApply}
                    onClick={() => runAction('apply', executePlan)}
                  >
                    Apply {executableCount} changes
                  </ActionButton>
                  <ActionButton
                    actionId="undo-preview"
                    busyAction={busyAction}
                    isDisabled={!canUndo}
                    onClick={() => runAction('undo-preview', runRollback)}
                  >
                    Undo all {executableCount} changes
                  </ActionButton>
                  <ActionButton
                    actionId="export-preview"
                    busyAction={busyAction}
                    onClick={() => runAction('export-preview', exportEvidence)}
                  >
                    Export audit page
                  </ActionButton>
                </Inline>

                <Text size="small" color="color.text.subtle">
                  {`Single-use approval · expires ${approval?.control?.expiresAt || 'in 15 minutes'} · ${approval?.state ? 'plan hash verified' : 'plan hash pending'}`}
                </Text>

                {executionForCurrentRun && (
                  execution.ok ? (
                    <SummaryCard
                      label="Executed"
                      tag="APPLIED"
                      detail={(() => {
                        const steps = execution.results || [];
                        const okCount = steps.filter((step) => step.state === 'OK').length;
                        const list = steps.map((step) => `${step.seq}:${step.state}`).join(' – ');
                        return `${okCount}/${steps.length} OK${list ? ` (${list})` : ''} · ${execution.state}`;
                      })()}
                    />
                  ) : (
                    <SectionMessage appearance="warning" title="Execution partially completed">
                      <Inline space="space.100" alignBlock="center" shouldWrap>
                        <Lozenge appearance="moved">PARTIAL</Lozenge>
                        <Text>
                          {`${execution.state}${execution.failedStep ? ` at ${execution.failedStep}` : ''}${execution.reason ? `: ${execution.reason}` : ''}`}
                        </Text>
                      </Inline>
                      <Text size="small">{(execution.results || []).map((step) => `${step.seq}:${step.state}`).join(', ')}</Text>
                    </SectionMessage>
                  )
                )}
                {rollbackStatusMessage}
                {exportStatusMessage}
              </Stack>
            )}
          </Stack>
        </TabPanel>

        {/* ---- Tab 3: Timeline & Undo ---- */}
        <TabPanel>
          <Stack space="space.200" grow="fill">
            <Inline space="space.100" alignBlock="center" spread shouldWrap>
              <Heading size="small">Timeline &amp; Undo</Heading>
              <Text size="small" color="color.text.subtle">
                {`Run ${runId || '—'} · ${ledger?.totalEvents ?? timelineRows.length} event(s) recorded${ledger?.truncated ? ` (showing ${timelineRows.length})` : ''} · ${verifiedLabel}`}
              </Text>
            </Inline>

            <Inline space="space.100" shouldWrap>
              <ActionButton
                actionId="ledger"
                busyAction={busyAction}
                onClick={() => runAction('ledger', viewLedger)}
              >
                View ledger
              </ActionButton>
              <ActionButton
                actionId="verify"
                busyAction={busyAction}
                onClick={() => runAction('verify', verifyIntegrity)}
              >
                Verify integrity
              </ActionButton>
              <ActionButton
                actionId="lineage"
                busyAction={busyAction}
                onClick={() => runAction('lineage', () => loadUndoLineage())}
              >
                View rollback lineage
              </ActionButton>
              <ActionButton
                actionId="export-timeline"
                busyAction={busyAction}
                onClick={() => runAction('export-timeline', exportEvidence)}
              >
                Export audit page
              </ActionButton>
              <ActionButton
                actionId="undo-timeline"
                busyAction={busyAction}
                isDisabled={!canUndo}
                onClick={() => runAction('undo-timeline', runRollback)}
              >
                Undo all {executableCount} changes
              </ActionButton>
            </Inline>

            {/* Hash-chain result, directly below the button bar. Success shows
                the event count and the start of the root hash; a broken chain
                names the first offending event and why it failed. */}
            {/* Always give the user a reason to press Verify integrity: a
                loaded-but-unverified ledger gets the prompt too, not only a
                ledger that grew after a previous check. While a check is in
                flight we show a neutral message, so the stale prompt never
                flashes for a split second. */}
            {(verifying || integrity || ledgerLoaded) && (
              verifying ? (
                <SectionMessage appearance="information" title="Verifying hash chain…">
                  <Text size="small">Checking every ledger event against its SHA-256 chain.</Text>
                </SectionMessage>
              ) : integrityStale ? (
                // The ledger grew since the last check: the green banner would
                // be misleading, so this is an amber "stale data" prompt with
                // the re-verify action inline instead of a passive hint.
                <SectionMessage appearance="warning" title="New events recorded">
                  <Text size="small">
                    The ledger grew since the last verification, so the green result is stale.
                  </Text>
                  <Inline space="space.100">
                    <ActionButton
                      actionId="verify"
                      busyAction={busyAction}
                      appearance="link"
                      onClick={() => runAction('verify', verifyIntegrity)}
                    >
                      Verify again
                    </ActionButton>
                  </Inline>
                </SectionMessage>
              ) : integrity ? (
                integrity.verified ? (
                  <SummaryCard
                    label="Ledger integrity"
                    tag={`VERIFIED · ${integrity.eventCount}/${integrity.eventCount}`}
                    detail={`SHA-256 hash chain · root: ${String(integrity.rootHash || '').slice(0, 12)}… · Stamped on Confluence audit export`}
                  />
                ) : (
                  <SectionMessage
                    appearance="error"
                    title={`Integrity check failed at event ${integrity.firstBrokenEventId}: ${integrity.reason}`}
                  >
                    <Text size="small">
                      The ledger rows no longer match their stored hashes. Treat this run as untrusted
                      until the mismatch is investigated.
                    </Text>
                  </SectionMessage>
                )
              ) : (
                <SectionMessage appearance="information" title="Ledger loaded">
                  <Text size="small">The ledger is loaded but has not been verified yet.</Text>
                  <Inline space="space.100">
                    <ActionButton
                      actionId="verify"
                      busyAction={busyAction}
                      appearance="link"
                      onClick={() => runAction('verify', verifyIntegrity)}
                    >
                      Verify integrity
                    </ActionButton>
                  </Inline>
                </SectionMessage>
              )
            )}

            {/* Same export status (with its Confluence link) as the Preview
                tab, shown here because this tab also has the export button. */}
            {exportStatusMessage}

            {timelineRows.length > 0 ? (
              <DynamicTable
                head={{
                  cells: [
                    { key: 'step', content: 'Step' },
                    { key: 'event', content: 'Event' },
                    { key: 'result', content: 'Result' },
                    { key: 'time', content: 'Time' },
                    ...(showHashColumn ? [{ key: 'hash', content: 'Hash' }] : []),
                  ],
                }}
                rows={timelineRows}
              />
            ) : (
              // No ledger yet: an empty state that offers the action which
              // loads it, instead of a passive info paragraph.
              <EmptyState
                header="No ledger loaded"
                description="Load the ledger to see the ordered, append-only audit trail for this run, verify its hash chain, or export the audit page."
                primaryAction={actionButtonElement({
                  actionId: 'ledger',
                  busyAction,
                  appearance: 'primary',
                  onClick: () => runAction('ledger', viewLedger),
                  children: 'View ledger',
                })}
              />
            )}

            {/* Side-by-side undo lineage: rendered once loaded (button click,
                or automatically right after a rollback completes). */}
            {undoLineageForCurrentRun && (
              <Stack space="space.100">
                <Text size="small" color="color.text.subtle">
                  {`Reversibility: ${undoLineage.totalReversed}/${undoLineage.totalApplied} changes reversed · ${undoLineage.rollbackRunId ? `linked rollback run ${undoLineage.rollbackRunId}` : 'no rollback run yet'}`}
                </Text>
                {lineageRows.length > 0 ? (
                  <DynamicTable
                    head={{
                      cells: [
                        { key: 'step', content: 'Step' },
                        { key: 'applied', content: 'Applied' },
                        { key: 'reversed', content: 'Reversed' },
                        { key: 'status', content: 'Status' },
                      ],
                    }}
                    rows={lineageRows}
                  />
                ) : (
                  <Text size="small" color="color.text.subtle">
                    No executed steps recorded for this run yet.
                  </Text>
                )}
              </Stack>
            )}

            <Button appearance="link" onClick={() => setShowRawLedger(!showRawLedger)}>
              {showRawLedger ? 'Hide raw technical ARIs & ledger payloads' : 'Show raw technical ARIs & ledger payloads'}
            </Button>
            {showRawLedger && (
              ledgerRows.length > 0 ? (
                <DynamicTable
                  head={{
                    cells: [
                      { key: 'seq', content: 'Seq' },
                      { key: 'event_type', content: 'Event type' },
                      { key: 'outcome', content: 'Outcome' },
                      { key: 'duration_ms', content: 'Duration ms' },
                      { key: 'created_at', content: 'Created at' },
                    ],
                  }}
                  rows={ledgerRows}
                />
              ) : (
                // The disclosure is open but there is nothing raw to show yet.
                <EmptyState
                  header="No raw ledger rows"
                  description="Load the ledger to inspect raw event payloads and ARIs."
                  primaryAction={actionButtonElement({
                    actionId: 'ledger',
                    busyAction,
                    onClick: () => runAction('ledger', viewLedger),
                    children: 'View ledger',
                  })}
                />
              )
            )}
            {rollbackStatusMessage}
          </Stack>
        </TabPanel>

        {/* ---- Tab 4: Admin & Demo ---- */}
        <TabPanel>
          <Stack space="space.200" grow="fill">
            <Box xcss={sectionCardXcss}>
              <Stack space="space.100">
                <Heading size="small">Emergency Kill Switch</Heading>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge appearance={halted === null ? 'default' : halted ? 'removed' : 'success'}>
                    {halted === null ? 'STATUS UNKNOWN' : halted ? 'HALTED' : 'Running normally'}
                  </Lozenge>
                  <Text size="small" color="color.text.subtle">
                    {halted === true ? 'Writes are being refused.' : 'Writes allowed when approved.'}
                  </Text>
                </Inline>
                <Text size="small">
                  Immediately stops all planned executions across this site without erasing audit history.
                </Text>
                <Inline space="space.100" shouldWrap>
                  <ActionButton
                    actionId="halt"
                    busyAction={busyAction}
                    appearance="danger"
                    onClick={() => runAction('halt', toggleHalt)}
                  >
                    {halted ? 'Resume Landfall' : 'Halt Landfall'}
                  </ActionButton>
                  <ActionButton
                    actionId="halt-refresh"
                    busyAction={busyAction}
                    onClick={() => runAction('halt-refresh', refreshHaltStatus)}
                  >
                    Refresh status
                  </ActionButton>
                </Inline>
              </Stack>
            </Box>

            <Box xcss={sectionCardXcss}>
              <Stack space="space.100">
                <Heading size="small">Approval Controls</Heading>
                <Text size="small">
                  A HIGH blast-radius plan can require a second approver. This stays OFF by default,
                  so REQUESTER_ONLY remains the policy and a solo tester is never blocked.
                </Text>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge appearance={approvalControls.escalateHighBlastRadius ? 'moved' : 'default'}>
                    {`Auto-escalate: ${approvalControls.escalateHighBlastRadius ? 'ON' : 'OFF'}`}
                  </Lozenge>
                  <Text size="small" color="color.text.subtle">
                    {`Base policy: ${approvalControls.basePolicy}`}
                  </Text>
                </Inline>
                {/* Controlled Toggle: flipping it saves to KVS immediately,
                    so there is no Save button and the change survives a
                    reload (get-approval-controls re-reads it on mount). */}
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Toggle
                    id="lf-escalate-high-blast"
                    name="escalateHighBlastRadius"
                    isChecked={approvalControls.escalateHighBlastRadius}
                    isDisabled={isBusy}
                    onChange={toggleEscalation}
                  />
                  <Label labelFor="lf-escalate-high-blast">
                    Auto-escalate HIGH blast radius to Independent approval
                  </Label>
                </Inline>
              </Stack>
            </Box>

            <Box xcss={sectionCardXcss}>
              <Stack space="space.100">
                <Heading size="small">Sandbox Demo &amp; Diagnostics</Heading>
                <Text size="small">
                  Create or clean up a sample conflicting ticket, blocker, and two Confluence docs
                  to test Landfall safely.
                </Text>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge appearance="default">{`Trust level: ${trust ? trust.level : 'UNKNOWN'}`}</Lozenge>
                  {trust ? (
                    <Text size="small" color="color.text.subtle">{trustCaption(trust)}</Text>
                  ) : (
                    <Text size="small" color="color.text.subtle">No trust summary loaded.</Text>
                  )}
                </Inline>
                <ActionButton
                  actionId="trust"
                  busyAction={busyAction}
                  appearance="link"
                  onClick={() => runAction('trust', refreshTrustStatus)}
                >
                  Refresh trust level
                </ActionButton>
                <Inline space="space.100" shouldWrap>
                  <ActionButton
                    actionId="seed"
                    busyAction={busyAction}
                    onClick={() => runAction('seed', seedDemoData)}
                  >
                    Seed demo data
                  </ActionButton>
                  <ActionButton
                    actionId="purge"
                    busyAction={busyAction}
                    onClick={() => runAction('purge', purgeDemoData)}
                  >
                    Purge demo data
                  </ActionButton>
                  <ActionButton
                    actionId="selftest"
                    busyAction={busyAction}
                    onClick={() => runAction('selftest', runLedgerSelfTest)}
                  >
                    Run ledger self-test
                  </ActionButton>
                </Inline>
              </Stack>
            </Box>
          </Stack>
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

ForgeReconciler.render(<MissionControl />);
