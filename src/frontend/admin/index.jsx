// Landfall Settings — the dedicated Jira admin page for the Bitbucket companion.
//
// UI Kit 2 only: every component below comes from @forge/react, and all data
// access goes through `invoke()` from @forge/bridge to the same landfall-dispatch
// function used by the rest of the app. No React DOM elements and no third-party
// component libraries are used.
//
// This page deliberately shows only three fields (webtrigger URL, repository
// and shared secret). The saved secret is never returned by get-bb-config and
// is never placed in component state from the server: an empty password field
// always means "keep the existing secret" once hasSecret is true.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Form,
  FormFooter,
  FormHeader,
  FormSection,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { ActionButton } from '../shared/action-button';

const cardXcss = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: '1px',
  borderRadius: '8px',
  padding: 'space.200',
  backgroundColor: 'color.background.neutral.subtle',
});

function messageAppearance(status) {
  if (status?.kind === 'error') return 'error';
  if (status?.kind === 'success') return 'success';
  // SectionMessage's neutral appearance is called "information" in UI Kit 2;
  // "info" is not a valid value and silently falls back to default styling.
  return 'information';
}

function LandfallAdminSettings() {
  const [loading, setLoading] = useState(true);
  // Which admin action is in flight ('refresh' | 'save' | 'disconnect'), or
  // null. The clicked action shows the native LoadingButton spinner and every
  // other action is disabled until it settles.
  const [busyAction, setBusyAction] = useState(null);
  const [config, setConfig] = useState(null);

  // These three fields are always seeded from the (secret-free) config. The
  // secret field starts empty on every load and is cleared after every save.
  const [webtriggerUrl, setWebtriggerUrl] = useState('');
  const [repo, setRepo] = useState('');
  const [secret, setSecret] = useState('');
  const [status, setStatus] = useState(null);

  // Run one admin action at a time. The id decides which button spins; the
  // rest are disabled until the action settles, success or failure.
  const runAction = async (actionId, action) => {
    if (busyAction !== null) return;
    setBusyAction(actionId);
    try {
      await action();
    } finally {
      setBusyAction(null);
    }
  };

  // Apply a config response without ever reading a secret from it.
  function applyConfig(next) {
    setConfig(next || null);
    setWebtriggerUrl(next?.webtriggerUrl || '');
    setRepo(next?.repo || '');
    setSecret('');
  }

  const loadConfig = async () => {
    setLoading(true);
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'get-bb-config',
        input: {},
      });
      applyConfig(result?.config);
      setStatus({ kind: 'success', text: 'Settings loaded.' });
    } catch (error) {
      setStatus({ kind: 'error', text: `Could not load settings: ${error.message}` });
    } finally {
      setLoading(false);
    }
  };

  // Read once when the admin page opens. UI Kit calls render again on reload,
  // so the effect is the single place that establishes the initial state.
  useEffect(() => {
    loadConfig();
  }, []);

  const saveConfig = async () => {
    setStatus({ kind: 'info', text: 'Saving settings...' });
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'save-bb-config',
        // A blank secret is sent as an empty string; the resolver treats it as
        // "no change" when hasSecret is true.
        input: { webtriggerUrl, repo, secret },
      });
      applyConfig(result?.config);
      setStatus({ kind: 'success', text: 'Bitbucket companion settings saved.' });
    } catch (error) {
      setStatus({ kind: 'error', text: `Could not save settings: ${error.message}` });
    }
  };

  const disconnect = async () => {
    setStatus({ kind: 'info', text: 'Disconnecting...' });
    try {
      const result = await invoke('landfall-dispatch', {
        actionKey: 'clear-bb-config',
        input: {},
      });
      applyConfig(result?.config);
      setStatus({ kind: 'success', text: 'Bitbucket companion disconnected.' });
    } catch (error) {
      setStatus({ kind: 'error', text: `Could not disconnect: ${error.message}` });
    }
  };

  const connected = config?.configured === true;

  return (
    <Stack space="space.200">
      <Box xcss={cardXcss}>
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Heading size="medium">Bitbucket Companion</Heading>
            <Lozenge appearance={connected ? 'success' : 'default'}>
              {connected ? 'Connected' : 'Not configured'}
            </Lozenge>
            {/* Small busy indicator while an admin action is in flight. */}
            {busyAction && <Spinner size="small" label="Action in progress" />}
          </Inline>
          <Text size="small" color="color.text.subtle">
            These settings apply to the whole site and are only visible to Jira administrators.
            Landfall uses them to hand deferred Bitbucket writes to the companion app; this page
            never calls Bitbucket itself.
          </Text>
          <Inline space="space.100" shouldWrap>
            <ActionButton
              actionId="refresh"
              busyAction={busyAction}
              type="button"
              isDisabled={loading}
              onClick={() => runAction('refresh', loadConfig)}
            >
              Refresh
            </ActionButton>
            <ActionButton
              actionId="disconnect"
              busyAction={busyAction}
              type="button"
              appearance="danger"
              isDisabled={!connected}
              onClick={() => runAction('disconnect', disconnect)}
            >
              Disconnect
            </ActionButton>
          </Inline>
        </Stack>
      </Box>

      <Box xcss={cardXcss}>
        {loading ? (
          <Text>Loading settings...</Text>
        ) : (
          <Form onSubmit={() => runAction('save', saveConfig)}>
            <FormHeader title="Connection details" />
            <FormSection>
              <Stack space="space.100">
                <Box>
                  <Label labelFor="bb-webtrigger-url">Webtrigger URL</Label>
                  <Textfield
                    id="bb-webtrigger-url"
                    name="webtriggerUrl"
                    placeholder="https://..."
                    value={webtriggerUrl}
                    onChange={(event) => setWebtriggerUrl(event.target.value)}
                  />
                </Box>
                <Box>
                  <Label labelFor="bb-repo">Repository</Label>
                  <Textfield
                    id="bb-repo"
                    name="repo"
                    placeholder="workspace/repo"
                    value={repo}
                    onChange={(event) => setRepo(event.target.value)}
                  />
                </Box>
                <Box>
                  <Label labelFor="bb-secret">Shared Secret</Label>
                  <Textfield
                    id="bb-secret"
                    name="secret"
                    type="password"
                    placeholder={config?.hasSecret ? 'Leave blank to keep the existing secret' : 'Shared secret'}
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                  />
                </Box>
                <Text size="small" color="color.text.subtle">
                  The shared secret is stored securely and is never displayed again. Leave it blank
                  to keep the current secret when reconnecting.
                </Text>
              </Stack>
            </FormSection>
            <FormFooter>
              <ActionButton actionId="save" busyAction={busyAction} type="submit" appearance="primary">
                Save settings
              </ActionButton>
            </FormFooter>
          </Form>
        )}
      </Box>

      {status && (
        <SectionMessage appearance={messageAppearance(status)}>
          <Text>{status.text}</Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<LandfallAdminSettings />);
