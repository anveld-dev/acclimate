import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  AcclimateClient,
  AcclimateUsageError,
  ApiError,
  createReceiptReporter,
  nativeSource,
  prepareFiles,
  resolveAndCache,
  systemPrompt,
  type DeliveryReceiptRequest,
  type VerifiedVersion,
} from '../../src/index.js';
import { prepareNativeFiles } from '../../src/native-files.js';

const payloadBytes = await readFile(
  new URL('../../../../contracts/fixtures/bundle-v1.json', import.meta.url),
);
const digest = `sha256:${createHash('sha256').update(payloadBytes).digest('hex')}`;
const version = {
  id: 'v1',
  bundleId: 'b1',
  parentVersionId: null,
  digest,
  createdAt: '2026-11-13T00:00:00Z',
};
const resolution = { channel: 'stable', revision: '1', version };
async function fixture(
  handler: (req: any, res: any) => void | Promise<void>,
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as any;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}
function send(res: any, status: number, value: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

test('mutation retry preserves exact bytes and idempotency key; errors retain request ID', async () => {
  let count = 0;
  const bodySeen: string[] = [],
    keys: string[] = [];
  const f = await fixture((req, res) => {
    let body = '';
    req.on('data', (b: Buffer) => (body += b));
    req.on('end', () => {
      bodySeen.push(body);
      keys.push(req.headers['idempotency-key']);
      if (++count === 1)
        send(res, 503, { error: { code: 'unavailable', message: 'retry', requestId: 'req-1' } });
      else send(res, 201, { id: 'b1', name: 'x', workspaceId: 'p', createdAt: 'now' });
    });
  });
  try {
    const c = new AcclimateClient({ baseUrl: f.baseUrl, token: 'secret', scope: 'principal-1' });
    await c.createBundle('p', { name: 'x' }, 'key-1');
    assert.equal(bodySeen.length, 2);
    assert.deepEqual(bodySeen, [bodySeen[0], bodySeen[0]]);
    assert.deepEqual(keys, ['key-1', 'key-1']);
    const denied = await fixture((_q, res) =>
      send(res, 403, { error: { code: 'denied', message: 'no', requestId: 'rid-denied' } }),
    );
    try {
      await assert.rejects(
        new AcclimateClient({ baseUrl: denied.baseUrl, token: 't', scope: 's' }).getVersion(
          'p',
          'b',
          'v',
        ),
        (e: any) => e instanceof ApiError && e.code === 'denied' && e.requestId === 'rid-denied',
      );
    } finally {
      await denied.close();
    }
  } finally {
    await f.close();
  }
});

test('cached content requires fresh channel confirmation for every job', async () => {
  let calls = 0,
    channelFailure = 0;
  const f = await fixture((req, res) => {
    if (req.url?.endsWith('/channels/stable')) {
      calls++;
      if (channelFailure) {
        send(res, channelFailure, {
          error: {
            code: channelFailure === 403 ? 'denied' : 'not_found',
            message: 'no',
            requestId: 'r',
          },
        });
      } else if (req.headers['if-none-match'] === '"1"') {
        res.writeHead(304, { etag: '"1"' });
        res.end();
      } else send(res, 200, resolution, { etag: '"1"' });
    } else if (req.url?.endsWith('/versions/v1')) send(res, 200, version);
    else if (req.url?.endsWith('/payload')) {
      res.writeHead(200);
      res.end(payloadBytes);
    } else send(res, 404, { error: { code: 'not_found', message: 'missing', requestId: 'n' } });
  });
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-cache-'));
  try {
    const client = new AcclimateClient({ baseUrl: f.baseUrl, token: 'secret', scope: 'principal' });
    const policy = { cacheDir: join(dir, 'cache') };
    const first = await resolveAndCache(
      client,
      { workspaceId: 'p', bundleId: 'b1', channel: 'stable' },
      policy,
    );
    assert.equal(first.version.digest, digest);
    assert.equal(first.stale, false);
    const second = await resolveAndCache(
      client,
      { workspaceId: 'p', bundleId: 'b1', channel: 'stable' },
      policy,
    );
    assert.equal(
      second.payload.files[0]?.text.trim(),
      'Review the supplied diff and support every finding.',
    );
    assert.equal(calls, 2);
    for (const status of [503, 403, 404]) {
      channelFailure = status;
      await assert.rejects(
        resolveAndCache(
          client,
          { workspaceId: 'p', bundleId: 'b1', channel: 'stable' },
          policy,
        ),
        ApiError,
      );
    }
  } finally {
    await f.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('preparation refuses collisions and cleans only its own files', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-prepare-'));
  const verified: VerifiedVersion = {
    version,
    payload: {
      schemaVersion: 1,
      files: [{ path: 'instructions/review.md', kind: 'instruction', text: 'hello' }],
    },
    resolvedAt: Date.now(),
    stale: false,
  };
  try {
    const dest = join(dir, 'job');
    const prepared = await prepareFiles(verified, dest);
    assert.equal(await readFile(prepared.files[0]!.absolutePath, 'utf8'), 'hello');
    await assert.rejects(prepareFiles(verified, dest));
    await prepared.cleanup();
    await assert.rejects(readFile(prepared.files[0]!.absolutePath, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an explicitly pinned cached version is available offline after a prior verified fetch', async () => {
  let online = true;
  let offlineStatus = 503;
  const f = await fixture((req, res) => {
    if (!online) {
      send(res, offlineStatus, { error: { code: 'unavailable', message: 'offline', requestId: 'offline' } });
      return;
    }
    if (req.url?.endsWith('/versions/v1')) send(res, 200, version);
    else if (req.url?.endsWith('/payload')) {
      res.writeHead(200);
      res.end(payloadBytes);
    } else send(res, 404, { error: { code: 'not_found', message: 'missing', requestId: 'n' } });
  });
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-pin-'));
  try {
    const c = new AcclimateClient({ baseUrl: f.baseUrl, token: 'secret', scope: 'principal' });
    const policy = { cacheDir: join(dir, 'cache') };
    await resolveAndCache(c, { workspaceId: 'p', bundleId: 'b1', versionId: 'v1' }, policy);
    online = false;
    const bundle = await resolveAndCache(
      c,
      { workspaceId: 'p', bundleId: 'b1', versionId: 'v1' },
      { ...policy, offline: { pinnedVersionId: 'v1' } },
    );
    assert.equal(bundle.stale, true);
    assert.equal(
      bundle.payload.files[0]?.text.trim(),
      'Review the supplied diff and support every finding.',
    );
    // A reverse proxy in front of a stopped service answers 502 or 504.
    for (const status of [502, 504]) {
      offlineStatus = status;
      const proxied = await resolveAndCache(
        c,
        { workspaceId: 'p', bundleId: 'b1', versionId: 'v1' },
        { ...policy, offline: { pinnedVersionId: 'v1' } },
      );
      assert.equal(proxied.stale, true);
    }
  } finally {
    await f.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('promotion history encodes its query, returns a page and preserves typed errors', async () => {
  const paths: string[] = [];
  const f = await fixture((req, res) => {
    paths.push(req.url);
    if (req.url.includes('limit=0'))
      return send(res, 400, {
        error: { code: 'invalid_content', message: 'bad limit', requestId: 'bad' },
      });
    if (req.url.includes('beforeRevision=denied'))
      return send(res, 403, { error: { code: 'denied', message: 'no', requestId: 'deny' } });
    send(res, 200, { items: [], nextBeforeRevision: null });
  });
  try {
    const c = new AcclimateClient({ baseUrl: f.baseUrl, token: 'secret', scope: 'principal' });
    assert.deepEqual(
      await c.listReleases('p', 'b', 'stable', { limit: 100, beforeRevision: 'a&b' }),
      { items: [], nextBeforeRevision: null },
    );
    assert.match(paths[0], /limit=100&beforeRevision=a%26b$/);
    await assert.rejects(
      c.listReleases('p', 'b', 'stable', { limit: 0 }),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'invalid_content',
    );
    await assert.rejects(
      c.listReleases('p', 'b', 'stable', { beforeRevision: 'denied' }),
      (e: unknown) => e instanceof ApiError && e.status === 403 && e.code === 'denied',
    );
    assert.throws(() => c.listReleases('..', 'b', 'stable'), AcclimateUsageError);
  } finally {
    await f.close();
  }
});

test('redirect responses are errors and cannot silently forward credentials', async () => {
  let reached = false;
  const target = await fixture((_req, res) => {
    reached = true;
    send(res, 200, {});
  });
  const redirect = await fixture((_req, res) => {
    res.writeHead(302, { location: target.baseUrl });
    res.end();
  });
  try {
    const c = new AcclimateClient({
      baseUrl: redirect.baseUrl,
      token: 'secret',
      scope: 'principal',
    });
    await assert.rejects(
      c.listReleases('p', 'b', 'stable'),
      (e: unknown) => e instanceof ApiError && e.status === 302,
    );
    assert.equal(reached, false);
  } finally {
    await redirect.close();
    await target.close();
  }
});

test('connection-qualified delivery isolates conditional and offline entries for a shared reader', async () => {
  const enrolled = 'a7100000-0000-0000-0000-000000000001';
  const sibling = 'a7100000-0000-0000-0000-000000000002';
  const candidate = { ...version, id: 'candidate' };
  const seen: Array<{ path: string; connection?: string; etag?: string }> = [];
  let offline = false;
  const service = await fixture((req, res) => {
    const connection = req.headers['x-acclimate-connection-id'] as string | undefined;
    seen.push({ path: req.url, connection, etag: req.headers['if-none-match'] });
    if (offline) return send(res, 503, {});
    if (req.url.endsWith('/channels/stable')) {
      return send(
        res,
        200,
        { ...resolution, version: connection === enrolled ? candidate : version },
        {
          etag: connection === enrolled ? '"connection:1"' : '"1"',
        },
      );
    }
    if (req.url.endsWith('/payload')) {
      res.writeHead(200);
      return res.end(payloadBytes);
    }
    return send(res, 404, {});
  });
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-connection-cache-'));
  try {
    const make = (connectionId?: string) =>
      new AcclimateClient({
        baseUrl: service.baseUrl,
        token: 'shared-reader',
        scope: 'project-reader',
        connectionId,
      });
    const policy = { cacheDir: dir };
    const selection = { workspaceId: 'p', bundleId: 'b1', channel: 'stable' };
    const resolved = await resolveAndCache(make(enrolled), selection, policy);
    assert.equal(resolved.version.id, 'candidate');
    assert.deepEqual(resolved.connection, { workspaceId: 'p', connectionId: enrolled });
    assert.equal((await resolveAndCache(make(sibling), selection, policy)).version.id, 'v1');
    assert.deepEqual(
      seen.map((call) => call.connection),
      [enrolled, enrolled, sibling, sibling],
    );
    assert.equal(seen[2]?.etag, undefined);
    offline = true;
    await assert.rejects(resolveAndCache(make(enrolled), selection, policy), ApiError);
    await assert.rejects(resolveAndCache(make(), selection, policy), ApiError);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('client.prepare pins a real selection, owns per-job files and reports observed stages once', async () => {
  const f = await fixture((req, res) => {
    if (req.url.endsWith('/payload')) return res.end(payloadBytes);
    send(res, 200, req.url.includes('/channels/') ? resolution : version);
  });
  const root = await mkdtemp(join(await realpath(tmpdir()), 'prepare-delivery-'));
  try {
    const client = new AcclimateClient({ baseUrl: f.baseUrl, token: 'read', scope: 'app', connectionId: 'a7100000-0000-4000-8000-000000000001' });
    const stages: string[] = [];
    const options = { workspaceId: 'p', bundleId: 'b1', cacheDir: join(root, 'cache') };
    const first = await client.prepare({
      ...options,
      channel: 'stable',
      reporter: {
        observeDelivery: () => {
          stages.push('verified');
        },
        reportPrepared: () => {
          stages.push('prepared');
        },
        reportStarted: () => {
          stages.push('started');
        },
      },
    });
    assert.equal(first.version.version.digest, digest);
    assert.equal(
      first.instructions,
      first.version.payload.files
        .filter((f) => f.kind === 'instruction')
        .map((f) => f.text)
        .join('\n\n'),
    );
    assert.equal(first.systemPrompt, systemPrompt(first.version.payload));
    assert.deepEqual(
      first.skillFiles,
      first.files.filter((f) => f.kind === 'skill'),
    );
    assert.equal(
      await readFile(first.files[0]!.absolutePath, 'utf8'),
      first.version.payload.files[0]!.text,
    );
    assert.deepEqual(stages, ['verified', 'prepared']);
    assert.equal(first.reportStarted(), null);
    assert.equal(first.reportStarted(), null);
    assert.deepEqual(stages, ['verified', 'prepared', 'started']);
    await first[Symbol.asyncDispose]();
    await first.cleanup();
    await assert.rejects(readFile(first.files[0]!.absolutePath), { code: 'ENOENT' });
    const second = await client.prepare({ ...options, versionId: version.id });
    assert.equal(second.version.version.id, version.id);
    assert.notEqual(second.directory, first.directory);
    await second.cleanup();
  } finally {
    await f.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('scope defaults to the connection ID and is required without one', () => {
  const connectionId = 'A7100000-0000-4000-8000-000000000001';
  const client = new AcclimateClient({ baseUrl: 'https://api.example.test', token: 't', connectionId });
  assert.equal(client.scope, connectionId.toLowerCase());
  assert.equal(
    new AcclimateClient({ baseUrl: 'https://api.example.test', token: 't', scope: 'app', connectionId }).scope,
    'app',
  );
  assert.throws(
    () => new AcclimateClient({ baseUrl: 'https://api.example.test', token: 't' }),
    (error: unknown) => error instanceof AcclimateUsageError && error.field === 'scope',
  );
});

test('single-stage delivery avoids temp-dir writes for in-process plugins and stages once for workspace plugins while preserving receipts', async () => {
  const connectionId = 'a7100000-0000-4000-8000-000000000009';
  const events: DeliveryReceiptRequest[] = [];
  const f = await fixture((req, res) => {
    if (req.url.endsWith('/payload')) return res.end(payloadBytes);
    if (req.url.endsWith('/receipts')) {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk));
      req.on('end', () => {
        events.push(JSON.parse(body));
        send(res, 200, {});
      });
      return;
    }
    send(res, 200, req.url.includes('/channels/') ? resolution : version);
  });
  const root = await mkdtemp(join(await realpath(tmpdir()), 'single-stage-delivery-'));
  const realTmp = await realpath(tmpdir());
  const listJobDirs = async () =>
    new Set((await readdir(realTmp)).filter((name) => name.startsWith('acclimate-job-')));

  try {
    const client = new AcclimateClient({
      baseUrl: f.baseUrl,
      token: 'read',
      scope: 'app-single-stage',
      connectionId,
    });
    const reporter = createReceiptReporter({
      client,
      workspaceId: 'p',
      connectionId,
    });
    const baseOptions = {
      workspaceId: 'p',
      bundleId: 'b1',
      channel: 'stable',
      cacheDir: join(root, 'cache'),
      reporter,
    };

    // 1. In-process plugin with client.prepare({ ..., materialize: false }): ZERO acclimate-job-* temp dirs written.
    const beforeInProcess = await listJobDirs();
    const delivery = await client.prepare({ ...baseOptions, materialize: false });
    assert.equal('directory' in delivery, false);
    assert.equal(delivery.systemPrompt, systemPrompt(delivery.version.payload));
    const inProcess = nativeSource.prepareInProcess(delivery);
    assert.equal(inProcess.versionId, version.id);
    const inProcessReceipt = inProcess.reportStarted();
    assert.ok(inProcessReceipt);
    assert.equal(inProcessReceipt.stage, 'started');
    await inProcess.cleanup();
    await reporter.flush();
    const afterInProcess = await listJobDirs();
    assert.deepEqual([...afterInProcess].filter((name) => !beforeInProcess.has(name)), []);
    assert.deepEqual(
      events.map((event) => event.stage),
      ['resolved', 'downloaded', 'verified', 'prepared', 'started'],
    );

    // 2. Workspace plugin with client.prepare({ ..., materialize: false }): ZERO acclimate-job-* dirs, ONE workspace dir.
    events.length = 0;
    const beforeWorkspace = await listJobDirs();
    const lightDelivery = await client.prepare({ ...baseOptions, materialize: false });
    assert.equal('directory' in lightDelivery, false);
    const workspace = await prepareNativeFiles(lightDelivery, {
      mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
      prefix: 'acclimate-single-stage-ws-',
      target: 'codex',
    });
    try {
      const duringWorkspace = await listJobDirs();
      assert.deepEqual([...duringWorkspace].filter((name) => !beforeWorkspace.has(name)), []);
      assert.ok(workspace.cwd.includes('acclimate-single-stage-ws-'));
      assert.equal(
        await readFile(workspace.instructionPath!, 'utf8'),
        lightDelivery.version.payload.files[0]!.text,
      );
      const workspaceReceipt = workspace.reportStarted();
      assert.ok(workspaceReceipt);
      assert.equal(workspaceReceipt.stage, 'started');
    } finally {
      await workspace.cleanup();
    }
    await reporter.flush();
    assert.deepEqual(
      events.map((event) => event.stage),
      ['resolved', 'verified', 'prepared', 'started'],
    );

    // 3. Rejects destination + materialize: false.
    await assert.rejects(
      () => client.prepare({ ...baseOptions, materialize: false, destination: join(root, 'bad') } as never),
      (error: unknown) => error instanceof AcclimateUsageError && error.field === 'destination',
    );

    // 4. Materialized client.prepare() passed into prepareNativeFiles does not duplicate `prepared` receipt.
    events.length = 0;
    const materialized = await client.prepare(baseOptions);
    const wrapped = await prepareNativeFiles(materialized, {
      mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
      prefix: 'acclimate-compat-ws-',
      target: 'codex',
    });
    assert.ok(wrapped.reportStarted());
    await wrapped.cleanup();
    await reporter.flush();
    assert.deepEqual(
      events.map((event) => event.stage),
      ['resolved', 'verified', 'prepared', 'started'],
    );

    // 5. Failed native / in-process setup releases an inline staged delivery handle.
    const failingNativeDelivery = await client.prepare(baseOptions);
    const stagedDir = failingNativeDelivery.directory;
    await assert.rejects(
      () =>
        prepareNativeFiles(failingNativeDelivery, {
          mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
          prefix: 'acclimate-fail-ws-',
          target: 'codex',
          approvedMemoryPaths: ['memory/missing.md'],
        }),
    );
    await assert.rejects(() => readFile(join(stagedDir, 'AGENTS.md'), 'utf8'));

    // 6. createIdempotentCleanup retries after a transient failure and caches after success.
    const { createIdempotentCleanup } = await import('../../src/delivery-source.js');
    let attempts = 0;
    const retryable = createIdempotentCleanup(async () => {
      attempts++;
      if (attempts === 1) throw new Error('transient cleanup error');
    });
    await assert.rejects(() => retryable(), /transient cleanup error/);
    await retryable();
    await retryable();
    assert.equal(attempts, 2);

    reporter.close();
  } finally {
    await f.close();
    await rm(root, { recursive: true, force: true });
  }
});
