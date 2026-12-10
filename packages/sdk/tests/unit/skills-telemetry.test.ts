import assert from 'node:assert/strict';
import { chmod, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compatibilityIssues,
  createSkillLookup,
  DeliveryError,
  extractBundleSkills,
  nativeSource,
  renderBundlePrompt,
  selectApprovedMemory,
  systemPrompt,
  telemetryAttributes,
  telemetryMetadata,
  type BundlePayload,
  type DeliveredVersion,
  type VerifiedVersion,
} from '../../src/index.js';
import { composeCleanup } from '../../src/delivery-source.js';
import { prepareNativeFiles, TranscriptError, transcriptTail } from '../../src/native-files.js';

const payload: BundlePayload = {
  schemaVersion: 1,
  files: [
    { path: 'instructions.md', kind: 'instruction', text: 'Be helpful and concise.' },
    {
      path: 'skills/triage/SKILL.md',
      kind: 'skill',
      text: '---\nname: triage\ndescription: Classify incoming tickets\n---\nAlways assign P0-P3.',
    },
    {
      path: 'skills/triage/rubric.md',
      kind: 'skill',
      text: 'P0 means production outage.',
    },
    { path: 'memory/customer-notes.md', kind: 'memory', text: 'VIP account.' },
    { path: 'memory/internal.md', kind: 'memory', text: 'Internal note.' },
  ],
};

const verified: VerifiedVersion = {
  version: {
    id: 'ver_123',
    bundleId: 'bun_456',
    parentVersionId: null,
    digest: 'sha256:abcdef',
    createdAt: '2026-11-27T00:00:00Z',
  },
  payload,
  resolution: {
    channel: 'stable',
    revision: '7',
    version: {
      id: 'ver_123',
      bundleId: 'bun_456',
      parentVersionId: null,
      digest: 'sha256:abcdef',
      createdAt: '2026-11-27T00:00:00Z',
    },
  },
  resolvedAt: 1700000000000,
  stale: false,
};

test('extractBundleSkills parses frontmatter and supporting files', () => {
  const skills = extractBundleSkills(payload);
  assert.equal(skills.length, 1);
  assert.equal(skills[0]?.name, 'triage');
  assert.equal(skills[0]?.description, 'Classify incoming tickets');
  assert.equal(skills[0]?.body, 'Always assign P0-P3.');
  assert.deepEqual(skills[0]?.files, [{ path: 'rubric.md', text: 'P0 means production outage.' }]);

  const literalSkills = extractBundleSkills({
    schemaVersion: 1,
    files: [
      {
        path: 'skills/multi/SKILL.md',
        kind: 'skill',
        text: '---\nname: multi\ndescription: |-\n  Line one.\n\n  Line two.\n---\nBody.',
      },
    ],
  });
  assert.equal(literalSkills[0]?.description, 'Line one.\n\nLine two.');

  const quotedSkills = extractBundleSkills({
    schemaVersion: 1,
    files: [
      {
        path: 'skills/quoted/SKILL.md',
        kind: 'skill',
        text: '---\nname: quoted\ndescription: "  keep spaces  "\n---\nBody.',
      },
    ],
  });
  assert.equal(quotedSkills[0]?.description, '  keep spaces  ');

  const trailingSpacesIssues = compatibilityIssues(
    {
      schemaVersion: 1,
      files: [
        {
          path: 'skills/short/SKILL.md',
          kind: 'skill',
          text: '---\nname: short\ndescription: X   \n---\nBody.',
        },
      ],
    },
    'codex',
  );
  assert.equal(trailingSpacesIssues[0]?.code, 'skill_metadata');

  const trace = transcriptTail();
  trace.add({ event: 'step' });
  const err = trace.failure('run failed');
  assert.ok(err instanceof TranscriptError);
  assert.equal(err.name, 'TranscriptError');
});

test('renderBundlePrompt matches systemPrompt by default and supports filtering', () => {
  assert.equal(renderBundlePrompt(payload), systemPrompt(payload));

  const withoutSkills = renderBundlePrompt(payload, {
    includeSkills: false,
    approvedMemoryPaths: ['memory/customer-notes.md'],
  });
  assert.ok(withoutSkills.includes('Be helpful and concise.'));
  assert.ok(!withoutSkills.includes('Classify incoming tickets'));
  assert.ok(withoutSkills.includes('VIP account.'));
  assert.ok(!withoutSkills.includes('Internal note.'));
});

test('selectApprovedMemory rejects unknown memory paths', () => {
  assert.throws(
    () => selectApprovedMemory(payload, ['memory/missing.md']),
    (error: unknown) => error instanceof DeliveryError && error.code === 'invalid_payload',
  );
});

test('createSkillLookup lists and reads manifests and supporting files safely', () => {
  const lookup = createSkillLookup(payload);
  assert.deepEqual(lookup.listSkills(), [
    { name: 'triage', description: 'Classify incoming tickets', files: ['rubric.md'] },
  ]);
  assert.ok(lookup.readSkill('triage').includes('Always assign P0-P3.'));
  assert.equal(lookup.readSkill('triage', 'rubric.md'), 'P0 means production outage.');
  assert.throws(() => lookup.readSkill('missing'), DeliveryError);
  assert.throws(() => lookup.readSkill('triage', '../secret.md'), DeliveryError);
});

