import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dialog } from '../src/components/ui/dialog';
import {
  failureTarget,
  IssueTokenForm,
  RevokeTokenForm,
  TokenListStatus,
} from '../src/components/workspace-machine-tokens';
import { machineTokenCommand, type MachineToken } from '../src/server/machine-token-core';
import { consoleEnvironment, reportedFailures } from './console-fixture';
import { parseHtml } from './html-query';

const id = '12345678-1234-4234-8234-123456789012';
const env = {
  ...consoleEnvironment,
  CONSOLE_ALLOW_EDITS: 'true',
  CONSOLE_SERVICE_TOKEN: 'transport-fixture',
  CONSOLE_SESSION_TOKEN: 'session-fixture',
};
const token = {
  id,
  name: 'ci',
  principalId: 'machine:ci',
  rights: ['write'],
  secretPrefix: 'acm_12345678',
  status: 'active',
};

test('issuing sends only name, rights, expiry and reason over the admin session', async () => {
  const result = await machineTokenCommand(
    env,
    {
      kind: 'issue',
      workspaceId: 'p',
      name: ' ci ',
      rights: ['write'],
      expiresInDays: 30,
      reason: ' CI ',
    },
    async (url, init) => {
      assert.equal(new URL(String(url)).pathname, '/v1/workspaces/p/machine-tokens');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer transport-fixture');
      assert.equal(new Headers(init?.headers).get('x-acclimate-session'), 'session-fixture');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        name: 'ci',
        rights: ['write'],
        expiresInDays: 30,
        reason: 'CI',
      });
      return Response.json({ token, secret: 'acm_secret' }, { status: 201 });
    },
  );
  assert.deepEqual(result, { ok: true, secret: 'acm_secret', token });
});

