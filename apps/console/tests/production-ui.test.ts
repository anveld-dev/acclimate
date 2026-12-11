import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { AccountMenu } from '../src/components/account-menu';
import { WorkspaceCreate } from '../src/components/workspace-create';
import { WorkspaceAdopt } from '../src/components/workspace-adopt';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { SdkSetup } from '../src/components/sdk-setup';
import {
  adoptionIdentityMatches,
  adoptionOutcome,
  reviewWorkspaceAdoption,
} from '../src/lib/workspace-adoption';
import type { AccessState } from '../src/server/access-core';
import type { ConsoleState } from '../src/server/channel';
import { parseHtml } from './html-query';

const identity = {
  userId: 'user-one',
  issuer: 'https://identity.example',
  subject: 'operator-one',
};
const access = (canCreateWorkspace = false, editsEnabled = true): AccessState => ({
  ok: true,
  identity,
  projects: [],
  canCreateWorkspace,
  editsEnabled,
});
function markup(element: ReturnType<typeof createElement>) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return renderToStaticMarkup(
    createElement(RouterContextProvider, {
      router,
      children: createElement(TooltipProvider, { children: element }),
    }),
  );
}

test('uninvited verified users get email invitation guidance without bootstrap controls', () => {
  const doc = parseHtml(markup(createElement(WorkspaceCreate, { access: access() })));
  const text = doc.text();
  assert.equal(
    text,
    'Open the invitation email and choose Join workspace after verifying your email.',
  );
  assert.equal(doc.byTag('button').some((b) => b.text() === 'Copy ID'), false);
  assert.doesNotMatch(text, /Create workspace|Adopt an existing workspace|local|hosted/i);
});

test('anonymous account access offers sign-in and membership administrators do not gain operator controls', () => {
  const anonymous = { ok: false, identity: null, projects: [], message: 'Sign in' } as AccessState;
  const anonymousDoc = parseHtml(markup(createElement(AccountMenu, { access: anonymous })));
  const signInLink = anonymousDoc.byTag('a').find((a) => a.attr('href') === '/auth/login');
  assert.ok(signInLink);
  assert.equal(signInLink.attr('aria-label'), 'Sign in');
  assert.equal(anonymousDoc.text(), 'Sign in');
  const member = {
    ...access(),
    projects: [{ id: 'owned', name: 'Owned', role: 'admin' }],
  } as AccessState;
  assert.equal(markup(createElement(WorkspaceCreate, { access: member })), '');
  const memberText = parseHtml(markup(createElement(AccountMenu, { access: member }))).text();
  assert.ok(memberText.includes('Account'));
  assert.doesNotMatch(memberText, /Local operator|Sign in/);
});

test('only separate operator capability reveals creation and explicit adoption', () => {
  const doc = parseHtml(markup(createElement(WorkspaceCreate, { access: access(true) })));
  const text = doc.text();
  assert.ok(text.includes('Workspace name'));
  assert.ok(text.includes('Create workspace'));
  assert.ok(text.includes('Adopt an existing workspace'));
  assert.ok(text.includes('Workspace ID to adopt'));
  assert.ok(text.includes('Reason for adoption'));
  assert.ok(text.includes('Review adoption'));
  assert.equal(doc.byTag('button').some((b) => b.text() === 'Adopt workspace'), false);
  assert.equal(markup(createElement(WorkspaceAdopt, { access: access() })), '');
  assert.equal(
    markup(
      createElement(WorkspaceAdopt, {
        access: { ok: false, identity: null, projects: [], message: 'Sign in' },
      }),
    ),
    '',
  );
});

test('adoption review captures exact ID and identity, rejecting malformed or incomplete claims', () => {
  for (const workspaceId of [' workspace', '.', '..'])
    assert.equal(reviewWorkspaceAdoption(workspaceId, 'reason', identity), null);
  assert.equal(reviewWorkspaceAdoption('workspace', '  ', identity), null);
  assert.equal(reviewWorkspaceAdoption('workspace', 'x'.repeat(2001), identity), null);
  const actor = { ...identity };
  const review = reviewWorkspaceAdoption('workspace.Exact', '  Planned cutover  ', actor)!;
  assert.equal(review.workspaceId, 'workspace.Exact');
  assert.equal(review.reason, 'Planned cutover');
  actor.subject = 'other';
  assert.equal(adoptionIdentityMatches(review, identity), true);
  for (const field of ['userId', 'issuer', 'subject'] as const) {
    assert.equal(adoptionIdentityMatches(review, { ...identity, [field]: 'different' }), false);
  }
});

test('historic adoption reports current access without promising a membership regrant', () => {
  assert.equal(
    adoptionOutcome({ alreadyAdopted: false, currentRole: 'admin' }),
    'Workspace adopted. Current role: admin.',
  );
  for (const currentRole of ['viewer', 'editor', null]) {
    const text = adoptionOutcome({ alreadyAdopted: true, currentRole });
    assert.match(text, /original adoption record/);
    assert.match(text, /No access was restored or role changed/);
    assert.match(text, new RegExp(`Current role: ${currentRole ?? 'No membership'}`));
  }
});

test('app setup publishes the configured public API URL and scopes administration to current admin', () => {
  const state = {
    workspaceId: 'workspace',
    bundleId: 'bundle',
    channel: 'stable',
    publicApiUrl: 'https://api.example.com',
    serviceUrl: 'http://private-api:3000',
  } as unknown as Extract<ConsoleState, { status: 'ready' }>;
  for (const role of ['viewer', 'editor', 'operator', undefined]) {
    const doc = parseHtml(markup(createElement(SdkSetup, { state, role })));
    const text = doc.text();
    assert.ok(text.includes('https://api.example.com'));
    assert.ok(text.includes('Copy API URL'));
    assert.equal(text.includes('private-api'), false);
    assert.equal(text.includes('Manage app credentials'), false);
    assert.equal(
      doc.findAll((el) => Object.values(el.attrs).some((val) => val.includes('private-api')))
        .length,
      0,
    );
  }
  const adminDoc = parseHtml(markup(createElement(SdkSetup, { state, role: 'admin' })));
  const links = adminDoc.byTag('a').map((a) => a.attr('href'));
  assert.ok(links.includes('/w/workspace/connections?bundleId=bundle&channel=stable'));
  assert.ok(links.includes('/w/workspace/delivery'));
  assert.ok(adminDoc.text().includes('Connect your agent'));
  assert.equal(adminDoc.text().includes('Compare a change'), false);
  assert.equal(links.some((href) => href?.includes('/bundle/changes')), false);
});
