import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AcclimateClient,
  createAcclimate,
  createReceiptReporter,
  nativeSource,
  type DeliveryReceiptRequest,
} from '../../src/index.js';
import { prepareNativeFiles } from '../../src/native-files.js';

test('job pins the verified version and prepares snapshots of it', async () => {
  const cacheDir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-job-test-'));
  const bytes = JSON.stringify({ schemaVersion: 1, files: [{ kind: 'instruction', path: 'AGENTS.md', text: 'Do the job.' }] });
  const version = {
    id: 'version', bundleId: 'bundle', parentVersionId: null, createdAt: 'now',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  };
  try {
    const acclimate = createAcclimate({
      baseUrl: 'http://localhost', token: 'fake', workspaceId: 'test', cacheDir, retries: 0,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/bundles')) return url.searchParams.has('cursor')
          ? Response.json({ items: [{ id: 'bundle', name: 'support' }], nextCursor: null })
          : Response.json({ items: [], nextCursor: 'next' });
        if (url.pathname.endsWith('/channels/stable'))
          return Response.json({ channel: 'stable', revision: '1', version });
        if (url.pathname.endsWith('/versions/version')) return Response.json(version);
        if (url.pathname.endsWith('/payload')) return new Response(bytes);
        return new Response('not found', { status: 404 });
      },
    });
    const job = await acclimate.job('support', { channel: 'stable' });
    assert.deepEqual(job.version.version, version);
    assert.equal(job.prepare(verified => {
      verified.payload.files[0].text = 'Mutated.';
      return verified.payload.files[0].text;
    }), 'Mutated.');
    assert.equal(job.prepare(verified => verified.payload.files[0].text), 'Do the job.');
    assert.equal(job.reportStarted(), null);
    await job.cleanup();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('job preserves explicit receipt binding with optional reporter and snapshot isolation', async () => {
  const cacheDir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-job-receipt-'));
  const connectionId = 'a7100000-0000-4000-8000-000000000008';
  const bytes = JSON.stringify({
    schemaVersion: 1,
    files: [{ kind: 'instruction', path: 'AGENTS.md', text: 'Report receipts.' }],
  });
  const version = {
    id: 'version',
    bundleId: 'bundle',
    parentVersionId: null,
    createdAt: 'now',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  };
  const events: DeliveryReceiptRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/bundles'))
      return Response.json({ items: [{ id: 'bundle', name: 'support' }], nextCursor: null });
    if (url.pathname.endsWith('/channels/stable'))
      return Response.json({ channel: 'stable', revision: '1', version });
    if (url.pathname.endsWith('/payload')) return new Response(bytes);
    if (url.pathname.endsWith('/receipts')) {
      events.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    return new Response('not found', { status: 404 });
  };
  const reporter = createReceiptReporter({
    client: new AcclimateClient({
      baseUrl: 'http://localhost',
      token: 'receipt',
      scope: 'test',
      retries: 0,
      fetch: fetcher,
    }),
    workspaceId: 'test',
    connectionId,
  });
  try {
    const acclimate = createAcclimate({
      baseUrl: 'http://localhost',
      token: 'fake',
      workspaceId: 'test',
      connectionId,
      cacheDir,
      retries: 0,
      fetch: fetcher,
    });
    const job = await acclimate.job('support', { channel: 'stable', reporter });
    assert.equal(
      job.prepare((verified) => {
        verified.payload.files[0]!.text = 'Mutated.';
        return verified.payload.files[0]!.text;
      }),
      'Mutated.',
    );
    assert.equal(job.prepare((verified) => verified.payload.files[0]!.text), 'Report receipts.');
    await reporter.flush();
    assert.deepEqual(
      events.map((event) => event.stage),
      ['resolved', 'downloaded', 'verified', 'prepared'],
    );
    const prepared = nativeSource.prepareInProcess(job);
    const receipt = prepared.reportStarted();
    assert.ok(receipt);
    assert.equal(receipt.stage, 'started');
    assert.equal(job.reportStarted(), receipt);
    await prepared.cleanup();
    const nativeStaged = await job.prepare((snapshot) =>
      prepareNativeFiles(snapshot, {
        mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
        prefix: 'acclimate-job-native-',
        target: 'codex',
      }),
    );
    try {
      assert.equal(nativeStaged.reportStarted(), receipt);
    } finally {
      await nativeStaged.cleanup();
    }
    await reporter.flush();
    assert.deepEqual(
      events.map((event) => event.stage),
      ['resolved', 'downloaded', 'verified', 'prepared', 'started'],
    );
  } finally {
    reporter.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('a job refuses an ambiguous bundle name before resolving a version', async () => {
  const acclimate = createAcclimate({
    baseUrl: 'http://localhost', token: 'fake', workspaceId: 'test',
    fetch: async (input) => {
      const url = new URL(String(input));
      assert(url.pathname.endsWith('/bundles'));
      return url.searchParams.has('cursor')
        ? Response.json({ items: [{ id: 'b2', name: 'support' }], nextCursor: null })
        : Response.json({ items: [{ id: 'b1', name: 'support' }], nextCursor: 'next' });
    },
  });
  await assert.rejects(acclimate.job('support', { channel: 'stable' }), /Multiple bundles share that name/);
});

test('a pinned offline job finds its bundle and version in the cache when the service is unreachable', async () => {
  const { ApiError, DeliveryError, TransportError } = await import('../../src/index.js');
  const cacheDir = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-job-offline-'));
  const bytes = JSON.stringify({ schemaVersion: 1, files: [{ kind: 'instruction', path: 'AGENTS.md', text: 'Run offline.' }] });
  const version = {
    id: 'version', bundleId: 'bundle', parentVersionId: null, createdAt: 'now',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  };
  let outage: 'none' | 'unreachable' | 'malformed' | 502 | 503 | 504 | 403 = 'none';
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (outage === 'unreachable') throw new TypeError('fetch failed');
    if (outage !== 'none' && outage !== 'malformed')
      return Response.json({ error: { code: 'x', message: 'x', requestId: 'r' } }, { status: outage });
    if (url.pathname.endsWith('/bundles') && outage === 'malformed') return Response.json({});
    if (url.pathname.endsWith('/bundles'))
      return Response.json({ items: [{ id: 'bundle', name: 'support' }], nextCursor: null });
    if (url.pathname.endsWith('/channels/stable'))
      return Response.json({ channel: 'stable', revision: '1', version });
    if (url.pathname.endsWith('/versions/version')) return Response.json(version);
    if (url.pathname.endsWith('/payload')) return new Response(bytes);
    return new Response('not found', { status: 404 });
  };
  const connect = (workspaceId = 'test', dir = cacheDir) =>
    createAcclimate({ baseUrl: 'http://localhost', token: 'fake', workspaceId, cacheDir: dir, retries: 0, fetch: fetcher });
  const pinned = { versionId: version.id, offline: { pinnedVersionId: version.id } };
  const cacheMiss = (error: unknown) => error instanceof DeliveryError && error.code === 'cache_miss';
  try {
    const acclimate = connect();
    // Nothing is cached yet, so an outage on the first job has nothing to fall back to.
    outage = 'unreachable';
    await assert.rejects(acclimate.job('support', pinned), cacheMiss);
    outage = 'none';
    const online = await acclimate.job('support', { channel: 'stable' });
    assert.equal(online.version.stale, false);

    for (outage of ['unreachable', 502, 503, 504] as const) {
      const job = await acclimate.job('support', pinned);
      assert.deepEqual(job.version.version, version);
      assert.equal(job.version.stale, true);
      assert.equal(job.instructions, 'Run offline.');
    }
    outage = 'unreachable';
    // A process that starts during the outage reads the same cache.
    assert.equal((await connect().job('support', pinned)).version.stale, true);

    // The fallback stays as narrow as the version's own: an outage, and the pinned version only.
    await assert.rejects(acclimate.job('support', { versionId: version.id }), TransportError);
    await assert.rejects(acclimate.job('support', { channel: 'stable' }), TransportError);
    await assert.rejects(
      acclimate.job('support', { versionId: 'another', offline: { pinnedVersionId: version.id } }),
      TransportError,
    );
    await assert.rejects(acclimate.job('never-resolved', pinned), cacheMiss);
    await assert.rejects(connect('another-workspace').job('support', pinned), cacheMiss);
    // Without a pin the cache is not consulted at all, so an unrecorded name fails as the outage.
    await assert.rejects(acclimate.job('never-resolved', { versionId: version.id }), TransportError);
    await assert.rejects(acclimate.job('never-resolved', { channel: 'stable' }), TransportError);
    // A listing the service answered, however malformed, is not an outage.
    outage = 'malformed';
    await assert.rejects(acclimate.job('support', pinned));
    outage = 'unreachable';

    // A record that names another bundle name is not used.
    const records: string[] = [];
    for (const name of await readdir(cacheDir)) {
      const file = join(cacheDir, name, 'entry.json');
      const entry = JSON.parse(await readFile(file, 'utf8'));
      if (typeof entry.bundleId !== 'string' || typeof entry.name !== 'string') continue;
      records.push(file);
      await writeFile(file, JSON.stringify({ ...entry, name: 'renamed' }));
      await assert.rejects(acclimate.job('support', pinned), cacheMiss);
      await writeFile(file, JSON.stringify(entry));
    }
    assert.equal(records.length, 1);
    assert.equal((await acclimate.job('support', pinned)).version.stale, true);

    // A cache too small for anything else still keeps what its own pinned offline job needs.
    const small = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-job-small-'));
    try {
      const tight = { ...pinned, maxCacheBytes: 1 };
      outage = 'none';
      assert.equal((await connect('test', small).job('support', tight)).version.stale, false);
      outage = 'unreachable';
      for (let run = 0; run < 2; run++)
        assert.equal((await connect('test', small).job('support', tight)).version.stale, true);
    } finally {
      await rm(small, { recursive: true, force: true });
    }
    outage = 403;
    await assert.rejects(
      acclimate.job('support', pinned),
      (error: unknown) => error instanceof ApiError && error.status === 403,
    );

    // While the service answers, the name is looked up again on every job.
    outage = 'none';
    requests.length = 0;
    assert.equal((await acclimate.job('support', pinned)).version.stale, false);
    assert.ok(requests.some((path) => path.endsWith('/bundles')));

    // A cached payload that no longer matches the version's digest is never served offline.
    for (const name of await readdir(cacheDir)) {
      const file = join(cacheDir, name, 'entry.json');
      const entry = JSON.parse(await readFile(file, 'utf8'));
      if (typeof entry.payloadBytes !== 'string') continue;
      const forged = bytes.replace('Run offline.', 'Run forged.');
      await writeFile(file, JSON.stringify({ ...entry, payloadBytes: Buffer.from(forged).toString('base64') }));
    }
    outage = 'unreachable';
    await assert.rejects(acclimate.job('support', pinned), TransportError);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('release uploads a child version, releases it with the read revision and skips an identical payload', async () => {
  const { fakeService } = await import('./fake-service.js');
  const { ApiError, payloadDigest } = await import('../../src/index.js');
  const service = await fakeService();
  try {
    const first = { schemaVersion: 1 as const, files: [{ path: 'AGENTS.md', kind: 'instruction' as const, text: 'One.\n' }] };
    const second = { schemaVersion: 1 as const, files: [{ path: 'AGENTS.md', kind: 'instruction' as const, text: 'Two.\n' }] };
    const bundle = service.addBundle('support', first);
    const [initial] = service.releases.get(`${bundle.id}:stable`)!;
    assert.equal(payloadDigest(first), initial.version.digest);
    let moveDuringRelease = false;
    const acclimate = createAcclimate({
      baseUrl: service.url, token: 'PRIVATE_CANARY', workspaceId: service.workspace, retries: 0,
      fetch: async (input, init) => {
        if (moveDuringRelease && init?.method === 'POST' && String(input).endsWith('/versions')) {
          const response = await fetch(input, init);
          service.release(bundle.id, 'stable', initial.version.id, 'Someone else');
          return response;
        }
        return fetch(input, init);
      },
    });
    await assert.rejects(acclimate.release('support', second, { reason: ' ' }), /reason is required/);
    const unchanged = await acclimate.release('support', first, { reason: 'Same' });
    assert.deepEqual([unchanged.changed, unchanged.version.id, unchanged.revision], [false, initial.version.id, '1']);
    assert.equal(service.traffic.filter((item) => item.method === 'POST').length, 0);
    const released = await acclimate.release('support', second, { reason: 'Second' });
    assert.deepEqual([released.changed, released.revision, released.channel], [true, '2', 'stable']);
    assert.equal(released.version.parentVersionId, initial.version.id);
    const [versionWrite, releaseWrite] = service.traffic.filter((item) => item.method === 'POST');
    assert.equal(releaseWrite.body.expectedRevision, '1');
    assert.equal(releaseWrite.body.unevaluatedReason, 'Second');
    assert.ok(versionWrite.key && releaseWrite.key && versionWrite.key !== releaseWrite.key);
    const beta = await acclimate.release('support', second, { channel: 'beta', reason: 'Try it' });
    assert.deepEqual([beta.revision, beta.version.parentVersionId], ['1', null]);
    moveDuringRelease = true;
    await assert.rejects(
      acclimate.release('support', { ...first, files: [{ ...first.files[0], text: 'Three.\n' }] }, { reason: 'Third' }),
      (error: unknown) => error instanceof ApiError && error.code === 'revision_conflict' && error.status === 409,
    );
    moveDuringRelease = false;
    const back = await acclimate.rollback('support', { reason: 'Undo' });
    assert.equal(back.version.id, released.version.id);
    assert.equal(back.revision, '4');
    await assert.rejects(acclimate.rollback('support', { channel: 'canary', reason: 'Undo' }), /no earlier version/);
    await assert.rejects(acclimate.release('missing', first, { reason: 'x' }), /No bundle with that name/);
  } finally {
    await service.close();
  }
});
