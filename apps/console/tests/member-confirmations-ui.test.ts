import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AlertDialog as AlertDialogPrimitive } from 'radix-ui';
import {
  InvitationRevokeConfirmation,
  RoleChangeConfirmation,
  roleChangeConfirmation,
  roleChangeCopy,
} from '../src/components/workspace-members';
import type { Invitation } from '../src/server/invitation-core';
import { parseHtml } from './html-query';

const self = 'self-user';
const member = (id: string, role: string) => ({ id, role, issuer: 'https://idp', subject: id });

// The app's AlertDialogContent portals, which renders nothing statically, so the body is rendered
// inside the Radix primitive content instead.
function renderOpenAlert(body: ReactNode) {
  return parseHtml(
    renderToStaticMarkup(
      createElement(
        AlertDialogPrimitive.Root,
        { open: true },
        createElement(AlertDialogPrimitive.Content, null, body),
      ),
    ),
  );
}

test('role changes that demote yourself or an administrator need confirmation', () => {
  assert.equal(roleChangeConfirmation(member(self, 'admin'), 'editor', self), 'self');
  assert.equal(roleChangeConfirmation(member(self, 'admin'), 'viewer', self), 'self');
  assert.equal(roleChangeConfirmation(member('other', 'admin'), 'editor', self), 'administrator');
  assert.equal(roleChangeConfirmation(member('other', 'admin'), 'viewer', self), 'administrator');
});

test('promotions and changes between non-administrator roles apply on one click', () => {
  assert.equal(roleChangeConfirmation(member('other', 'viewer'), 'editor', self), null);
  assert.equal(roleChangeConfirmation(member('other', 'editor'), 'viewer', self), null);
  assert.equal(roleChangeConfirmation(member('other', 'viewer'), 'admin', self), null);
  assert.equal(roleChangeConfirmation(member('other', 'editor'), 'admin', self), null);
  assert.equal(roleChangeConfirmation(member('other', 'admin'), 'admin', self), null);
  assert.equal(roleChangeConfirmation(member(self, 'admin'), 'admin', self), null);
});

test('the role change confirmation names the consequence and keeps a way back', () => {
  const ownCopy = roleChangeCopy('self', { role: 'admin' }, 'Me', 'viewer');
  assert.equal(ownCopy.title, 'Change your own role?');
  assert.match(ownCopy.description, /You will become Viewer/);
  assert.match(ownCopy.description, /Another administrator must restore your access/);
  const otherCopy = roleChangeCopy('administrator', { role: 'admin' }, 'Ada', 'editor');
  assert.equal(otherCopy.title, 'Change administrator role?');
  assert.match(otherCopy.description, /^Ada will become Editor and can no longer manage members/);

  const html = renderOpenAlert(
    createElement(RoleChangeConfirmation, {
      change: { member: member('other', 'admin'), role: 'editor', reason: 'administrator' },
      name: 'Ada',
      pending: false,
      message: '',
      onConfirm: () => {},
    }),
  );
  const dialog = html.find((el) => el.attr('role') === 'alertdialog');
  assert.ok(dialog);
  assert.equal(dialog.find((el) => el.tag === 'h2')?.text(), 'Change administrator role?');
  assert.match(dialog.text(), /Current role: Administrator/);
  assert.match(dialog.text(), /New role: Editor/);
  const buttons = dialog.findAll((el) => el.tag === 'button').map((el) => el.text());
  assert.deepEqual(buttons, ['Keep current role', 'Change role']);
});

test('a pending role change disables both choices and shows a failure in the dialog', () => {
  const html = renderOpenAlert(
    createElement(RoleChangeConfirmation, {
      change: { member: member(self, 'admin'), role: 'viewer', reason: 'self' },
      name: 'Me',
      pending: true,
      message: 'Another administrator is required.',
      onConfirm: () => {},
    }),
  );
  const buttons = html.findAll((el) => el.tag === 'button');
  assert.deepEqual(
    buttons.map((el) => el.text()),
    ['Keep current role', 'Changing role…'],
  );
  assert.ok(buttons.every((el) => el.attr('disabled') !== undefined));
  assert.equal(
    html.find((el) => el.attr('role') === 'alert')?.text(),
    'Another administrator is required.',
  );
});

test('revoking an invitation asks first and names the invitation', () => {
  const invitation: Invitation = {
    id: 'invitation',
    email: 'person@example.test',
    role: 'editor',
    status: 'pending',
    deliveryStatus: 'sent',
    expiresAt: '2099-01-01T00:00:00Z',
    sentAt: null,
  };
  const html = renderOpenAlert(
    createElement(InvitationRevokeConfirmation, {
      invitation,
      roleName: 'Editor',
      pending: false,
      message: '',
      onConfirm: () => {},
    }),
  );
  assert.equal(html.find((el) => el.tag === 'h2')?.text(), 'Revoke invitation?');
  assert.match(html.text(), /The Editor invitation for person@example\.test will stop working/);
  assert.deepEqual(
    html.findAll((el) => el.tag === 'button').map((el) => el.text()),
    ['Keep invitation', 'Revoke invitation'],
  );
});