test('telemetryAttributes and telemetryMetadata emit standard OTel attributes', () => {
  const attrs = telemetryAttributes(verified);
  assert.deepEqual(attrs, {
    'acclimate.bundle_id': 'bun_456',
    'acclimate.version_id': 'ver_123',
    'acclimate.digest': 'sha256:abcdef',
    'acclimate.stale': false,
    'acclimate.channel': 'stable',
    'acclimate.revision': '7',
  });
  assert.deepEqual(telemetryMetadata(verified), attrs);
});

const sdkSrcDir = fileURLToPath(new URL('../../src/', import.meta.url));

async function runtimeImportsOf(filename: string): Promise<string[]> {
  const source = await readFile(filename, 'utf8');
  const specifiers: string[] = [];
  for (const match of source.matchAll(
    /^\s*(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
  )) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec) specifiers.push(spec);
  }
  return specifiers;
}

test('pure SDK modules (skills, telemetry, validation, plugin-prep) have zero Node built-in runtime imports', async () => {
  const entryModules = [
    'skills.ts',
    'telemetry.ts',
    'validation.ts',
    'compatibility.ts',
    'errors.ts',
    'json.ts',
    'delivery-source.ts',
    'plugin-prep.ts',
  ];
  const visited = new Set<string>();
  const nodeImports: string[] = [];

  async function walk(file: string): Promise<void> {
    if (visited.has(file)) return;
    visited.add(file);
    for (const spec of await runtimeImportsOf(file)) {
      if (spec.startsWith('node:')) {
        nodeImports.push(`${path.relative(sdkSrcDir, file)} -> ${spec}`);
        continue;
      }
      if (spec.startsWith('.')) {
        const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
        await walk(resolved);
      }
    }
  }

  for (const entry of entryModules) {
    await walk(path.join(sdkSrcDir, entry));
  }
  assert.deepEqual(nodeImports, []);
});

test('client, prepare, cache, and errors have no runtime import cycles', async () => {
  const roots = ['client.ts', 'prepare.ts', 'cache.ts', 'errors.ts', 'validation.ts', 'compatibility.ts'];
  const state = new Map<string, 'visiting' | 'done'>();
  const cycles: string[] = [];

  async function visit(file: string, stack: string[]): Promise<void> {
    const rel = path.relative(sdkSrcDir, file);
    if (state.get(rel) === 'done') return;
    if (state.get(rel) === 'visiting') {
      cycles.push([...stack, rel].join(' -> '));
      return;
    }
    state.set(rel, 'visiting');
    for (const spec of await runtimeImportsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const next = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
      await visit(next, [...stack, rel]);
    }
    state.set(rel, 'done');
  }

  for (const root of roots) {
    await visit(path.join(sdkSrcDir, root), []);
  }
  assert.deepEqual(cycles, []);
});

test('concurrent cleanup calls invoke release() once and composeCleanup runs release() in finally when staged cleanup throws', async () => {
  let releases = 0;
  let unblockRelease!: () => void;
  const gate = new Promise<void>((resolve) => {
    unblockRelease = resolve;
  });
  const delivery: DeliveredVersion = {
    version: verified,
    reportStarted: () => null,
    async cleanup() {
      releases += 1;
      await gate;
    },
  };

  const prepared = nativeSource.prepareInProcess(delivery);
  const first = prepared.cleanup();
  const second = prepared.cleanup();
  const third = prepared.cleanup();
  unblockRelease();
  await Promise.all([first, second, third]);
  await prepared.cleanup();
  assert.equal(releases, 1);

  let primaryCalls = 0;
  let secondaryCalls = 0;
  const failingCleanup = composeCleanup(
    async () => {
      primaryCalls += 1;
      await Promise.resolve();
      throw new Error('staged cleanup failed');
    },
    async () => {
      secondaryCalls += 1;
    },
  );
  const results = await Promise.allSettled([failingCleanup(), failingCleanup()]);
  assert.equal(primaryCalls, 1);
  assert.equal(secondaryCalls, 1);
  assert.ok(results.every((r) => r.status === 'rejected' && /staged cleanup failed/.test(String(r.reason))));

  // Verify real prepareNativeFiles also invokes release() once under concurrent cleanup and in finally on rm failure.
  let nativeReleases = 0;
  let unblockNative!: () => void;
  const nativeGate = new Promise<void>((resolve) => {
    unblockNative = resolve;
  });
  const staged = await prepareNativeFiles(
    {
      version: verified,
      reportStarted: () => null,
      async cleanup() {
        nativeReleases += 1;
        await nativeGate;
      },
    },
    {
      mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
      prefix: 'acclimate-concurrent-cleanup-',
      target: 'codex',
    },
  );
  const c1 = staged.cleanup();
  const c2 = staged.cleanup();
  unblockNative();
  await Promise.all([c1, c2]);
  assert.equal(nativeReleases, 1);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    let finallyReleased = 0;
    const locked = await prepareNativeFiles(
      {
        version: verified,
        reportStarted: () => null,
        async cleanup() {
          finallyReleased += 1;
        },
      },
      {
        mapping: { instructionPath: 'AGENTS.md', skillRoot: '.agents/skills', memoryRoot: '.acclimate/memory' },
        prefix: 'acclimate-finally-cleanup-',
        target: 'codex',
      },
    );
    const lockedDir = path.join(locked.cwd, '.agents', 'skills', 'triage');
    try {
      await chmod(lockedDir, 0o500);
      await assert.rejects(() => locked.cleanup());
      assert.equal(finallyReleased, 1);
    } finally {
      await chmod(lockedDir, 0o700).catch(() => {});
      await rm(locked.cwd, { recursive: true, force: true });
    }
  }
});
