import React from 'react';
import ForgeReconciler, { Heading, Stack, Text } from '@forge/react';

export function MissionControl() {
  return (
    <Stack>
      <Heading>Mission Control</Heading>
      <Text>Context bundle, GO score, plan diff, approval card and ledger for the current issue.</Text>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <MissionControl />
  </React.StrictMode>
);
