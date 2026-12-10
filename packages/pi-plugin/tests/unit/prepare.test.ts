import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { prepare } from '../../src/index.js';
import type { VerifiedVersion } from '@anveld/acclimate-sdk';

const verified: VerifiedVersion = {
  version: { id: 'v3', bundleId: 'b', parentVersionId: null, digest: 'd', createdAt: 'now' },
  resolvedAt: 0,
  stale: false,
  payload: {
    schemaVersion: 1,
    files: [
      { path: 'instructions/core.md', kind: 'instruction', text: 'Pi instruction.' },
      {
        path: 'skills/lookup/SKILL.md',
        kind: 'skill',
        text: '---\nname: lookup\ndescription: Find values.\n---\nUse me.',
      },
      { path: 'memory/private.md', kind: 'memory', text: 'Memory stays host supplied.' },
    ],
  },
};

test('Pi preparation creates resource-loader inputs without selecting a made-up native memory option', async () => {
  const prepared = await prepare(verified);
  try {
    assert.equal(prepared.resources.length, 3);
    assert.equal(
      await readFile(prepared.resources[1]!.absolutePath, 'utf8'),
      verified.payload.files[1]!.text,
    );
    assert.equal(
      await readFile(prepared.resources[2]!.absolutePath, 'utf8'),
      'Memory stays host supplied.',
    );
    assert.equal(prepared.memoryFiles[0]!.path, 'memory/private.md');
    assert.equal(prepared.memoryFiles[0]!.text, 'Memory stays host supplied.');
  } finally {
    await prepared.cleanup();
  }
  await assert.rejects(access(prepared.cwd), { code: 'ENOENT' });
});

test('Pi rejects malformed skill paths and duplicate payload paths before staging', async () => {
  const badPath = structuredClone(verified);
  badPath.payload.files[1]!.path = 'skills/../SKILL.md';
  await assert.rejects(prepare(badPath), /invalid file/);
  const duplicate = structuredClone(verified);
  duplicate.payload.files.push({ ...duplicate.payload.files[1]!, path: 'SKILLS/LOOKUP/skill.md' });
  await assert.rejects(prepare(duplicate), /duplicate or case-colliding paths/);
  const prefix = structuredClone(verified);
  prefix.payload.files.push({ path: 'memory', kind: 'memory', text: 'file collides with memory/' });
  await assert.rejects(prepare(prefix), /file\/directory path collision/);
});

test('Pi forwards approvedMemoryPaths for filtering, empty omission and unknown-path rejection', async () => {
  const multiMemory = structuredClone(verified);
  multiMemory.payload.files.push({ path: 'memory/extra.md', kind: 'memory', text: 'Extra memory.' });

  const filtered = await prepare(multiMemory, { approvedMemoryPaths: ['memory/extra.md'] });
  try {
    assert.deepEqual(
      filtered.memoryFiles.map((file) => ({ path: file.path, text: file.text })),
      [{ path: 'memory/extra.md', text: 'Extra memory.' }],
    );
    assert.deepEqual(
      filtered.resources.filter((resource) => resource.kind === 'memory').map((r) => r.path),
      ['memory/extra.md'],
    );
    await assert.rejects(
      access(path.join(filtered.cwd, '.acclimate', 'memory', 'memory', 'private.md')),
      { code: 'ENOENT' },
    );
  } finally {
    await filtered.cleanup();
  }

  const omitted = await prepare(multiMemory, { approvedMemoryPaths: [] });
  try {
    assert.deepEqual(omitted.memoryFiles, []);
    assert.equal(omitted.resources.some((resource) => resource.kind === 'memory'), false);
    await assert.rejects(access(path.join(omitted.cwd, '.acclimate')), { code: 'ENOENT' });
  } finally {
    await omitted.cleanup();
  }

  await assert.rejects(
    prepare(multiMemory, { approvedMemoryPaths: ['memory/missing.md'] }),
    /Approved memory not found/,
  );
});
