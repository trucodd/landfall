import React from 'react';
import ForgeReconciler, { Heading, Stack, Text } from '@forge/react';

export function SpecSync() {
  return (
    <Stack>
      <Heading>Spec Sync</Heading>
      <Text>Syncs the current spec with the Landfall actions and exports the ledger.</Text>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <SpecSync />
  </React.StrictMode>
);
