import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { WorkspaceCreate, offersWorkspaceCreation } from '../src/components/workspace-create';
import { WorkspaceAdopt } from '../src/components/workspace-adopt';
import { MemberActionItems, WorkspaceMembers } from '../src/components/workspace-members';
import { WorkspaceInvitationsPanel } from '../src/components/workspace-invitations-panel';
import {
  MachineTokenTable,
  WorkspaceMachineTokens,
} from '../src/components/workspace-machine-tokens';
import type { AccessState } from '../src/server/access-core';
import type { Invitation } from '../src/server/invitation-core';
import type { MachineToken } from '../src/server/machine-token-core';
import { parseHtml } from './html-query';

// A read-only console (CONSOLE_ALLOW_EDITS not `true`) refuses these writes on the server, so each
// page lists what it has and replaces its write controls with one line saying changes are disabled.

const none = () => {};
const identity = { userId: 'user-one', issuer: 'https://identity.example', subject: 'operator' };
const member = {
  id: '12345678-1234-4234-8234-123456789012',
  issuer: 'https://identity.example',
  subject: 'ordinary-person',
  role: 'viewer',
};
function access(
  editsEnabled: boolean,
  { canCreateWorkspace = true, admin = false } = {},
): AccessState {
  return {
    ok: true,
    identity,
    canCreateWorkspace,
    editsEnabled,
    projects: admin ? [{ id: 'workspace', name: 'Workspace', role: 'admin' }] : [],
    ...(admin ? { members: [member], nextMemberCursor: null } : {}),
  };
}
function render(element: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return parseHtml(
    renderToStaticMarkup(
      createElement(RouterContextProvider, {
        router,
        children: createElement(TooltipProvider, { children: element }),
      }),
    ),
  );
}
const buttons = (doc: ReturnType<typeof parseHtml>, name: string | RegExp) =>
  doc
    .byTag('button')
    .filter((b) =>
      typeof name === 'string'
        ? b.text().trim() === name || b.attr('aria-label') === name
        : name.test(b.attr('aria-label') ?? ''),
    );

test('an operator on a read-only console is told creation is disabled instead of offered a form', () => {
  const off = render(createElement(WorkspaceCreate, { access: access(false) }));
  assert.equal(off.text(), 'Workspace creation is disabled for this console.');
  assert.equal(off.byTag('form').length, 0);
  assert.equal(off.byTag('input').length, 0);
  assert.doesNotMatch(off.text(), /Adopt an existing workspace|workspace administrator/);

  const on = render(createElement(WorkspaceCreate, { access: access(true) }));
  assert.equal(buttons(on, 'Create workspace').length, 1);
  assert.ok(on.text().includes('Adopt an existing workspace'));
  assert.equal(on.text().includes('disabled for this console'), false);
});

test('accepting an invitation stays available to an uninvited user on a read-only console', () => {
  const doc = render(
    createElement(WorkspaceCreate, { access: access(false, { canCreateWorkspace: false }) }),
  );
  assert.equal(
    doc.text(),
    'Open the invitation email and choose Join workspace after verifying your email.',
  );
});

test('adoption and New workspace are withheld from a read-only console', () => {
  assert.equal(render(createElement(WorkspaceAdopt, { access: access(false) })).text(), '');
  assert.ok(
    render(createElement(WorkspaceAdopt, { access: access(true) }))
      .text()
      .includes('Adopt an existing workspace'),
  );
  assert.equal(offersWorkspaceCreation(access(false)), false);
  assert.equal(offersWorkspaceCreation(access(true)), true);
  assert.equal(offersWorkspaceCreation(access(true, { canCreateWorkspace: false })), false);
  assert.equal(offersWorkspaceCreation(undefined), false);
});

