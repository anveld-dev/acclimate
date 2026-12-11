import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type {
  LearningCandidate,
  LearningLoop,
  LearningLoopRequest,
  LearningMemory,
  LearningRound,
  LearningRoundSummary,
} from '@anveld/acclimate-sdk';
import { learningTab } from '../src/components/bundle-learning';
import { readLearningState, type LearningState } from '../src/server/learning-core';
import { consoleEnvironment } from './console-fixture';

const scope = { workspaceId: 'acme', bundleId: '00000000-0000-4000-8000-000000000001' };
const base = `/v1/workspaces/acme/bundles/${scope.bundleId}`;
const path = base + '/learning';
const env = { ...consoleEnvironment, CONSOLE_ALLOW_EDITS: 'true' };
const body: LearningLoopRequest = {
  channel: 'canary',
  taskModel: 'task',
  judgeModel: 'judge',
  setting: { domain: 'support', benchmark: 'refunds' },
};
const timestamp = '2026-11-20T12:00:00Z';
const round: LearningRoundSummary = {
  id: '00000000-0000-4000-8000-000000000002',
  number: 1,
  diff: null,
  diagnosis: null,
  evolveScore: 0.9,
  trigger: 'start',
  incumbentReused: false,
  taskModel: 'task',
  judgeModel: 'judge',
  taskRevision: 2,
  state: 'completed',
  decision: 'adopted',
  reason: null,
  progress: { scored: 0, total: 0 },
  reverted: false,
  confirmedParentScore: null,
  confirmedAdoptionScore: null,
  parentVersionId: scope.bundleId,
  adoptedSample: 2,
  adoptedVersionId: scope.bundleId,
  incumbentScore: 0.9,
  heldOutScore: 0.8,
  heldOutError: null,
  createdAt: timestamp,
  endedAt: timestamp,
};
const loop: LearningLoop = {
  ...scope,
  ...body,
  status: 'running',
  pauseReason: null,
  taskRevision: 2,
  setting: { ...body.setting, policyModel: body.taskModel },
  admittedEvolve: 0,
  admittedHeldOut: 0,
  maxRoundsPerDay: 4,
  optimizerConfigured: true,
  waiting: null,
  alert: null,
  memoryRevision: 0,
  nextRound: 2,
  failedRounds: 0,
  enrolledBy: 'user:admin',
  createdAt: timestamp,
  updatedAt: timestamp,
  activeRound: null,
  rounds: [round],
};
const empty: Extract<LearningState, { ok: true }> = {
  ok: true,
  bundleName: 'Support',
  loop: null,
  channels: ['canary'],
  rounds: [],
  activeEvaluation: null,
  history: [],
  blocked: [],
  channelHead: null,
  progress: null,
  canManage: true,
  canEditCases: true,
  detail: null,
  memory: null,
};
const response = (value: unknown, status = 200) => Response.json(value, { status });
const notFound = () =>
  response({ error: { code: 'not_found', message: 'Learning loop not enrolled' } }, 404);
function bundleFixture(url: URL, role = 'admin'): Response | undefined {
  if (url.pathname === '/v1/workspaces') return response({ items: [{ id: 'acme', role }] });
  if (url.pathname === '/v1/workspaces/acme/bundles')
    return response({ items: [{ id: scope.bundleId, name: 'Support' }] });
  if (url.pathname === base + '/channels') return response({ items: [{ name: 'canary' }] });
}

test('distinguishes an unenrolled bundle from access and service errors', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === path) return notFound();
    return bundleFixture(url) ?? response({}, 500);
  };
  const state = await readLearningState(env, scope, fetcher);
  assert.deepEqual(state, empty);
  for (const status of [403, 503]) {
    const denied = await readLearningState(
      env,
      scope,
      async (input) =>
        bundleFixture(new URL(String(input))) ?? response({ error: { code: 'denied' } }, status),
    );
    assert.equal(denied.ok, false);
  }
});

