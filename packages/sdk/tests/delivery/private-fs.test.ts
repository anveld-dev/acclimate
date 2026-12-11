import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AcclimateClient,
  DeliveryError,
  prepareFiles,
  resolveAndCache,
  type VerifiedVersion,
} from '../../src/index.js';
import { prepareNativeFiles } from '../../src/native-files.js';

const bytes = Buffer.from(
  JSON.stringify({
    schemaVersion: 1,
    files: [{ path: 'instructions.md', kind: 'instruction', text: 'Private FS.' }],
  }),
);
const version = {
  id: 'v1',
  bundleId: 'b1',
  parentVersionId: null,
  digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  createdAt: '2026-11-14T00:00:00Z',
};

function makeClient(onPayload = () => {}) {
  return new AcclimateClient({
    baseUrl: 'https://private-fs.test',
    token: 'token',
    scope: 'private-fs-test',
    retries: 0,
    fetch: async (url) => {
      if (String(url).endsWith('/payload')) {
        onPayload();
        return new Response(bytes);
      }
      if (String(url).includes('/channels/')) {
        return Response.json({ channel: 'stable', revision: '1', version }, { headers: { etag: '"1"' } });
      }
      return Response.json(version);
    },
  });
}

const verified: VerifiedVersion = {
  version,
  payload: JSON.parse(bytes.toString('utf8')),
  resolvedAt: 0,
  stale: false,
};

