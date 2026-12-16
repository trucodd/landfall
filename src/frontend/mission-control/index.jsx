import React, { useState } from 'react';
import ForgeReconciler, {
  Button,
  Heading,
  SectionMessage,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const SELFTEST_RUN_ID = 'lfl-synthetic-1';
const SELFTEST_ISSUE_ARI = 'ari:cloud:jira::issue/DEMO-1';

export function MissionControl() {
  const [status, setStatus] = useState('Ready.');
  const [bundle, setBundle] = useState(null);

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
        input: {},
      });
      setBundle(result.bundle);
      setStatus(`Bundle captured for run ${result.bundle.runId}.`);
    } catch (error) {
      console.error('Landfall context assembly failed:', error.message);
      setStatus(`Assembly error: ${error.message}`);
    }
  };

  // A DATA_POLICY finding is rendered as a visible warning. Atlassian's guide
  // explicitly recommends telling users that results may be incomplete
  // because of their organisation's policy, not the app itself [S60].
  const policyFinding = bundle?.findings?.find((item) => item.check === 'DATA_POLICY');
  const policyBlocked = policyFinding?.anyContentBlocked === true;

  return (
    <Stack>
      <Heading>Mission Control</Heading>
      <Text>
        Context bundle, GO score, plan diff, approval card and ledger for the
        current issue.
      </Text>
      <Button onClick={assembleContext}>Assemble context</Button>
      <Button onClick={runLedgerSelfTest}>Run ledger self-test</Button>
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

      <Text>
        Click the self-test twice: the second run replays from the idempotency
        cache. Check lf_runs and lf_ledger_events in the Developer Console.
      </Text>
    </Stack>
  );
}

ForgeReconciler.render(<MissionControl />);
