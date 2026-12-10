// Exercise preparation from the installed SDK without provider credentials.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareFiles } from '@anveld/acclimate-sdk';

const root = await mkdtemp(path.join(await realpath(tmpdir()), 'native-delivery-'));
try {
  const text = 'Keep payment retries request-scoped.';
  const payload = {schemaVersion: 1, files: [{path: 'instructions.md', kind: 'instruction', text}]};
  const digest = `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
  const staged = await prepareFiles(
    {
      version: {
        id: 'fixture',
        bundleId: 'fixture',
        parentVersionId: null,
        digest,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      payload,
      resolvedAt: Date.now(),
      stale: false,
    },
    path.join(root, 'job'),
  );
  try {
    console.log(JSON.stringify({instructions: await readFile(staged.files[0].absolutePath, 'utf8')}));
  } finally {
    await staged.cleanup();
  }
} finally {
  await rm(root, {recursive: true, force: true});
}
