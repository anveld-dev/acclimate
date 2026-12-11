import { consoleEnvironment } from './console-fixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { allPages, CHANNEL_READ_CONCURRENCY, mapConcurrent } from '../src/server/listing';
import { readAccessState } from '../src/server/access-core';
import { readConnectionsState } from '../src/server/integration-core';
import { listSetup } from '../src/server/setup';

test('listing preserves opaque cursors and rejects direct and longer cursor cycles', async () => {
  const cursor = 'opaque /+?=\u2603';
  const observed: (string | undefined)[] = [];
  const items = await allPages(async (next) => {
    observed.push(next);
    return next ? { items: [2], nextCursor: null } : { items: [1], nextCursor: cursor };
  });
  assert.deepEqual(items, [1, 2]);
  assert.deepEqual(observed, [undefined, cursor]);
  for (const cycle of [
    ['same', 'same'],
    ['first', 'second', 'first'],
  ]) {
    let calls = 0;
    await assert.rejects(
      allPages(async () => ({ items: [calls], nextCursor: cycle[calls++] })),
      /Repeated listing cursor/,
    );
    assert.equal(calls, cycle.length);
  }
});

const env = {
  ...consoleEnvironment,
  CONSOLE_WORKSPACE: 'project',
  CONSOLE_BUNDLE: 'bundle',
  CONSOLE_CHANNEL: 'stable',
};
const identity = {
  userId: '12345678-1234-4234-8234-123456789012',
  issuer: 'https://fixture.invalid',
  subject: 'person',
};

for (const [name, limit, read] of [
  ['setup', 1000, (fetcher: typeof fetch) => listSetup(env, fetcher)],
  ['access', 1001, (fetcher: typeof fetch) => readAccessState(env, fetcher)],
  [
    'integration',
    1001,
    (fetcher: typeof fetch) => readConnectionsState(env, { workspaceId: 'project' }, fetcher),
  ],
] as const) {
  test(`${name} retains its page limit and rejects continued listings without another read`, async () => {
    for (const continues of [false, true]) {
      let pages = 0;
      const result = await read(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/auth/session')) return Response.json(identity);
        if (url.pathname === '/v1/workspaces') {
          assert.equal(url.searchParams.get('cursor'), pages ? `page-${pages}` : null);
          pages++;
          return Response.json({
            items: pages === 1 ? [{ id: 'project', name: 'Project', role: 'admin' }] : [],
            nextCursor: pages < limit || continues ? `page-${pages}` : null,
          });
        }
        if (url.pathname.endsWith('/channels/stable'))
          return Response.json({ channel: 'stable', revision: '1', version: { id: 'version' } });
        return Response.json({ items: [], nextCursor: null });
      });
      assert.equal(result.ok, !continues);
      assert.equal(pages, limit);
      if (!result.ok) assert.doesNotMatch(result.message, /page-|cursor|safe page limit/);
    }
  });
}

test('access traverses encoded opaque cursors and projects only safe fields from every page', async () => {
  const cursor = 'opaque /+?=\u2603';
  let pages = 0;
  const result = await readAccessState(env, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/session')) return Response.json(identity);
    assert.equal(url.searchParams.get('cursor'), pages ? cursor : null);
    pages++;
    return Response.json({
      items: [{ id: `project-${pages}`, name: 'Project', role: 'viewer', secret: 'PRIVATE' }],
      nextCursor: pages === 1 ? cursor : null,
    });
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.projects, [
    { id: 'project-1', name: 'Project', role: 'viewer' },
    { id: 'project-2', name: 'Project', role: 'viewer' },
  ]);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('access rejects malformed later pages without exposing partial projects or cursor diagnostics', async () => {
  for (const malformed of [true, false]) {
    let pages = 0;
    const result = await readAccessState(env, async (input) => {
      if (String(input).includes('/auth/session')) return Response.json(identity);
      pages++;
      return Response.json({
        items: malformed && pages === 2 ? {} : [{ id: 'project', name: 'Project', role: 'admin' }],
        nextCursor: 'PRIVATE-CURSOR',
      });
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.projects, []);
    assert.equal(pages, 2);
    assert.ok(!JSON.stringify(result).includes('PRIVATE-CURSOR'));
  }
});

test('bounded mapping keeps input order, never exceeds its limit and stops after a failure', async () => {
  let running = 0;
  let peak = 0;
  const delays = [5, 1, 4, 0, 3, 2, 6, 1, 0, 2];
  const results = await mapConcurrent(delays, 3, async (delay, index) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, delay));
    running--;
    return index * 10;
  });
  assert.deepEqual(results, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  assert.equal(peak, 3);
  assert.deepEqual(await mapConcurrent([], 8, async () => 1), []);

  const started: number[] = [];
  await assert.rejects(
    mapConcurrent([0, 1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (item === 1) throw Error('listing failed');
      return item;
    }),
    /listing failed/,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(started.length <= 3, `started ${started.join(',')} after the failure`);
  await assert.rejects(
    mapConcurrent([1], 0, async () => 1),
    RangeError,
  );
});

/** A service with `count` bundles whose channel listings record how many run at once. */
function manyBundles(count: number) {
  let running = 0;
  let peak = 0;
  const channelReads: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/session')) return Response.json(identity);
    if (url.pathname === '/v1/workspaces')
      return Response.json({
        items: [{ id: 'project', name: 'Project', role: 'admin' }],
        nextCursor: null,
      });
    if (url.pathname === '/v1/workspaces/project/bundles')
      return Response.json({
        items: Array.from({ length: count }, (_, index) => ({
          id: `bundle-${index}`,
          name: `Bundle ${index}`,
          workspaceId: 'project',
        })),
        nextCursor: null,
      });
    const channels = url.pathname.match(/^\/v1\/workspaces\/project\/bundles\/([^/]+)\/channels$/);
    if (channels) {
      channelReads.push(channels[1]);
      running++;
      peak = Math.max(peak, running);
      // Finish out of order so the result order cannot come from completion order.
      await new Promise((resolve) => setTimeout(resolve, (count - channelReads.length) % 4));
      running--;
      return Response.json({
        items: [{ name: 'stable', revision: channels[1] }],
        nextCursor: null,
      });
    }
    return Response.json({ items: [], nextCursor: null });
  };
  return { fetcher, peak: () => peak, channelReads };
}

for (const [name, read] of [
  [
    'library',
    async (fetcher: typeof fetch) => {
      const result = await listSetup(env, fetcher, true);
      assert.equal(result.ok, true);
      return result.ok ? result.entries.map((entry) => entry.channels[0].revision) : [];
    },
  ],
  [
    'connections',
    async (fetcher: typeof fetch) => {
      const result = await readConnectionsState(env, { workspaceId: 'project' }, fetcher);
      assert.equal(result.ok, true);
      return result.ok ? result.state.bundles.map((bundle) => bundle.channels[0].revision) : [];
    },
  ],
] as const) {
  test(`${name} reads channels for many bundles at most ${CHANNEL_READ_CONCURRENCY} at a time, in bundle order`, async () => {
    const service = manyBundles(30);
    const revisions = await read(service.fetcher);
    assert.equal(service.channelReads.length, 30);
    assert.equal(service.peak(), CHANNEL_READ_CONCURRENCY);
    assert.deepEqual(
      revisions,
      Array.from({ length: 30 }, (_, index) => `bundle-${index}`),
    );
  });
}