test('members are listed on a read-only console without invite or role controls', () => {
  const page = (editsEnabled: boolean) =>
    render(
      createElement(WorkspaceMembers, {
        workspaceId: 'workspace',
        initial: access(editsEnabled, { admin: true }),
      }),
    );
  const off = page(false);
  assert.ok(off.text().includes('ordinary-person'));
  assert.ok(off.text().includes('Viewer'));
  assert.ok(off.text().includes('Member changes are disabled for this console.'));
  assert.equal(buttons(off, 'Invite member').length, 0);
  assert.equal(buttons(off, /^Role for /).length, 0);
  // Identity details and Copy user ID are reads, so the member menu stays.
  assert.equal(buttons(off, /^Actions for ordinary-person/).length, 1);

  const on = page(true);
  assert.equal(buttons(on, 'Invite member').length, 1);
  assert.equal(buttons(on, /^Role for ordinary-person/).length, 1);
  assert.equal(on.text().includes('disabled for this console'), false);
});

test('the member menu offers Remove access only when the console allows edits', () => {
  const menu = (editable: boolean) =>
    parseHtml(
      renderToStaticMarkup(
        createElement(
          DropdownMenuPrimitive.Root,
          { open: true },
          createElement(
            DropdownMenuPrimitive.Content,
            null,
            createElement(MemberActionItems, {
              name: 'ordinary-person',
              editable,
              onIdentity: none,
              onCopy: none,
              onRemove: none,
            }),
          ),
        ),
      ),
    );
  const items = (editable: boolean) =>
    menu(editable)
      .byRole('menuitem')
      .map((i) => i.text());
  assert.deepEqual(items(false), ['Identity details', 'Copy user ID']);
  assert.deepEqual(items(true), ['Identity details', 'Copy user ID', 'Remove access']);
});

test('pending invitations are listed on a read-only console without resend or revoke', () => {
  const invitation: Invitation = {
    id: 'invitation-one',
    email: 'new@example.com',
    role: 'editor',
    status: 'pending',
    deliveryStatus: 'sent',
    expiresAt: '2999-01-01T00:00:00Z',
    sentAt: null,
  };
  const panel = (editsEnabled: boolean) =>
    render(
      createElement(WorkspaceInvitationsPanel, {
        workspaceId: 'workspace',
        invitations: [invitation],
        mailAvailable: true,
        invitationError: '',
        editsEnabled,
        pending: false,
        roleName: (role) => role ?? '',
        onInvite: none,
        onRevoke: none,
      }),
    );
  const off = panel(false);
  assert.ok(off.text().includes('new@example.com'));
  assert.equal(buttons(off, /^Invitation actions for /).length, 0);
  assert.equal(off.text().includes('Invitation actions'), false);
  assert.equal(buttons(panel(true), 'Invitation actions for new@example.com').length, 1);
});

test('machine tokens are listed on a read-only console without issue, rotate or revoke', () => {
  const page = (editsEnabled: boolean) =>
    render(createElement(WorkspaceMachineTokens, { workspaceId: 'workspace', editsEnabled }));
  const off = page(false);
  assert.ok(off.text().includes('Token changes are disabled for this console.'));
  assert.equal(buttons(off, 'Issue token').length, 0);
  const on = page(true);
  assert.equal(buttons(on, 'Issue token').length, 1);
  assert.equal(on.text().includes('disabled for this console'), false);

  const token: MachineToken = {
    id: '12345678-1234-4234-8234-123456789012',
    name: 'ci',
    principalId: 'machine:ci',
    rights: ['read'],
    secretPrefix: 'acm_12345678',
    status: 'active',
    createdBy: 'user:one',
    createdAt: '2026-01-01T00:00:00Z',
    expiresAt: '2999-01-01T00:00:00Z',
    lastUsedAt: null,
    revokedAt: null,
    revokeReason: null,
    rotatedFrom: null,
  };
  const table = (editsEnabled: boolean) =>
    render(
      createElement(MachineTokenTable, {
        tokens: [token],
        editsEnabled,
        pending: false,
        onRotate: none,
        onRevoke: none,
      }),
    );
  const readOnly = table(false);
  assert.ok(readOnly.text().includes('ci'));
  assert.ok(readOnly.text().includes('Active'));
  assert.equal(buttons(readOnly, 'Actions for ci').length, 0);
  assert.equal(buttons(table(true), 'Actions for ci').length, 1);
});