test('dangling symlinks and non-directories are rejected for cacheDir and destination (including ancestors)', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-private-fs-'));
  const client = makeClient();
  try {
    const danglingCache = join(root, 'dangling-cache');
    await symlink(join(root, 'missing-target'), danglingCache);
    await assert.rejects(
      resolveAndCache(client, { workspaceId: 'w', bundleId: 'b1', versionId: 'v1' }, { cacheDir: danglingCache }),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_cache',
    );
    await assert.rejects(
      resolveAndCache(
        client,
        { workspaceId: 'w', bundleId: 'b1', versionId: 'v1' },
        { cacheDir: join(danglingCache, 'nested') },
      ),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_cache',
    );

    const fileAsCache = join(root, 'regular-file');
    await writeFile(fileAsCache, 'not a dir', { mode: 0o600 });
    await assert.rejects(
      resolveAndCache(client, { workspaceId: 'w', bundleId: 'b1', versionId: 'v1' }, { cacheDir: fileAsCache }),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_cache',
    );

    const danglingDest = join(root, 'dangling-dest');
    await symlink(join(root, 'missing-dest'), danglingDest);
    await assert.rejects(
      prepareFiles(verified, danglingDest),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_destination',
    );
    await assert.rejects(
      prepareFiles(verified, join(danglingDest, 'nested')),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_destination',
    );

    const openDir = join(root, 'public-dir');
    await mkdir(openDir, { mode: 0o755 });
    await chmod(openDir, 0o755);
    await assert.rejects(
      prepareFiles(verified, openDir),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_destination',
    );
    assert.equal((await stat(openDir)).mode & 0o777, 0o755);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A writable directory whose path crosses a symlink only root could have made, such as macOS's /tmp. */
async function systemSymlinkedDirectory(): Promise<string | undefined> {
  for (const candidate of [tmpdir(), '/tmp', '/var/tmp', '/var/lock']) {
    try {
      if ((await realpath(candidate)) === candidate) continue;
      await rm(await mkdtemp(join(candidate, 'acclimate-probe-')), { recursive: true });
      return candidate;
    } catch {
      // Missing or read-only on this system.
    }
  }
  return undefined;
}

test('a cacheDir and destination under a root-owned system symlink are accepted', async (t) => {
  const linked = await systemSymlinkedDirectory();
  if (!linked) return t.skip('this system has no writable directory behind a system symlink');
  // Not passed through realpath: the path the application names still crosses the symlink.
  const root = await mkdtemp(join(linked, 'acclimate-system-link-'));
  const canonical = await realpath(root);
  assert.notEqual(root, canonical);
  try {
    const cacheDir = join(root, 'cache');
    const resolved = await resolveAndCache(
      makeClient(),
      { workspaceId: 'w', bundleId: 'b1', versionId: 'v1' },
      { cacheDir },
    );
    assert.equal(resolved.payload.files[0]?.text, 'Private FS.');
    assert.equal((await stat(cacheDir)).mode & 0o777, 0o700);
    // Entries are written under the canonical path, so later reads cross no symlink.
    assert.ok((await readdir(join(canonical, 'cache'))).length >= 2);

    const destination = join(root, 'job');
    const prepared = await prepareFiles(verified, destination);
    assert.equal((await stat(destination)).mode & 0o777, 0o700);
    assert.deepEqual(
      prepared.files.map((file) => file.absolutePath),
      [join(canonical, 'job', 'instructions.md')],
    );
    assert.equal(await readFile(prepared.files[0]!.absolutePath, 'utf8'), 'Private FS.');
    await prepared.cleanup();

    const delivery = await makeClient().prepare({
      workspaceId: 'w',
      bundleId: 'b1',
      versionId: 'v1',
      cacheDir,
      destination: join(root, 'delivery'),
    });
    assert.equal(delivery.directory, join(canonical, 'delivery'));
    assert.equal(delivery.files[0]?.absolutePath, join(canonical, 'delivery', 'instructions.md'));
    await delivery.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a symlink the current user created is rejected anywhere in the path, and named', async (t) => {
  const refuses = (code: string, at: string) => (error: unknown) =>
    error instanceof DeliveryError && error.code === code && error.message.endsWith(`: ${at}`);
  const selection = { workspaceId: 'w', bundleId: 'b1', versionId: 'v1' };
  const cases = [await mkdtemp(join(await realpath(tmpdir()), 'acclimate-user-link-'))];
  // The same links below a system symlink: following /tmp must not relax the rest of the walk.
  const linked = await systemSymlinkedDirectory();
  if (linked) cases.push(await mkdtemp(join(linked, 'acclimate-user-link-')));
  else t.diagnostic('this system has no writable directory behind a system symlink');
  try {
    for (const root of cases) {
      const canonical = await realpath(root);
      await mkdir(join(root, 'real', 'nested'), { recursive: true, mode: 0o700 });
      await symlink(join(canonical, 'real'), join(root, 'absolute'));
      await symlink('real', join(root, 'relative'));
      await symlink(join(canonical, 'real'), join(root, 'real', 'nested', 'deep'));
      for (const [path, at] of [
        [join(root, 'absolute'), join(canonical, 'absolute')],
        [join(root, 'absolute', 'cache'), join(canonical, 'absolute')],
        [join(root, 'relative', 'cache'), join(canonical, 'relative')],
        [join(root, 'real', 'nested', 'deep', 'cache'), join(canonical, 'real', 'nested', 'deep')],
      ] as const) {
        await assert.rejects(
          resolveAndCache(makeClient(), selection, { cacheDir: path }),
          refuses('unsafe_cache', at),
          path,
        );
        await assert.rejects(prepareFiles(verified, path), refuses('unsafe_destination', at), path);
      }
      // Nothing was created through a refused link.
      assert.deepEqual(await readdir(join(root, 'real')), ['nested']);
      assert.deepEqual(await readdir(join(root, 'real', 'nested')), ['deep']);
    }
  } finally {
    for (const root of cases) await rm(root, { recursive: true, force: true });
  }
});

test('loadEntry self-heals corrupt entry.json without swallowing unsafe_cache symlinks', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-cache-heal-'));
  const cacheDir = join(root, 'cache');
  let downloads = 0;
  const client = makeClient(() => {
    downloads++;
  });
  try {
    const selection = { workspaceId: 'w', bundleId: 'b1', channel: 'stable' };
    await resolveAndCache(client, selection, { cacheDir });
    assert.equal(downloads, 1);

    const entries = await readdir(cacheDir);
    assert.ok(entries.length >= 2);
    // Corrupt every entry.json with truncated JSON and non-object JSON.
    for (const [index, name] of entries.entries()) {
      await writeFile(join(cacheDir, name, 'entry.json'), index === 0 ? '{truncated' : 'null');
    }

    const healed = await resolveAndCache(client, selection, { cacheDir });
    assert.equal(healed.payload.files[0]?.text, 'Private FS.');
    assert.equal(downloads, 2);

    // Replace every entry.json with a symlink: loadEntry must fail closed with unsafe_cache.
    for (const name of await readdir(cacheDir)) {
      const targetEntry = join(cacheDir, name, 'entry.json');
      await rm(targetEntry);
      await symlink(join(root, 'nonexistent'), targetEntry);
    }
    await assert.rejects(
      resolveAndCache(client, selection, { cacheDir }),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_cache',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prepareNativeFiles creates a canonical realpath cwd', async () => {
  const staged = await prepareNativeFiles(verified, {
    mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
    prefix: 'acclimate-canonical-',
    target: 'codex',
  });
  try {
    assert.equal(staged.cwd, await realpath(staged.cwd));
  } finally {
    await staged.cleanup();
  }
});

test('a system link is one nobody else could have placed, and root trusts only links held in /', async (t) => {
  const { ensurePrivateDirectory, privateFsInternals } = await import('../../src/private-fs.js');
  const saved = { ...privateFsInternals };
  t.after(() => Object.assign(privateFsInternals, saved));
  // Stand in for root: this user's links, in directories only this user can write, count as
  // system links.
  privateFsInternals.systemUid = process.getuid!();
  privateFsInternals.runsAsRoot = () => false;
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-system-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const refused = (path: string) =>
    assert.rejects(
      ensurePrivateDirectory(path, 'unsafe_cache'),
      (error: unknown) => error instanceof DeliveryError && error.code === 'unsafe_cache',
    );
  await mkdir(join(root, 'real', 'inner'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'holder', 'sub'), { recursive: true, mode: 0o755 });
  await chmod(join(root, 'holder'), 0o755);
  await symlink('../real', join(root, 'holder', 'link'));
  await symlink('link', join(root, 'holder', 'chained'));
  await symlink('../../real/./inner', join(root, 'holder', 'sub', 'dotted'));
  await symlink('loop-b', join(root, 'holder', 'loop-a'));
  await symlink('loop-a', join(root, 'holder', 'loop-b'));

  // Relative, chained and `..` targets are walked part by part to the real directory.
  assert.equal(
    await ensurePrivateDirectory(join(root, 'holder', 'link', 'cache'), 'unsafe_cache'),
    join(root, 'real', 'cache'),
  );
  assert.equal(
    await ensurePrivateDirectory(join(root, 'holder', 'chained', 'cache'), 'unsafe_cache'),
    join(root, 'real', 'cache'),
  );
  assert.equal(
    await ensurePrivateDirectory(join(root, 'holder', 'sub', 'dotted', 'cache'), 'unsafe_cache'),
    join(root, 'real', 'inner', 'cache'),
  );
  await refused(join(root, 'holder', 'loop-a', 'cache'));

  // Sticky or not: someone who can add entries to the holding directory could plant a hard link
  // to a root-owned symlink there.
  for (const mode of [0o777, 0o1777, 0o770, 0o720, 0o702]) {
    await chmod(join(root, 'holder'), mode);
    await refused(join(root, 'holder', 'link', `cache-${mode.toString(8)}`));
  }
  await chmod(join(root, 'holder'), 0o755);
  assert.deepEqual(await readdir(join(root, 'real')), ['cache', 'inner']);

  // Root owns every link its own tools create, so ownership marks nothing for a root process.
  privateFsInternals.runsAsRoot = () => true;
  await refused(join(root, 'holder', 'link', 'cache'));
  // A missing directory is not created when the caller only reads.
  privateFsInternals.runsAsRoot = () => false;
  await assert.rejects(
    ensurePrivateDirectory(join(root, 'real', 'absent', 'deeper'), 'unsafe_cache', { create: false }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
  );
  assert.deepEqual(await readdir(join(root, 'real')), ['cache', 'inner']);
});
