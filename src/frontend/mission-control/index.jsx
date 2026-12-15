import React, { useState } from 'react';
import ForgeReconciler, { Button, Heading, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const SELFTEST_RUN_ID = 'lfl-synthetic-1';
const SELFTEST_ISSUE_ARI = 'ari:cloud:jira::issue/DEMO-1';

export function MissionControl() {
  const [status, setStatus] = useState('Ready.');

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

  return (
    <Stack>
      <Heading>Mission Control</Heading>
      <Text>
        Context bundle, GO score, plan diff, approval card and ledger for the
        current issue.
      </Text>
      <Button onClick={runLedgerSelfTest}>Run ledger self-test</Button>
      <Text>{status}</Text>
      <Text>
        Click twice: the second run replays from the idempotency cache. Check
        lf_runs and lf_ledger_events in the Developer Console schema viewer.
      </Text>
    </Stack>
  );
}

ForgeReconciler.render(<MissionControl />);
