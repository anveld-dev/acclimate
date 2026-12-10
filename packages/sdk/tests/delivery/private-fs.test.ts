import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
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
