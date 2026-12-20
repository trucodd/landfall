// Spec Sync surface (src/frontend/spec-sync/index.jsx).
//
// Frontend-only redesign to match the new Mission Control layout. Both actions
// still call the exact same `landfall-dispatch` verbs with the exact same
// inputs — there are no resolver, manifest, scope or schema changes here.
//
//   - "Export this run's ledger" invokes export-ledger with an empty input;
//     the dispatcher resolves the latest run for the account.
//   - "Pre-flight linked issues" invokes assemble-context for the current
//     issue; the resulting bundle summary is shown as a compact table.
//
// Only the useState hook is imported from 'react'; React default and
// StrictMode are deliberately not used.

import React, { useState } from 'react';
import ForgeReconciler, {
  Box,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  xcss,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { ActionButton, actionButtonElement } from '../shared/action-button';

// Same card treatment as Mission Control so both surfaces feel like one product.
const headerCardXcss = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: '1px',
  borderRadius: '8px',
  padding: 'space.200',
  backgroundColor: 'color.background.neutral.subtle',
});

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

// Turn an assemble-context dispatcher result into a short headline.
function describePreflight(result, pageId) {
  if (!result) return 'not run';
  if (result.error) return `Error: ${result.error}`;
  if (!result.ok) return `Action did not succeed: ${JSON.stringify(result)}`;
  const bundle = result.bundle;
  if (!bundle) return 'No bundle in result.';
  let summary = `Run ${bundle.runId || 'unknown'}; context assembled.`;
  if (pageId) summary = `Linked issues for page ${pageId}: ${summary}`;
  return summary;
}

// DynamicTable helpers for the per-section counts table.
function cell(key, content) {
  return { key, content };
}

function row(key, cells) {
  return { key, cells };
}

export function SpecSync() {
  const productContext = useProductContext();
  // The current issue key feeds assemble-context.
  const issueKey = productContext?.extension?.issue?.key || null;
  // The page's own id comes from the product context and is shown in the badge.
  const pageId = productContext?.extension?.content?.id || null;

  const [exportResult, setExportResult] = useState(null);
  const [preflightResult, setPreflightResult] = useState(null);
  // Which action is in flight, or null. The clicked action shows the native
  // LoadingButton spinner and the other one is disabled until it settles.
  const [busyAction, setBusyAction] = useState(null);

  const runAction = async (actionId, action) => {
    if (busyAction !== null) return;
    setBusyAction(actionId);
    try {
      await action();
    } finally {
      setBusyAction(null);
    }
  };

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

  // A compact Section / Rows table replaces a paragraph of comma-separated counts.
  const sectionRows = Object.entries(preflightResult?.bundle?.sections || {}).map(([name, rowsValue]) =>
    row(name, [
      cell('section', name),
      cell('count', String((rowsValue || []).length)),
    ])
  );

  return (
    <Stack space="space.200">
      <Box xcss={headerCardXcss}>
        <Inline space="space.200" alignBlock="center" spread shouldWrap>
          <Stack space="space.050">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Heading size="medium">Spec Sync</Heading>
              <Lozenge appearance="information">{pageId ? `Page ${pageId}` : 'CONFLUENCE'}</Lozenge>
              {/* Small busy indicator while an action is in flight. */}
              {busyAction && <Spinner size="small" label="Action in progress" />}
            </Inline>
            <Text size="small" color="color.text.subtle">
              Export the latest ledger as evidence, or pre-flight the issues linked to this spec.
            </Text>
          </Stack>
          <Inline space="space.100" shouldWrap>
            <ActionButton
              actionId="export"
              busyAction={busyAction}
              onClick={() => runAction('export', runExport)}
            >
              Export this run&apos;s ledger
            </ActionButton>
            <ActionButton
              actionId="preflight"
              busyAction={busyAction}
              appearance="primary"
              onClick={() => runAction('preflight', runPreflight)}
            >
              Pre-flight linked issues
            </ActionButton>
          </Inline>
        </Inline>
      </Box>

      {/* Nothing run yet: an empty state with the real actions, instead of a
          blank page below the header. */}
      {!exportResult && !preflightResult && (
        <EmptyState
          header="Nothing to show yet"
          description="Export the latest audit ledger as evidence, or assemble the context for the issues linked to this spec page."
          primaryAction={actionButtonElement({
            actionId: 'preflight',
            busyAction,
            appearance: 'primary',
            onClick: () => runAction('preflight', runPreflight),
            children: 'Pre-flight linked issues',
          })}
          secondaryAction={actionButtonElement({
            actionId: 'export',
            busyAction,
            onClick: () => runAction('export', runExport),
            children: "Export this run's ledger",
          })}
        />
      )}

      {exportResult && (
        <SectionMessage appearance={exportResult.ok === false ? 'error' : 'success'}>
          <Text>{describeExport(exportResult)}</Text>
        </SectionMessage>
      )}

      {preflightResult && (
        <Stack space="space.100">
          <SectionMessage appearance={preflightResult.ok === false ? 'error' : 'success'}>
            <Text>{describePreflight(preflightResult, pageId)}</Text>
          </SectionMessage>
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
        </Stack>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<SpecSync />);