test('round pagination uses before and round reads omit trace requests and held-out case data', async () => {
  const activeRound = { ...round, state: 'scoring_held_out' as const };
  const paths: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-acclimate-session'), env.CONSOLE_SESSION_TOKEN);
    paths.push(url.pathname + url.search);
    if (url.pathname === path) return response({ ...loop, activeRound });
    if (url.pathname === path + '/rounds')
      return url.searchParams.has('before')
        ? response({ items: [], next: null })
        : response({ items: [activeRound], next: 1 });
    if (url.pathname === path + '/rounds/' + round.id)
      return response({
        ...activeRound,
        evolveRevision: 1,
        evaluations: [
          {
            role: 'retained',
            sample: null,
            split: 'heldOut',
            status: 'running',
            cases: 2,
            reportedCases: 1,
            caseSummaries: [{ caseId: 'held-out sentinel' }],
            report: { trace: 'held-out trace sentinel' },
          },
          {
            role: 'incumbent',
            split: 'evolve',
            status: 'scored',
            caseSummaries: [
              {
                caseId: 'case-a',
                passedRollouts: 3,
                meanScore: 0.6,
                trace: 'evolve trace sentinel',
              },
            ],
          },
        ],
      });
    return bundleFixture(url) ?? response({}, 500);
  };
  const state = await readLearningState(env, scope, fetcher);
  assert.ok(state.ok);
  assert.deepEqual(
    paths.filter((item) => item.startsWith(path + '/rounds')),
    [path + '/rounds?limit=100', path + '/rounds?limit=100&before=1', path + '/rounds/' + round.id],
  );
  assert.equal(state.activeEvaluation?.status, 'running');
  assert.doesNotMatch(JSON.stringify(state), /sentinel/);
});

const changes = {
  edits: [{ path: 'AGENTS.md', oldText: 'Stop', newText: 'Retry' }],
  files: [],
};
const candidate: LearningCandidate = {
  sample: 2,
  status: 'evaluated',
  dropReason: null,
  diagnosis: { problem: { new: 'Agent stops early' }, predicted: ['case-a', 'case-b'] },
  rationale: 'Retry after an error',
  changes,
  scan: { clean: true, findings: [] },
  screen: { verdict: 'evaluate', reason: 'Targets the diagnosis' },
  versionId: 'released-version',
  evaluationId: 'evaluation',
  evolveScore: 1,
};
const detailRound: LearningRound = {
  ...round,
  channel: 'canary',
  channelRevision: '7',
  evolveRevision: 2,
  memoryRevision: 0,
  memoryDigest: 'memory-digest',
  historyDigest: null,
  setting: loop.setting,
  optimizerReasoningEffort: null,
  optimizerModel: 'optimizer',
  adoptedVersionId: candidate.versionId,
  selection: {
    decision: 'adopt',
    sample: 2,
    reason: 'Fixed the failures',
    versionId: candidate.versionId,
    digest: 'digest',
    model: 'optimizer',
    inputDigest: 'input-digest',
  },
  candidates: [
    { ...candidate, sample: 1, diagnosis: { problem: { id: 'P1' }, predicted: [] } },
    candidate,
    {
      ...candidate,
      sample: 3,
      status: 'dropped',
      dropReason: 'scanner-rejected',
      rationale: null,
      changes: null,
      diagnosis: null,
      screen: null,
      evolveScore: null,
      scan: { clean: false, findings: [{ rule: 'email', field: 'rationale', path: null }] },
    },
    {
      ...candidate,
      sample: 4,
      status: 'screened_out',
      screen: { verdict: 'skip', reason: 'Repeated a direction' },
    },
    { ...candidate, sample: 5, status: 'evaluation_failed', evolveScore: null },
  ],
  evaluations: [],
};
const provenance = { ...loop.setting, round: 1 };
const memory: LearningMemory = {
  currentRevision: 2,
  memoryRevision: 1,
  memoryDigest: 'memory-digest',
  improvementMemory: {
    schemaVersion: 1,
    memoryRevision: 1,
    problems: [
      {
        id: 'P1',
        rootCause: 'Agent stops early',
        openedRound: 1,
        attempts: [
          {
            round: 1,
            sample: 2,
            accepted: true,
            backfilled: false,
            what: { rationale: 'Keep trying', changes },
            files: ['AGENTS.md'],
            predicted: ['case-a', 'case-b'],
            fixed: ['case-a'],
            missed: ['case-b'],
            passed: 9,
            total: 10,
            domain: body.setting.domain,
            provenance,
          },
        ],
      },
    ],
  },
  records: [
    {
      revision: 1,
      problemId: 'P1',
      roundId: round.id,
      round: 1,
      versionId: 'released-version',
      provenance: {
        ...provenance,
        optimizerModel: 'optimizer',
        evolveRevision: 2,
      },
    },
  ],
};

