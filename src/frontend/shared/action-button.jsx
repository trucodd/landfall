// Shared action button for every Landfall Forge surface (Mission Control,
// Spec Sync and the admin settings page).
//
// While ANY action is in flight:
//   - the clicked action renders as a native LoadingButton, whose built-in
//     spinner overlays the label,
//   - every other action is disabled, so two flows can never race each other
//     or the ledger.
//
// UI Kit 2 only: Button and LoadingButton both come from @forge/react, and no
// React DOM elements or third-party components are used.
import React from 'react';
import { Button, LoadingButton } from '@forge/react';

// Returns the host element for one busy-aware action.
//
// IMPORTANT: table cells (DynamicTable rows) and EmptyState action slots are
// serialised as PROPS rather than reconciled as children, so anything placed
// in them must be a UI Kit host component (a string type such as 'Button').
// A custom function component there reaches the platform renderer as an
// unknown function and crashes the app. Those contexts therefore call this
// helper directly instead of rendering <ActionButton/>.
export function actionButtonElement({
  key,
  actionId,
  busyAction,
  onClick,
  appearance,
  isDisabled,
  type,
  children,
}) {
  const isThisAction = busyAction === actionId;
  const isOtherAction = busyAction !== null && !isThisAction;

  if (isThisAction) {
    return (
      <LoadingButton
        key={key}
        appearance={appearance}
        isLoading
        onClick={onClick}
        type={type}
      >
        {children}
      </LoadingButton>
    );
  }

  return (
    <Button
      key={key}
      appearance={appearance}
      isDisabled={isOtherAction || isDisabled}
      onClick={onClick}
      type={type}
    >
      {children}
    </Button>
  );
}

// Function-component wrapper for regular (locally reconciled) children, where
// a custom component is safe because React resolves it before serialisation.
export function ActionButton(props) {
  return actionButtonElement(props);
}
