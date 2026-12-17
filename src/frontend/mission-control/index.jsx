import React, { useState } from 'react';
import ForgeReconciler, {
  Button,
  DynamicTable,
  Heading,
  Lozenge,
  SectionMessage,
  Stack,
  Tag,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const SELFTEST_RUN_ID = 'lfl-synthetic-1';
const SELFTEST_ISSUE_ARI = 'ari:cloud:jira::issue/DEMO-1';

function bandAppearance(band) {
  if (band === 'GO') return 'success';
  if (band === 'CONDITIONAL_GO') return 'moved';
  if (band === 'NO_GO') return 'removed';
  return 'default';
}

function bandLabel(band) {
  if (band === 'GO') return 'GO';
  if (band === 'CONDITIONAL_GO') return 'CONDITIONAL GO';
  if (band === 'NO_GO') return 'NO-GO';
  return 'READY';
}

function pageIdFromAri(ari) {
  const match = String(ari || '').match(/ari:cloud:confluence::page\/(\d+)/);
  return match ? match[1] : null;
}

function firstEvidence(ariList) {
  return Array.isArray(ariList) && ariList.length > 0 ? String(ariList[0]) : null;
}

function asText(value) {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function cell(key, content) {
  return { key, content };
}

function row(key, cells) {
  return { key, cells };
}

export function MissionControl() {
  const productContext = useProductContext();
  const issueKey = productContext?.extension?.issue?.key || null;

  const [status, setStatus] = useState('Ready.');
  const [bundle, setBundle] = useState(null);
  const [verdict, setVerdict] = useState(null);
  const [posted, setPosted] = useState(null);
  const [plan, setPlan] = useState(null);
  const [approval, setApproval] = useState(null);
  const [execution, setExecution] = useState(null);
  const [rollback, setRollback] = useState(null);
  const [ledger, setLedger] = useState(null);
  const [exportResult, setExportResult] = useState(null);
  const [halted, setHalted] = useState(null);

  const runId = plan?.runId || verdict?.runId || bundle?.runId || null;

  const runLedgerSelfTest = async () => {
    setStatus('Running ledger self-test...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'seed-synthetic-run',
        input: { runId: SELFTEST_RUN_ID, issueAri: SELFTEST_ISSUE_ARI },
      });
      console.log('Landfall ledger self-test:', result);
      setStatus(`Self-test OK: ${JSON.stringify(result)}`);
    } catch (error) {
      console.error('Landfall ledger self-test failed:', error.message);
      setStatus(`Self-test error: ${error.message}`);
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
      setStatus(`Bundle captured for run ${result.bundle.runId}.`);
    } catch (error) {
      console.error('Landfall context assembly failed:', error.message);
      setStatus(`Assembly error: ${error.message}`);
    }
  };

  const runPreflight = async () => {
    setStatus('Running deterministic pre-flight...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'preflight-check',
        input: bundle ? { runId: bundle.runId, issueKey } : { issueKey },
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
      setExecution(null);
      setStatus(
        `Pre-flight ${result.verdict.band} (${result.verdict.score}/100); ` +
        `comment ${comment.posted ? 'posted' : comment.replayed ? 'already present' : 'not posted'}; ` +
        `${drafted.plan.writes.length} writes planned.`
      );
    } catch (error) {
      console.error('Landfall pre-flight failed:', error.message);
      setStatus(`Pre-flight error: ${error.message}`);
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
      setStatus(`Approval ${result.approval.state}; expires ${result.approval.control.expiresAt}.`);
    } catch (error) {
      console.error('Landfall approval failed:', error.message);
      setStatus(`Approval error: ${error.message}`);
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
      setStatus(`Execution ${result.state}: ${(result.results || []).map((step) => step.state).join(', ')}.`);
    } catch (error) {
      console.error('Landfall execution failed:', error.message);
      setStatus(`Execution error: ${error.message}`);
    }
  };

  const runRollback = async () => {
    setStatus('Executing rollback run...');
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'rollback-run',
        input: { runId },
      });
      setRollback(result);
      setStatus(`Rollback run ${result.runId}: reversed ${result.reversed} write(s).`);
    } catch (error) {
      console.error('Landfall rollback failed:', error.message);
      setStatus(`Rollback error: ${error.message}`);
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
        : `Seed: ${result.reason || 'no change'}.`);
    } catch (error) {
      console.error('Landfall demo seed failed:', error.message);
      setStatus(`Seed error: ${error.message}`);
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
        : `Purge: ${result.reason || `${result.remaining || 0} remaining`}.`);
    } catch (error) {
      console.error('Landfall demo purge failed:', error.message);
      setStatus(`Purge error: ${error.message}`);
    }
  };

  const viewLedger = async () => {
    if (!runId) {
      setStatus('No run id yet; run pre-flight first.');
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
      // Always surface a visible outcome, including the empty-ledger case.
      setStatus(`Ledger loaded for ${runId}: ${count} event(s), run state ${runState}.`);
    } catch (error) {
      console.error('Landfall ledger load failed:', error);
      const message = error?.message || String(error);
      setStatus(`Ledger error for ${runId}: ${message}`);
    }
  };

  const exportEvidence = async () => {
    if (!runId) {
      setStatus('No run id yet; run pre-flight first.');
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
        setStatus(`Export failed for ${runId}: ${result?.detail || result?.error || 'unknown error'}.`);
        return;
      }
      setStatus(result.replayed
        ? `Evidence already exported for ${runId} (page ${result.pageId || 'unknown'}).`
        : `Evidence exported for ${runId} (page ${result.pageId || 'unknown'}).`);
    } catch (error) {
      console.error('Landfall evidence export failed:', error);
      const message = error?.message || String(error);
      setStatus(`Export error for ${runId}: ${message}`);
    }
  };

  const refreshHaltStatus = async () => {
    try {
      const result = await invoke('landfall-dispatch', { actionKey: 'get-halt-status', input: {} });
      setHalted(Boolean(result?.halted));
      setStatus(result?.halted ? 'Kill switch is ON (executions halted).' : 'Kill switch is OFF.');
    } catch (error) {
      setStatus(`Halt status error: ${error?.message || String(error)}`);
    }
  };

  const toggleHalt = async () => {
    const nextAction = halted ? 'resume-landfall' : 'halt-landfall';
    setStatus(halted ? 'Resuming Landfall...' : 'Halting Landfall...');
    try {
      const result = await invoke('landfall-dispatch', { actionKey: nextAction, input: {} });
      setHalted(Boolean(result?.halted));
      setStatus(result?.halted ? 'Kill switch ON: executions will be refused (ledger preserved).' : 'Kill switch OFF: executions allowed.');
    } catch (error) {
      setStatus(`Kill switch error: ${error?.message || String(error)}`);
    }
  };

  // Recovery actions wired to the engine's typed recovery kinds.
  // Each action is invoked with human consent via an explicit button click.
  const applyRecovery = async (finding, chosenAri = null) => {
    const kind = finding?.recovery?.kind;
    try {
      if (kind === 'RESOLVE_CONFLICT') {
        const ari = chosenAri || firstEvidence(finding.evidence) || firstEvidence(finding?.recovery?.payload?.sources);
        if (!ari) {
          setStatus('Cannot record decision: no source ARI in the finding evidence.');
          return;
        }
        setStatus(`Recording canonical decision: ${ari}...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'record-decision',
          input: { runId, issueKey, ari },
        });
        setStatus(result.replayed ? `Decision already recorded for ${ari}.` : `Canonical decision recorded for ${ari}. Re-run pre-flight.`);
      } else if (kind === 'APPLY_CRITERIA') {
        let criteria = Array.isArray(finding?.recovery?.payload?.draft) ? finding.recovery.payload.draft : [];
        if (criteria.length === 0) {
          // P9-9: ask the deterministic draft-criteria action for a bundle-aware draft.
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
            // Fall back to a minimal safe placeholder.
          }
        }
        if (criteria.length === 0) criteria = ['Acceptance criteria to be defined'];
        setStatus(`Applying ${criteria.length} acceptance criteria...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'apply-criteria',
          input: { runId, issueKey, criteria },
        });
        setStatus(result.replayed
          ? 'Acceptance criteria already applied.'
          : `Applied ${result.count || criteria.length} acceptance criteria (drafted). Re-run pre-flight.`);
      } else if (kind === 'LINK_SPEC') {
        const spec = (bundle?.sections?.specs || [])[0];
        const pageId = pageIdFromAri(spec?.id) || pageIdFromAri(spec?.url);
        if (!pageId) {
          setStatus('Cannot link spec: no Confluence page id found in the bundle sources. Use a page link with a numeric id.');
          return;
        }
        setStatus(`Linking spec page ${pageId}...`);
        const result = await invoke('landfall-dispatch', {
          actionKey: 'link-spec',
          input: { runId, issueKey, pageId, title: spec?.title || undefined },
        });
        setStatus(result.replayed ? `Spec page ${pageId} already linked.` : `Spec page ${pageId} linked. Re-run pre-flight.`);
      } else {
        setStatus(`No automatic recovery action for ${kind || 'this finding'}.`);
      }
    } catch (error) {
      console.error('Landfall recovery action failed:', error.message);
      setStatus(`Recovery error: ${error.message}`);
    }
  };

  const policyFinding = bundle?.findings?.find((item) => item.check === 'DATA_POLICY');
  const policyBlocked = policyFinding?.anyContentBlocked === true;

  // ---- table builders (pure render helpers) ----
  const sectionRows = Object.entries(bundle?.sections || {}).map(([name, rowsValue]) =>
    row(name, [cell('section', name), cell('count', String((rowsValue || []).length))])
  );

  const sourceRows = (bundle?.sources || []).map((ari, index) =>
    row(`${ari}-${index}`, [
      cell('ari', String(ari)),
      cell('capturedAt', bundle?.capturedAt || '-'),
    ])
  );

  const specTitleForAri = (ari) => {
    const specs = bundle?.sections?.specs || [];
    const match = specs.find((s) => s?.id === ari || s?.ari === ari);
    if (match?.title) return match.title;
    const pageId = pageIdFromAri(ari);
    return pageId ? `page ${pageId}` : String(ari);
  };

  const findingRows = (verdict?.findings || []).map((item, index) => {
    const kind = item?.recovery?.kind;
    let recoveryContent = 'No recovery action.';
    if (kind === 'RESOLVE_CONFLICT') {
      const aris = (Array.isArray(item.evidence) && item.evidence.length > 0)
        ? item.evidence
        : (Array.isArray(item?.recovery?.payload?.sources) ? item.recovery.payload.sources : []);
      recoveryContent = aris.length > 0 ? (
        <Stack>
          <Text>Choose canonical source:</Text>
          {aris.map((ari) => (
            <Button key={String(ari)} onClick={() => applyRecovery(item, String(ari))}>
              {`Use ${specTitleForAri(ari)}`}
            </Button>
          ))}
        </Stack>
      ) : (
        <Button onClick={() => applyRecovery(item)}>Choose canonical source</Button>
      );
    } else if (kind === 'APPLY_CRITERIA') {
      recoveryContent = (
        <Button onClick={() => applyRecovery(item)}>Apply drafted criteria</Button>
      );
    } else if (kind === 'LINK_SPEC') {
      recoveryContent = (
        <Button onClick={() => applyRecovery(item)}>Link spec</Button>
      );
    } else if (kind === 'RESOLVE_BLOCKER') {
      recoveryContent = 'Guidance: resolve the blocking issue, then re-run pre-flight.';
    } else if (kind === 'NARROW_PLAN') {
      recoveryContent = 'Guidance: narrow the plan (fewer writes/products or lower risk), then re-run pre-flight.';
    } else if (kind) {
      recoveryContent = `Guidance: ${kind}.`;
    }

    return row(`${item.check}-${index}`, [
      cell('check', item.check || '-'),
      cell('severity', item.severity || '-'),
      cell('points', String(item.points ?? 0)),
      cell('summary', item.summary || '-'),
      cell('evidence', (item.evidence || []).length > 0 ? item.evidence.join(', ') : '-'),
      cell('recovery', recoveryContent),
    ]);
  });

  const planRows = (plan?.writes || []).map((step) => {
    const deferred = Boolean(step.deferred);
    const diffText = asText(step.diff);
    return row(String(step.seq), [
      cell('seq', String(step.seq)),
      cell('type', (
        <Stack>
          <Text>{step.type}</Text>
          {deferred ? <Tag text="DEFERRED" /> : null}
        </Stack>
      )),
      cell('product', step.product || '-'),
      cell('risk', step.risk || '-'),
      cell('target', step.target || '-'),
      cell('diff', deferred ? `${diffText} (deferred: ${step.deferReason || 'no reason'})` : diffText),
    ]);
  });

  const ledgerRows = (ledger?.events || []).map((event, index) =>
    row(String(event.event_id || index), [
      cell('seq', String(event.seq ?? '-')),
      cell('event_type', event.event_type || '-'),
      cell('outcome', event.outcome || '-'),
      cell('duration_ms', event.duration_ms === null || event.duration_ms === undefined ? '-' : String(event.duration_ms)),
      cell('created_at', event.created_at || '-'),
    ])
  );

  const scoreValue = verdict ? Math.max(0, Math.min(100, Number(verdict.score) || 0)) / 100 : 0;

  return (
    <Stack>
      <Heading size="large">Mission Control</Heading>
      <Text>
        Governed delivery for {issueKey || 'the current issue'}. Assemble context, run pre-flight, approve, execute, and review the ledger.
      </Text>

      <Stack>
        <Heading size="small">Status</Heading>
        <Stack>
          <Lozenge appearance={bandAppearance(verdict?.band)}>{bandLabel(verdict?.band)}</Lozenge>
          <Text>
            {verdict ? `Score ${verdict.score}/100` : 'No verdict yet. Run pre-flight to compute a GO score.'}
          </Text>
          <Text>{verdict ? `Progress: ${Math.round(scoreValue * 100)}%` : 'Progress: -'}</Text>
          <Text>{status}</Text>
        </Stack>
      </Stack>

      <Stack>
        <Heading size="small">Pre-flight</Heading>
        <Stack>
          <Button onClick={assembleContext}>Assemble context</Button>
          <Button onClick={runPreflight}>Run pre-flight</Button>
        </Stack>
      </Stack>

      {bundle && (
        <Stack>
          <Heading size="small">Context bundle</Heading>
          <Text>Captured {bundle.capturedAt} for {bundle.issueKey || 'this issue'} (run {bundle.runId}).</Text>
          <DynamicTable
            head={{
              cells: [
                { key: 'section', content: 'Section' },
                { key: 'count', content: 'Rows' },
              ],
            }}
            rows={sectionRows}
          />
          <Text>{`Sources cited: ${(bundle.sources || []).length} ARI(s)`}</Text>
          <DynamicTable
            head={{
              cells: [
                { key: 'ari', content: 'Source ARI' },
                { key: 'capturedAt', content: 'Captured at' },
              ],
            }}
            rows={sourceRows}
          />
          {(bundle.findings || [])
            .filter((finding) => finding.check === 'TWG_ERROR' || finding.check === 'EMPTY_BUNDLE' || finding.check === 'BUNDLE_LOSS')
            .map((finding, index) => (
              <SectionMessage appearance="warning" key={`${finding.check}-${index}`}>
                <Text>{finding.summary || finding.check}</Text>
              </SectionMessage>
            ))}
          {bundle.unverified && !(bundle.findings || []).some((finding) => finding.summary) && (
            <SectionMessage appearance="warning">
              <Text>
                This bundle is unverified: some sections may be missing because of permissions or organisation policy, not because no related work exists.
              </Text>
            </SectionMessage>
          )}
          {policyBlocked && (
            <SectionMessage appearance="warning">
              <Text>
                Some content is blocked by your organisation&apos;s data security policy. Ask an administrator if results look incomplete.
              </Text>
            </SectionMessage>
          )}
        </Stack>
      )}

      {verdict && (
        <Stack>
          <Heading size="small">Pre-flight verdict</Heading>
          <Text>{`${bandLabel(verdict.band)} - ${verdict.score}/100`}</Text>
          <SectionMessage
            appearance={
              verdict.band === 'GO'
                ? 'success'
                : verdict.band === 'CONDITIONAL_GO'
                  ? 'warning'
                  : 'error'
            }
          >
            <Text>
              {verdict.band === 'NO_GO'
                ? 'Writes are blocked. Use the recovery actions below, then re-run pre-flight.'
                : verdict.band === 'CONDITIONAL_GO'
                  ? 'A human must approve each deducted check before execution.'
                  : 'The plan passes the deterministic gate; approval is still required to execute.'}
            </Text>
          </SectionMessage>
          <DynamicTable
            head={{
              cells: [
                { key: 'check', content: 'Check' },
                { key: 'severity', content: 'Severity' },
                { key: 'points', content: 'Points' },
                { key: 'summary', content: 'Summary' },
                { key: 'evidence', content: 'Evidence ARIs' },
                { key: 'recovery', content: 'Recovery' },
              ],
            }}
            rows={findingRows}
          />
          <Text>
            {posted
              ? `Issue comment: ${posted.posted ? 'posted' : posted.replayed ? 'already present' : 'not posted'}`
              : 'Issue comment not yet posted.'}
          </Text>
        </Stack>
      )}

      {plan && (
        <Stack>
          <Heading size="small">Approval card</Heading>
          <Text>Six elements: intent, actions, scope, risk, evidence, control.</Text>
          <Text>{`Intent: ${approval?.intent || plan?.summary || `Land ${issueKey || 'this issue'}`}`}</Text>
          <Text>{`Actions: ${(approval?.actions || plan?.writes?.map((step) => `${step.seq}: ${step.type} on ${step.target || 'issue'}`) || []).join(' | ') || '-'}`}</Text>
          <Text>{`Scope: run ${approval?.scope?.runId || runId || '-'}; targets ${(approval?.scope?.targets || []).join(', ') || '-'}; products ${(approval?.scope?.products || plan?.products || []).join(', ') || '-'}`}</Text>
          <Text>{`Risk: band ${approval?.risk?.band || verdict?.band || '-'}, score ${approval?.risk?.score ?? verdict?.score ?? '-'}, max tier ${approval?.risk?.maxTier || '-'}`}</Text>
          <Text>{`Evidence ARIs: ${(approval?.evidence || []).join(', ') || (verdict?.findings || []).flatMap((item) => item.evidence || []).join(', ') || '-'}`}</Text>
          <Text>{`Control: single-use ${approval?.control?.singleUse ?? true}, uses remaining ${approval?.control?.usesRemaining ?? 1}, expires ${approval?.control?.expiresAt || 'on approval'}`}</Text>
          <Text>{`Approval state: ${approval?.state || 'not signed'}`}</Text>
          <Button onClick={approvePlan}>Approve plan</Button>
        </Stack>
      )}

      {plan && (
        <Stack>
          <Heading size="small">Action plan (dry run)</Heading>
          <Text>{plan.summary}</Text>
          <DynamicTable
            head={{
              cells: [
                { key: 'seq', content: 'Seq' },
                { key: 'type', content: 'Type' },
                { key: 'product', content: 'Product' },
                { key: 'risk', content: 'Risk' },
                { key: 'target', content: 'Target' },
                { key: 'diff', content: 'Diff' },
              ],
            }}
            rows={planRows}
          />
          <Button onClick={executePlan}>Execute plan</Button>
          {execution && (
            <SectionMessage appearance={execution.ok ? 'success' : 'warning'}>
              <Text>{`Execution ${execution.state}: ${(execution.results || []).map((step) => `${step.seq}:${step.state}`).join(', ')}`}</Text>
            </SectionMessage>
          )}
          <Button onClick={runRollback}>Rollback run</Button>
          {rollback && (
            <SectionMessage appearance={rollback.ok ? 'success' : 'warning'}>
              <Text>{`Rollback run ${rollback.runId}: reversed ${rollback.reversed} write(s).`}</Text>
            </SectionMessage>
          )}
        </Stack>
      )}

      <Stack>
        <Heading size="small">Ledger timeline</Heading>
        <Text>{`Run: ${runId || '(none)'}${ledger?.run?.state ? ` | state ${ledger.run.state}` : ''}${ledger?.run?.verdict ? ` | verdict ${ledger.run.verdict}` : ''}${ledger ? ` | events ${(ledger.events || []).length}` : ' | not loaded'}`}</Text>
        <Stack>
          <Button onClick={viewLedger}>View ledger</Button>
          <Button onClick={exportEvidence}>Export evidence</Button>
        </Stack>
        {exportResult && (
          <SectionMessage appearance="success">
            <Text>{`Evidence ${exportResult.replayed ? 'already exported' : 'exported'} for ${exportResult.runId || runId}. Page: ${exportResult.pageId || 'unknown'}${exportResult.url ? ` (${exportResult.url})` : ''}.`}</Text>
          </SectionMessage>
        )}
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
        {ledgerRows.length === 0 ? <Text>{ledger ? `No ledger events recorded for this run.` : 'No ledger events loaded yet. Click "View ledger".'}</Text> : null}
      </Stack>

      <SectionMessage appearance="information">
        <Stack>
          <Heading size="small">Demo & diagnostics</Heading>
          <Text>Seed or purge the full demo dataset, or run the ledger self-test. These are operator tools, separate from the governed delivery flow.</Text>
          <Stack>
            <Button onClick={seedDemoData}>Seed demo data</Button>
            <Button onClick={purgeDemoData}>Purge demo data</Button>
            <Button onClick={runLedgerSelfTest}>Run ledger self-test</Button>
          </Stack>
          <Heading size="small">Kill switch</Heading>
          <Text>{halted === null ? 'Kill switch status: unknown.' : (halted ? 'Kill switch: ON (executions refused, ledger preserved).' : 'Kill switch: OFF.')}</Text>
          <Stack>
            <Button onClick={refreshHaltStatus}>Refresh halt status</Button>
            <Button onClick={toggleHalt}>{halted ? 'Resume Landfall' : 'Halt Landfall'}</Button>
          </Stack>
        </Stack>
      </SectionMessage>

      <Text>
        Tip: View ledger twice after a write to confirm idempotent replays; the second execution replays from the idempotency cache.
      </Text>
    </Stack>
  );
}

ForgeReconciler.render(<MissionControl />);