test('round detail and historical memory load with the session for editors', async () => {
  const urls: string[] = [];
  const state = await readLearningState(
    env,
    scope,
    async (input, init) => {
      const url = new URL(String(input));
      assert.equal(
        new Headers(init?.headers).get('x-acclimate-session'),
        env.CONSOLE_SESSION_TOKEN,
      );
      urls.push(url.pathname + url.search);
      if (url.pathname === path) return response(loop);
      if (url.pathname === path + '/rounds') return response({ items: [round], next: null });
      if (url.pathname === path + '/rounds/' + round.id) return response(detailRound);
      if (url.pathname === path + '/memory') return response(memory);
      return bundleFixture(url, 'editor') ?? response({}, 500);
    },
    { round: String(round.number), memory: '1' },
  );
  assert.ok(state.ok);
  assert.equal(state.canManage, false);
  assert.equal(state.canEditCases, true);
  assert.ok(urls.includes(path + '/memory?revision=1'));
  assert.ok(state.detail?.ok);
  assert.deepEqual(state.detail.problems, { P1: 'Agent stops early' });
  assert.equal(state.detail.round.candidates.length, 5);
  assert.ok(state.memory?.ok);
  assert.equal(state.memory.memory.memoryRevision, 1);
});

test('whole-file changes use verified incumbent content for replacements and deletions', async () => {
  const current = JSON.stringify({
    schemaVersion: 1,
    files: [
      { kind: 'instruction', path: 'AGENTS.md', text: 'Original instructions' },
      { kind: 'memory', path: 'old.md', text: 'Removed note' },
    ],
  });
  const digest = 'sha256:' + createHash('sha256').update(current).digest('hex');
  const state = await readLearningState(
    env,
    scope,
    async (input) => {
      const url = new URL(String(input));
      if (url.pathname === path) return response(loop);
      if (url.pathname === path + '/rounds') return response({ items: [round], next: null });
      if (url.pathname === path + '/rounds/' + round.id)
        return response({
          ...detailRound,
          candidates: [
            {
              ...candidate,
              changes: {
                edits: [],
                files: [
                  { op: 'write', path: 'AGENTS.md', text: 'Replacement instructions' },
                  { op: 'delete', path: 'old.md' },
                ],
              },
            },
          ],
        });
      if (url.pathname === base + '/versions/' + round.parentVersionId)
        return response({ id: round.parentVersionId, digest });
      if (url.pathname === base + '/versions/' + round.parentVersionId + '/payload')
        return new Response(current);
      return bundleFixture(url) ?? response({}, 500);
    },
    { round: round.id },
  );
  assert.ok(state.ok && state.detail?.ok);
  assert.deepEqual(state.detail.parentFiles, [
    { path: 'AGENTS.md', text: 'Original instructions' },
    { path: 'old.md', text: 'Removed note' },
  ]);
});

test('sub-tabs follow the URL and old round and memory links keep working', () => {
  assert.equal(learningTab({}), 'overview');
  assert.equal(learningTab({ tab: 'tasks' }), 'tasks');
  assert.equal(learningTab({ tab: 'settings' }), 'settings');
  assert.equal(learningTab({ round: '3' }), 'overview');
  assert.equal(learningTab({ memory: 'latest' }), 'memory');
  assert.equal(learningTab({ tab: 'unknown' }), 'overview');
});
