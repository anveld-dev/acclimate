import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oneTimeSecretDialogGuards } from '../src/components/workspace-connections';

// The dialog portals, which static rendering cannot show, so this checks the props it receives.
test('the one-time credential dialog closes only through its explicit saved action', () => {
  assert.equal(oneTimeSecretDialogGuards.showCloseButton, false);
  for (const handler of [
    oneTimeSecretDialogGuards.onEscapeKeyDown,
    oneTimeSecretDialogGuards.onInteractOutside,
  ]) {
    const event = new Event('dismiss', { cancelable: true });
    handler(event);
    assert.equal(event.defaultPrevented, true);
  }
});
