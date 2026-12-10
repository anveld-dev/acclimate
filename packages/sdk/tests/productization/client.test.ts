import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AcclimateClient, ApiError } from '../../src/index.js';

test('product commands retry identical bytes and keys with explicit server session', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new AcclimateClient({
    baseUrl: 'https://example.test',
    token: 'operator',
    scope: 'p',
    sessionToken: 'server-session',
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return calls.length === 1
        ? new Response('{}', { status: 503 })
        : Response.json({ id: 'release', revision: '2' });
    },
  });
  const result = await client.createRelease(
    'p',
    'b',
    'review/main',
    { expectedRevision: '1', versionId: 'v2', unevaluatedReason: 'Publish v2' },
    'stable-key',
  );
  assert.equal(result.revision, '2');
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    'https://example.test/v1/workspaces/p/bundles/b/channels/review%2Fmain/releases',
  );
  assert.equal(calls[0].init.body, calls[1].init.body);
  assert.deepEqual(calls[0].init.headers, calls[1].init.headers);
  assert.equal(new Headers(calls[0].init.headers).get('x-acclimate-session'), 'server-session');
  assert.equal(new Headers(calls[0].init.headers).get('idempotency-key'), 'stable-key');
});

test('idempotent mutations retry 429 with Retry-After while GET reads never retry', async () => {
  let postCalls = 0;
  let getCalls = 0;
  const seenKeys: string[] = [];
  const client = new AcclimateClient({
    baseUrl: 'https://example.test',
    token: 'operator',
    scope: 'p',
    retries: 2,
    fetch: async (_url, init) => {
      if (init?.method === 'GET') {
        getCalls += 1;
        return Response.json(
          { error: { code: 'unavailable', message: 'busy', requestId: 'get-1' } },
          { status: 503 },
        );
      }
      postCalls += 1;
      const key = new Headers(init?.headers).get('idempotency-key');
      if (key) seenKeys.push(key);
      if (postCalls === 1) {
        return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
      }
      return Response.json({ status: 'running' });
    },
  });

  await assert.rejects(
    client.getLearningLoop('p', 'b'),
    (error: unknown) => error instanceof ApiError && error.status === 503,
  );
  assert.equal(getCalls, 1);

  const started = await client.startLearningLoop('p', 'b', 'start-key');
  assert.equal(started.status, 'running');
  assert.equal(postCalls, 2);
  assert.deepEqual(seenKeys, ['start-key', 'start-key']);
});

test('revokeConnectionCredential, rollbackLearningRound key, importLearningTasks Uint8Array view and health error', async () => {
  let lastImportText = '';
  let lastRollbackKey: string | null = null;
  let healthStatus = 503;
  const client = new AcclimateClient({
    baseUrl: 'https://example.test',
    token: 'operator',
    scope: 'p',
    retries: 1,
    fetch: async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/health')) {
        return Response.json(
          { error: { code: 'unavailable', message: 'down', requestId: 'health-1' } },
          { status: healthStatus },
        );
      }
      if (pathname.endsWith('/revoke')) {
        return Response.json({ revoked: true });
      }
      if (pathname.endsWith('/rollback')) {
        lastRollbackKey = new Headers(init?.headers).get('idempotency-key');
        return Response.json({ status: 'paused' });
      }
      if (pathname.endsWith('/tasks/import')) {
        lastImportText = new TextDecoder().decode(init?.body as ArrayBuffer);
        return Response.json({ importId: 'imp-1', rows: 1, pending: 0, converted: 1 });
      }
      return Response.json({});
    },
  });

  const revoked = await client.revokeConnectionCredential('p', 'conn-1', 'cred-1', 'rev-key');
  assert.deepEqual(revoked, { revoked: true });

  await client.rollbackLearningRound('p', 'b', { roundId: 'r1', note: 'undo' }, 'rb-key');
  assert.equal(lastRollbackKey, 'rb-key');

  const backing = new TextEncoder().encode('PREFIXinput,expected\na,b\nSUFFIX');
  const view = backing.subarray(6, backing.length - 6);
  const imported = await client.importLearningTasks('p', 'b', view, 'text/csv', 'tasks.csv');
  assert.equal(imported.importId, 'imp-1');
  assert.equal(lastImportText, 'input,expected\na,b\n');

  await assert.rejects(
    client.health(),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 503 &&
      error.code === 'unavailable' &&
      error.requestId === 'health-1',
  );
});

test('list cursors are encoded and absent session stays absent', async () => {
  const client = new AcclimateClient({
    baseUrl: 'https://example.test',
    token: 'operator',
    scope: 'p',
    fetch: async (url, init) => {
      assert.equal(
        String(url),
        'https://example.test/v1/workspaces/p/bundles/b/channels?limit=3&cursor=a%2Fb%2B',
      );
      assert.equal(new Headers(init?.headers).has('x-acclimate-session'), false);
      return Response.json({ items: [], nextCursor: 'next' });
    },
  });
  assert.deepEqual(await client.listChannels('p', 'b', { limit: 3, cursor: 'a/b+' }), {
    items: [],
    nextCursor: 'next',
  });
});

test('invalid path or missing mutation key makes no request', async () => {
  const client = new AcclimateClient({
    baseUrl: 'https://example.test',
    token: 'operator',
    scope: 'p',
    fetch: async () => {
      throw new Error('must not fetch');
    },
  });
  await assert.rejects(client.resolveChannel('p', 'b', '.'), /path identifiers/);
  await assert.rejects(
    client.createRelease('p', 'b', 'stable', { versionId: 'v', expectedRevision: '0', unevaluatedReason: 'Seed' }, ''),
    /idempotency key/,
  );
});
