import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '@anveld/acclimate-sdk';
import { accessCommand, readAccessState, readMembershipPage } from '../src/server/access-core';
import { readChannel } from '../src/server/channel';
import { readDeliveryDetailState, readSetupReportState } from '../src/server/delivery-detail-core';
import { readDeliveryObservationsState } from '../src/server/delivery-observations-core';
import { connectionCommand, readConnectionsState } from '../src/server/integration-core';
import { invitationCommand } from '../src/server/invitation-core';
import { readLearningState } from '../src/server/learning-core';
import { readHistory, readVersion } from '../src/server/release-history';
import { listSetup, setupFailure, SetupValidationError } from '../src/server/setup';
import { consoleEnvironment, reportedFailures } from './console-fixture';

const uuid = '12345678-1234-4234-8234-123456789012';
const scope = { workspaceId: 'example', bundleId: uuid, channel: 'stable' };
const env = {
  ...consoleEnvironment,
  CONSOLE_SERVICE_URL: 'http://service:3000',
  CONSOLE_WORKSPACE: scope.workspaceId,
  CONSOLE_BUNDLE: scope.bundleId,
  CONSOLE_CHANNEL: scope.channel,
  CONSOLE_ALLOW_EDITS: 'true',
};
// Every server-side read or command that answers an unexpected error with a generic sentence.
const mappers: [string, (fetcher: typeof fetch) => Promise<unknown>][] = [
  ['channel.read', (f) => readChannel(env, f)],
  ['access.state', (f) => readAccessState(env, f)],
  ['access.members', (f) => readMembershipPage(env, 'example', undefined, f)],
  [
    'access.createProject',
    (f) => accessCommand(env, { kind: 'createProject', id: 'example', name: 'Example' }, f),
  ],
  ['learning.state', (f) => readLearningState(env, scope, f)],
  ['delivery.detail', (f) => readDeliveryDetailState(env, { ...scope, connectionId: uuid }, f)],
  ['delivery.setup-report', (f) => readSetupReportState(env, scope, f)],
  ['delivery.observations', (f) => readDeliveryObservationsState(env, scope, f)],
  ['release.version', (f) => readVersion(env, { versionId: uuid }, f)],
  ['release.history', (f) => readHistory(env, { beforeRevision: '2' }, f)],
  ['setup.list', (f) => listSetup(env, f)],
  ['connections.state', (f) => readConnectionsState(env, scope, f)],
  [
    'connections.command',
    (f) => connectionCommand(env, { ...scope, action: 'receipts', id: uuid }, f),
  ],
  ['invitation.list', (f) => invitationCommand(env, { kind: 'list', workspaceId: 'example' }, f)],
];
const answer = (status: number, code: string) => async () =>
  Response.json({ error: { code, message: 'private-detail', requestId: 'req-5' } }, { status });

test('each mapper reports an unreachable service once and tells the browser nothing about it', async () => {
  for (const [context, run] of mappers) {
    reportedFailures.length = 0;
    const result = await run(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED service:3000'), {
          code: 'ECONNREFUSED',
        }),
      });
    });
    assert.doesNotMatch(JSON.stringify(result), /service:3000|fetch failed|ECONNREFUSED/, context);
    assert.equal(reportedFailures.length, 1, `${context}: ${reportedFailures.join(' | ')}`);
    assert.match(
      reportedFailures[0],
      new RegExp(
        `^console_failure context=${context.replace('.', '\\.')} name=\\w+ .*ECONNREFUSED$`,
      ),
    );
    assert.doesNotMatch(reportedFailures[0], /service:3000|unit-session|unit-console-transport/);
  }
});

test('each mapper reports a service fault with its request ID', async () => {
  for (const [context, run] of mappers) {
    reportedFailures.length = 0;
    const result = await run(answer(503, 'unavailable'));
    assert.doesNotMatch(JSON.stringify(result), /private-detail|req-5/, context);
    assert.equal(reportedFailures.length, 1, `${context}: ${reportedFailures.join(' | ')}`);
    assert.match(
      reportedFailures[0],
      /^console_failure context=\S+ name=\w+ code=unavailable status=503 request_id=req-5$/,
    );
    assert.ok(reportedFailures[0].includes(`context=${context} `), reportedFailures[0]);
  }
});

test('no mapper reports a missing session or a refusal the person can resolve', async () => {
  reportedFailures.length = 0;
  for (const [context, run] of mappers) {
    await run(answer(403, 'denied'));
    await run(answer(401, 'invalid_session'));
    assert.deepEqual(reportedFailures, [], context);
  }
  const anonymous = { ...env, CONSOLE_SESSION_TOKEN: '' };
  const never = async () => {
    throw new Error('must not reach the service');
  };
  await readChannel(anonymous, never);
  await readAccessState(anonymous, never);
  await readLearningState(anonymous, scope, never);
  await readDeliveryDetailState(anonymous, { ...scope, connectionId: uuid }, never);
  await listSetup(anonymous, never);
  // Malformed addresses and rejected input are answers for the person, not faults.
  await readLearningState(env, { workspaceId: '..', bundleId: 'x' }, never);
  await readDeliveryDetailState(env, { workspaceId: 'example', connectionId: 'x' }, never);
  setupFailure(new SetupValidationError('Invalid setup request.'));
  setupFailure(new ApiError(400, 'invalid_content', 'Name is taken', 'req-1'));
  setupFailure(new ApiError(409, 'operation_closed', 'Closed', 'req-1'));
  assert.deepEqual(reportedFailures, []);
});

test('a refused console credential is reported even though the browser sees access denied', async () => {
  for (const [context, run] of mappers) {
    reportedFailures.length = 0;
    await run(answer(401, 'unauthenticated'));
    assert.deepEqual(
      reportedFailures.map((line) => line.replace(/name=\w+/, 'name=_')),
      [
        `console_failure context=${context} name=_ code=unauthenticated status=401 request_id=req-5`,
      ],
    );
  }
  reportedFailures.length = 0;
  assert.equal(setupFailure(new ApiError(500, 'unavailable', 'private', 'req-8')).uncertain, true);
  assert.deepEqual(reportedFailures, [
    'console_failure context=setup.create name=ApiError code=unavailable status=500 request_id=req-8',
  ]);
});
