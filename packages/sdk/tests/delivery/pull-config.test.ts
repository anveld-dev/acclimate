import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CliError, readPullConfig } from '../../src/pull-config.js';

const refuses = (code: string) => (error: unknown) => error instanceof CliError && error.code === code;

/** A private config and its token file in `directory`, both named by paths through it. */
async function privateConfig(directory: string, tokenFile = join(directory, 'read-token')) {
  await writeFile(join(directory, 'read-token'), 'PRIVATE_CANARY\n', { mode: 0o600 });
  const config = join(directory, 'pull.json');
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      serviceUrl: 'https://api.example.com',
      workspaceId: 'workspace',
      scope: 'support-agent',
      cacheDir: join(directory, 'cache'),
      tokenFile,
    }),
    { mode: 0o600 },
  );
  return config;
}

/** A writable directory whose path crosses a symlink only root could have made, such as macOS's /tmp. */
async function systemSymlinkedDirectory(): Promise<string | undefined> {
  for (const candidate of [tmpdir(), '/tmp', '/var/tmp']) {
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

test('a config and token file whose paths cross a root-owned system symlink are read', async (t) => {
  const linked = await systemSymlinkedDirectory();
  if (!linked) return t.skip('this system has no writable directory behind a system symlink');
  // Not passed through realpath: the paths the operator names still cross the symlink.
  const directory = await mkdtemp(join(linked, 'acclimate-pull-config-'));
  assert.notEqual(directory, await realpath(directory));
  try {
    const config = await privateConfig(directory);
    assert.deepEqual(await readPullConfig(config, {}), {
      serviceUrl: 'https://api.example.com',
      workspaceId: 'workspace',
      scope: 'support-agent',
      cacheDir: join(directory, 'cache'),
      token: 'PRIVATE_CANARY',
    });

    // Crossing the system symlink relaxes nothing else on the way to the file.
    await mkdir(join(directory, 'real'), { mode: 0o700 });
    await privateConfig(join(directory, 'real'));
    await symlink(join(directory, 'real'), join(directory, 'linked'));
    await symlink(config, join(directory, 'linked.json'));
    await assert.rejects(readPullConfig(join(directory, 'linked', 'pull.json'), {}), refuses('config.permissions'));
    await assert.rejects(readPullConfig(join(directory, 'linked.json'), {}), refuses('config.permissions'));
    await chmod(directory, 0o755);
    await assert.rejects(readPullConfig(config, {}), refuses('config.permissions'));
    await chmod(directory, 0o700);
    await chmod(config, 0o644);
    await assert.rejects(readPullConfig(config, {}), refuses('config.permissions'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a config or token file behind a symlink the current user created is refused', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acclimate-pull-config-'));
  const dropped = join('/tmp', `acclimate-user-link-${process.pid}-${Date.now()}`);
  try {
    const real = join(root, 'real');
    await mkdir(real, { mode: 0o700 });
    const config = await privateConfig(real);
    assert.equal((await readPullConfig(config, {})).token, 'PRIVATE_CANARY');
    await symlink(real, join(root, 'absolute'));
    await symlink('real', join(root, 'relative'));
    await symlink(config, join(real, 'linked.json'));
    const refused = [
      join(root, 'absolute', 'pull.json'),
      join(root, 'relative', 'pull.json'),
      join(real, 'linked.json'),
    ];
    // Root owns /tmp, but not a link this user drops into it.
    const inTmp = await symlink(real, dropped).then(
      () => true,
      () => false,
    );
    if (inTmp && process.getuid?.() !== 0) refused.push(join(dropped, 'pull.json'));
    for (const path of refused)
      await assert.rejects(readPullConfig(path, {}), refuses('config.permissions'), path);

    await privateConfig(real, join(root, 'absolute', 'read-token'));
    await assert.rejects(readPullConfig(config, {}), refuses('config.permissions'));

    // A missing file or directory is reported, and no directory is created on the way.
    await assert.rejects(readPullConfig(join(real, 'missing.json'), {}), refuses('config.unreadable'));
    await assert.rejects(
      readPullConfig(join(root, 'missing', 'nested', 'pull.json'), {}),
      refuses('config.unreadable'),
    );
    await assert.rejects(access(join(root, 'missing')), { code: 'ENOENT' });
  } finally {
    await rm(dropped, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
