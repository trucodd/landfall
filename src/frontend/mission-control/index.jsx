import React, { useState } from 'react';
import ForgeReconciler, {
  Button,
  Heading,
  SectionMessage,
  Stack,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const SELFTEST_RUN_ID = 'lfl-synthetic-1';
const SELFTEST_ISSUE_ARI = 'ari:cloud:jira::issue/DEMO-1';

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

  const runId = plan?.runId || verdict?.runId || bundle?.runId || null;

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

  const policyFinding = bundle?.findings?.find((item) => item.check === 'DATA_POLICY');
  const policyBlocked = policyFinding?.anyContentBlocked === true;

  return (
    <Stack>
      <Heading>Mission Control</Heading>
      <Text>
        Context bundle, GO score, plan diff, approval card and ledger for{' '}
        {issueKey || 'the current issue'}.
      </Text>
      <Button onClick={assembleContext}>Assemble context</Button>
      <Button onClick={runPreflight}>Run pre-flight</Button>
      <Button onClick={approvePlan}>Approve plan</Button>
      <Button onClick={executePlan}>Execute plan</Button>
      <Button onClick={runRollback}>Rollback run</Button>
      <Button onClick={runLedgerSelfTest}>Run ledger self-test</Button>
      <Button onClick={seedDemoData}>Seed demo data</Button>
      <Button onClick={purgeDemoData}>Purge demo data</Button>
      <Text>{status}</Text>

      {bundle && (
        <Stack>
          <Heading>Context bundle</Heading>
          <Text>Captured {bundle.capturedAt} for {bundle.issueKey || 'this issue'}.</Text>
          {Object.entries(bundle.sections).map(([name, rows]) => (
            <Text key={name}>{`${name}: ${rows.length} row(s)`}</Text>
          ))}
          <Text>{`Sources cited: ${bundle.sources.length} ARI(s)`}</Text>
          {bundle.findings
            ?.filter((finding) => finding.check === 'TWG_ERROR' || finding.check === 'EMPTY_BUNDLE' || finding.check === 'BUNDLE_LOSS')
            .map((finding, index) => (
              <SectionMessage appearance="warning" key={`${finding.check}-${index}`}>
                <Text>{finding.summary || finding.check}</Text>
              </SectionMessage>
            ))}
          {bundle.unverified && !bundle.findings?.some((finding) => finding.summary) && (
            <SectionMessage appearance="warning">
              <Text>
                This bundle is unverified: some sections may be missing because
                of permissions or organisation policy, not because no related
                work exists.
              </Text>
            </SectionMessage>
          )}
          {policyBlocked && (
            <SectionMessage appearance="warning">
              <Text>
                Some content is blocked by your organisation&apos;s data
                security policy. Ask an administrator if results look incomplete.
              </Text>
            </SectionMessage>
          )}
        </Stack>
      )}

      {verdict && (
        <Stack>
          <Heading>Pre-flight verdict</Heading>
          <Text>{`${verdict.band} - ${verdict.score}/100`}</Text>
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
          {verdict.findings.map((item, index) => (
            <Text key={`${item.check}-${index}`}>
              {`${item.check} (${item.severity}, -${item.points}): ${item.summary}` +
                (item.recovery ? ` | Recovery: ${item.recovery.kind}` : '')}
            </Text>
          ))}
          <Text>
            {posted
              ? `Issue comment: ${posted.posted ? 'posted' : posted.replayed ? 'already present' : 'not posted'}`
              : 'Issue comment not yet posted.'}
          </Text>
        </Stack>
      )}

      {plan && (
        <Stack>
          <Heading>Action plan</Heading>
          <Text>{plan.summary}</Text>
          {plan.writes.map((step) => (
            <Text key={step.seq}>
              {`${step.seq}. ${step.type} (${step.product}, ${step.risk})` +
                (step.deferred ? ` - deferred: ${step.deferReason}` : '')}
            </Text>
          ))}
          <Text>
            Approval: {approval ? approval.state : 'not signed'} | single-use:{' '}
            {approval ? String(approval.control.singleUse) : 'n/a'}
          </Text>
          {execution && (
            <SectionMessage
              appearance={execution.ok ? 'success' : 'warning'}
            >
              <Text>{`Execution ${execution.state}: ${(execution.results || []).map((step) => `${step.seq}:${step.state}`).join(', ')}`}</Text>
            </SectionMessage>
          )}
          {rollback && (
            <SectionMessage
              appearance={rollback.ok ? 'success' : 'warning'}
            >
              <Text>{`Rollback run ${rollback.runId}: reversed ${rollback.reversed} write(s).`}</Text>
            </SectionMessage>
          )}
        </Stack>
      )}

      <Text>
        Click the self-test twice: the second run replays from the idempotency
        cache. Check lf_runs and lf_ledger_events in the Developer Console.
      </Text>
    </Stack>
  );
}

ForgeReconciler.render(<MissionControl />);