test('list, rotate and revoke use the workspace token routes', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${path} ${init?.body ?? ''}`);
    if (path.endsWith('/machine-token-events')) return Response.json({ items: [] });
    if (path.endsWith('/rotate')) return Response.json({ token, secret: 'acm_next' });
    if (path.endsWith('/revoke')) return Response.json({ token: { ...token, status: 'revoked' } });
    return Response.json({ items: [token] });
  };
  const listed = await machineTokenCommand(env, { kind: 'list', workspaceId: 'p' }, fetcher);
  assert.equal(listed.ok && listed.items?.length, 1);
  await machineTokenCommand(
    env,
    { kind: 'rotate', workspaceId: 'p', id, overlapSeconds: 3600 },
    fetcher,
  );
  await machineTokenCommand(
    env,
    { kind: 'revoke', workspaceId: 'p', id, reason: ' moved ' },
    fetcher,
  );
  assert.deepEqual(calls.slice(2), [
    `POST /v1/workspaces/p/machine-tokens/${id}/rotate {"overlapSeconds":3600}`,
    `POST /v1/workspaces/p/machine-tokens/${id}/revoke {"reason":"moved"}`,
  ]);
});

test('invalid input never reaches the service and service messages surface', async () => {
  let calls = 0;
  const never: typeof fetch = async () => {
    calls++;
    throw new Error();
  };
  for (const input of [
    { kind: 'list', workspaceId: '..' },
    { kind: 'revoke', workspaceId: 'p', id: '../x', reason: 'r' },
    { kind: 'revoke', workspaceId: 'p', id, reason: ' ' },
    { kind: 'issue', workspaceId: 'p', name: 'ci', rights: ['evaluate'], expiresInDays: 1 },
    { kind: 'issue', workspaceId: 'p', name: 'ci', rights: [], expiresInDays: 1 },
  ] as const)
    assert.equal((await machineTokenCommand(env, input as never, never)).ok, false);
  assert.equal(calls, 0);
  const refused = await machineTokenCommand(
    env,
    { kind: 'issue', workspaceId: 'p', name: 'CI', rights: ['write'], expiresInDays: 1 },
    async () =>
      Response.json(
        { error: { code: 'invalid_content', message: 'Name must be lowercase', requestId: 'r' } },
        { status: 400 },
      ),
  );
  assert.deepEqual(refused, { ok: false, message: 'Name must be lowercase' });
  const denied = await machineTokenCommand(env, { kind: 'list', workspaceId: 'p' }, async () =>
    Response.json({ error: { code: 'denied', message: 'no', requestId: 'r' } }, { status: 403 }),
  );
  assert.equal(denied.ok === false && denied.denied, true);
});

test('a refused issue or revoke is shown inside its dialog, where the person is looking', () => {
  // The page behind an open dialog is covered and hidden from assistive technology.
  assert.equal(failureTarget('issue'), 'dialog');
  assert.equal(failureTarget('revoke'), 'dialog');
  assert.equal(failureTarget('rotate'), 'page');
  const none = () => {};
  const dialog = (form: ReturnType<typeof createElement>) =>
    parseHtml(renderToStaticMarkup(createElement(Dialog, { open: true }, form)));
  const refusal = 'This workspace already has 50 active machine tokens.';
  const issue = (error: string) =>
    dialog(
      createElement(IssueTokenForm, { pending: false, error, onSubmit: none, onCancel: none }),
    );
  const revoke = (error: string) =>
    dialog(
      createElement(RevokeTokenForm, {
        token: { ...token, id } as MachineToken,
        pending: false,
        error,
        onSubmit: none,
        onCancel: none,
      }),
    );
  for (const [name, render] of [
    ['issue', issue],
    ['revoke', revoke],
  ] as const) {
    const form = render(refusal).byTag('form')[0];
    assert.deepEqual(
      form.byRole('alert').map((alert) => alert.text()),
      [refusal],
      name,
    );
    assert.equal(render('').byRole('alert').length, 0, name);
  }
  // Each opening mounts the form afresh with its default values.
  assert.equal(issue('').byId('token-name')?.attr('value'), 'delivery-client');
  assert.equal(revoke('').byId('revoke-reason')?.attr('value'), '');
  assert.ok(revoke('').text().includes('Revoke ci'));
});

test('a failed token list shows its error with a retry instead of loading forever', () => {
  const status = (error: string) =>
    parseHtml(renderToStaticMarkup(createElement(TokenListStatus, { error, onRetry: () => {} })));
  const loading = status('');
  assert.equal(loading.byRole('status')[0]?.text(), 'Loading machine tokens…');
  assert.equal(loading.byTag('button').length, 0);
  const failed = status('Could not load machine tokens.');
  assert.equal(failed.text().includes('Loading machine tokens'), false);
  const alert = failed.byRole('alert')[0];
  assert.ok(alert.text().includes('Could not load machine tokens.'));
  assert.deepEqual(
    alert.byTag('button').map((button) => button.text()),
    ['Retry'],
  );
});

test('an unconfirmed token change is reported with the request ID; a refusal is not', async () => {
  reportedFailures.length = 0;
  const list = { kind: 'list', workspaceId: 'p' } as const;
  const failed = await machineTokenCommand(env, list, async () =>
    Response.json(
      { error: { code: 'unavailable', message: 'private', requestId: 'req-3' } },
      { status: 503 },
    ),
  );
  assert.deepEqual(failed, {
    ok: false,
    message: 'Could not confirm the token change. Refresh the token list before trying again.',
  });
  assert.equal(
    (await machineTokenCommand(env, list, async () => new Response('bad gateway', { status: 502 })))
      .ok,
    false,
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=machine-token.list name=AccessServiceError code=unavailable status=503 request_id=req-3',
    'console_failure context=machine-token.list name=AccessServiceError code=http_error status=502',
  ]);
  reportedFailures.length = 0;
  for (const response of [
    () => Response.json({ error: { code: 'denied', message: 'no' } }, { status: 403 }),
    () => new Response(null, { status: 403 }),
    () => Response.json({ error: { code: 'invalid_session', message: 'no' } }, { status: 401 }),
    () =>
      Response.json({ error: { code: 'not_found', message: 'Token not found' } }, { status: 404 }),
  ])
    assert.equal((await machineTokenCommand(env, list, async () => response())).ok, false);
  assert.deepEqual(reportedFailures, []);
});
