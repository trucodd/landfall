// Spec Sync surface (src/frontend/spec-sync/index.jsx).
// The stub is replaced by a real panel with two actions:
//   - "Export this run's ledger": invokes export-ledger with an empty input;
//     the dispatcher resolves the latest run for the account.
//   - "Pre-flight linked issues": invokes assemble-context for the current
//     issue; the resulting bundle summary (runId and per-section counts) is
//     displayed.
// Only the useState hook is imported from 'react'; the React default and
// StrictMode are deliberately not used (the stub used them).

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

// Turn an export-ledger dispatcher result into one readable line. The result
// is either a success (page created or replayed) or an error object.
function describeExport(result) {
  if (!result) return 'not run';
  if (result.error) return `Error: ${result.error}`;
  if (!result.ok) return `Action did not succeed: ${JSON.stringify(result)}`;
  if (result.replayed) {
    return `Evidence page ${result.pageId || 'unknown'} already exists (run ${result.runId || 'unknown'}).`;
  }
  return `Evidence page ${result.pageId || 'unknown'} created (url: ${result.url || 'none'}).`;
}

// Turn an assemble-context dispatcher result into one readable line: the
// bundle's runId and the row count of each section.
function describePreflight(result, pageId) {
  if (!result) return 'not run';
  if (result.error) return `Error: ${result.error}`;
  if (!result.ok) return `Action did not succeed: ${JSON.stringify(result)}`;
  const bundle = result.bundle;
  if (!bundle) return 'No bundle in result.';
  const counts = Object.entries(bundle.sections || {})
    .map(([name, count]) => `${name} ${count}`)
    .join(', ');
  let summary = `Run ${bundle.runId || 'unknown'}; sections: ${counts || 'none'}.`;
  if (pageId) summary = `Linked issues for page ${pageId}: ${summary}`;
  return summary;
}

export function SpecSync() {
  const productContext = useProductContext();
  // The current issue key feeds assemble-context.
  const issueKey = productContext?.extension?.issue?.key || null;
  // The page's own id comes from the product context; it is shown with the
  // pre-flight summary but is not part of the assemble-context input.
  const pageId = productContext?.extension?.content?.id || null;

  const [exportResult, setExportResult] = useState(null);
  const [preflightResult, setPreflightResult] = useState(null);

  // "Export this run's ledger": input is empty, so the dispatcher resolves
  // the latest run id for the account.
  const runExport = async () => {
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'export-ledger',
        input: {},
      });
      setExportResult(result);
    } catch (error) {
      setExportResult({ ok: false, error: error?.message || String(error) });
    }
  };

  // "Pre-flight linked issues": assemble the context bundle for the current
  // issue; the linked issues arrive through the bundle's sections.
  const runPreflight = async () => {
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'assemble-context',
        input: { issueKey },
      });
      setPreflightResult(result);
    } catch (error) {
      setPreflightResult({ ok: false, error: error?.message || String(error) });
    }
  };

  return (
    <Stack>
      <Heading>Spec Sync</Heading>
      <Text>
        Export the latest run ledger as a Confluence evidence page, or
        assemble the context bundle for the current issue to surface its
        linked issues.
      </Text>
      <Button onClick={runExport}>{'Export this run\'s ledger'}</Button>
      <Button onClick={runPreflight}>Pre-flight linked issues</Button>

      {exportResult && (
        <SectionMessage appearance={exportResult.ok === false ? 'error' : 'success'}>
          <Text>{describeExport(exportResult)}</Text>
        </SectionMessage>
      )}
      {preflightResult && (
        <SectionMessage appearance={preflightResult.ok === false ? 'error' : 'success'}>
          <Text>{describePreflight(preflightResult, pageId)}</Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<SpecSync />);

