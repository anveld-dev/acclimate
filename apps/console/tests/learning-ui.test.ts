import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import type {
  LearningCandidate,
  LearningLoop,
  LearningLoopRequest,
  LearningMemory,
  LearningRound,
  LearningRoundSummary,
} from '@anveld/acclimate-sdk';
import {
  BundleLearning,
  learningCommandNotice,
  nextProgressPollDelay,
  type LearningTab,
} from '../src/components/bundle-learning';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { activeRoundStates } from '../src/lib/learning';
import type { LearningState } from '../src/server/learning-core';
import { parseHtml } from './html-query';

const scope = { workspaceId: 'acme', bundleId: '00000000-0000-4000-8000-000000000001' };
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
const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ['/'] }),
});
const markup = (state: LearningState, tab: LearningTab = 'overview') =>
  renderToStaticMarkup(
    createElement(RouterContextProvider, {
      router,
      children: createElement(TooltipProvider, {
        children: createElement(BundleLearning, {
          scope,
          state,
          tab,
          refresh: async () => {},
        }),
      }),
    }),
  );
/** Every sub-tab of the Learning page, in order. */
const allTabs = (state: LearningState) =>
  (['overview', 'tasks', 'settings', 'memory'] as const).map((tab) => markup(state, tab)).join('');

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

test('parseHtml handles void elements, quoted attributes, comments and entities', () => {
  const doc = parseHtml(
    '<!--$--><section id="root" class="alpha beta" data-expr="a > b"><input disabled value=ok/><svg viewBox="0 0 10 10"><path d="M0 0"/></svg><p role="note">It&#x27;s &quot;fine&quot; &amp; &lt;safe&gt; &#39;now&#39;</p></section><!--/$-->',
  );
  const root = doc.byId('root');
  assert.ok(root);
  assert.equal(root.tag, 'section');
  assert.equal(root.hasClass('beta'), true);
  assert.equal(root.hasClass('gamma'), false);
  assert.equal(root.attr('data-expr'), 'a > b');
  const input = root.byTag('input')[0];
  assert.equal(input?.attr('disabled'), '');
  assert.equal(input?.attr('value'), 'ok');
  assert.equal(root.byTag('path').length, 1);
  assert.equal(root.byRole('note')[0]?.text(), 'It\'s "fine" & <safe> \'now\'');
  assert.equal(doc.byAttr('data-expr', /^a > /).length, 1);
  assert.equal(doc.find((el) => el.tag === 'p')?.text(), 'It\'s "fine" & <safe> \'now\'');
  assert.equal(doc.findAll((el) => el.tag === 'path').length, 1);
});

test('enrollment and recovery render for the appropriate states and roles', () => {
  const settingsDoc = parseHtml(markup(empty, 'settings'));
  assert.ok(settingsDoc.byTag('button').some((btn) => btn.text() === 'Save learning settings'));

  const overviewDoc = parseHtml(markup(empty));
  assert.ok(overviewDoc.text().includes('Learning is not set up for this bundle.'));
  const setupLink = overviewDoc.byTag('a').find((a) => a.text() === 'Set up learning');
  assert.ok(setupLink?.attr('href')?.endsWith('/learning?tab=settings'));

  assert.ok(parseHtml(markup({ ...empty, loop }, 'tasks')).text().includes('Import material'));
  assert.ok(
    parseHtml(markup(empty, 'tasks'))
      .text()
      .includes('Save the learning settings before you add tasks'),
  );
  assert.ok(
    parseHtml(markup({ ...empty, loop: { ...loop, status: 'paused' } }))
      .text()
      .includes('Start needs 20 more evolve and 20 more held-out'),
  );
  assert.equal(
    parseHtml(allTabs({ ...empty, canManage: false }))
      .text()
      .includes('Save learning settings'),
    false,
  );
  const deniedDoc = parseHtml(markup({ ok: false, message: 'Access denied' }));
  assert.ok(deniedDoc.byRole('alert').some((el) => el.text().includes('Access denied')));
});

test('renders round states, evaluation progress and decreasing measured scores', () => {
  for (const state of activeRoundStates) {
    const doc = parseHtml(
      markup({
        ...empty,
        loop: { ...loop, activeRound: { ...round, state } },
        activeEvaluation: {
          role: 'incumbent',
          sample: null,
          split: 'evolve',
          status: 'running',
          cases: 4,
          reportedCases: 2,
        },
      }),
    );
    const currentStep = doc.byAttr('aria-current', 'step')[0];
    assert.ok(currentStep?.text().endsWith(' (current)'));
    assert.ok(doc.text().includes('2 of 4 cases reported'));
  }
  const rawHtml = markup({
    ...empty,
    loop,
    rounds: [
      {
        ...round,
        id: 'fifth',
        number: 5,
        state: 'stopped',
        decision: null,
        reason: 'stopped',
        heldOutScore: null,
      },
      {
        ...round,
        id: 'fourth',
        number: 4,
        state: 'failed',
        decision: null,
        reason: 'incumbent-evaluation-failed',
        incumbentScore: null,
        heldOutScore: null,
      },
      {
        ...round,
        id: 'third',
        number: 3,
        heldOutError: 'held-out-evaluation-failed',
        heldOutScore: null,
        state: 'completed',
      },
      {
        ...round,
        id: 'kept-unchecked',
        number: 5,
        decision: 'kept',
        adoptedSample: null,
        adoptedVersionId: null,
        heldOutError: 'held-out-evaluation-failed',
        heldOutScore: null,
        state: 'completed',
      },
      {
        ...round,
        id: 'second',
        number: 2,
        decision: 'kept',
        reason: 'no-candidates',
        incumbentScore: 0.6,
        evolveScore: 0.6,
        heldOutScore: 0,
      },
      round,
    ],
  });
  const doc = parseHtml(rawHtml);
  const text = doc.text();
  assert.ok(text.includes('Round 1 · Evolve score · 90%'));
  assert.ok(text.includes('Round 2 · Evolve score · 60%'));
  assert.ok(text.includes('Round 2 · Held-out score (monitoring only) · 0%'));
  assert.ok(text.includes('This version was released, but the regression check could not run.'));
  assert.ok(text.includes('The regression check on held-out tasks could not run.'));
  assert.equal(rawHtml.includes('held-out-evaluation-failed'), false);
  assert.ok(
    doc
      .byTag('td')
      .some((td) => td.byAttr('data-tone', 'danger').some((s) => s.tag === 'span' && s.text() === 'Failed')),
  );
  assert.ok(
    doc
      .byTag('td')
      .some((td) => td.byAttr('data-tone', 'neutral').some((s) => s.tag === 'span' && s.text() === 'Stopped')),
  );
  const badges = doc.byAttr('data-slot', 'badge').map((b) => b.text());
  assert.ok(badges.includes('Adopted'));
  assert.ok(badges.includes('Kept'));
  assert.ok(text.includes('Small held-out sets'));
  assert.equal(
    doc.findAll((el) => ['Approve', 'Review', 'Rollout'].includes(el.text().trim())).length,
    0,
  );
});

test('round detail and historical memory render for editors', () => {
  const state: LearningState = {
    ...empty,
    loop,
    canManage: false,
    canEditCases: true,
    detail: {
      ok: true,
      parentFiles: null,
      problems: { P1: 'Agent stops early' },
      round: {
        id: detailRound.id,
        number: detailRound.number,
        channel: detailRound.channel,
        channelRevision: detailRound.channelRevision,
        reverted: false,
        confirmedParentScore: null,
        confirmedAdoptionScore: null,
        incumbentScore: detailRound.incumbentScore,
        candidates: detailRound.candidates,
        decision: detailRound.decision,
        reason: detailRound.reason,
        selection: detailRound.selection,
        adoptedSample: detailRound.adoptedSample,
        adoptedVersionId: detailRound.adoptedVersionId,
        state: detailRound.state,
        failureCause: null,
        createdAt: detailRound.createdAt,
        endedAt: detailRound.endedAt,
        incumbentEvaluationId: null,
      },
    },
    memory: { ok: true, memory },
  };
  const rawHtml = allTabs(state);
  const doc = parseHtml(rawHtml);
  const text = doc.text();
  assert.equal(doc.byTag('h4').filter((h) => h.text().startsWith('Sample ')).length, 5);
  const sample2 = doc.byTag('h4').find((h) => h.text().startsWith('Sample 2'));
  assert.ok(sample2);
  assert.equal(sample2.text(), 'Sample 2 · Adopted');
  assert.ok(sample2.byAttr('data-tone', 'success').some((s) => s.text() === 'Adopted'));
  assert.ok(doc.byTag('a').some((a) => a.attr('href')?.includes('#revision-8')));
  assert.ok(doc.byTag('code').some((c) => c.attr('title') === 'released-version'));
  for (const label of [
    'Adopted sample 2',
    'Fixed the failures',
    'The proposal failed the content scan.',
    'email · rationale',
    'Agent stops early',
    'Targets the diagnosis',
    'Screened out · Repeated a direction',
    'Passed screening · Targets the diagnosis',
    '2 cases',
    'AGENTS.md',
    '- Stop',
    '+ Retry',
    '100%, against 90% for the current version',
    'Round 1 · sample 2 · Accepted',
    '9 / 10',
    'Optimizer model optimizer · evolve revision 2',
    'Revision 1 of 2',
    'Export held-out tasks',
  ])
    assert.ok(text.includes(label), label);
  assert.equal(rawHtml.includes('appToken'), false);
  assert.equal(doc.findAll((el) => el.text().trim() === 'Pause').length, 0);
});

test('renders keep and empty candidate and memory states', () => {
  const state: LearningState = {
    ...empty,
    loop,
    detail: {
      ok: true,
      parentFiles: null,
      problems: null,
      round: {
        id: detailRound.id,
        number: detailRound.number,
        channel: detailRound.channel,
        channelRevision: detailRound.channelRevision,
        failureCause: null,
        incumbentEvaluationId: null,
        reverted: false,
        confirmedParentScore: null,
        confirmedAdoptionScore: null,
        incumbentScore: detailRound.incumbentScore,
        candidates: [],
        decision: 'kept',
        reason: 'no-survivors',
        selection: null,
        adoptedSample: detailRound.adoptedSample,
        adoptedVersionId: detailRound.adoptedVersionId,
        state: detailRound.state,
        createdAt: detailRound.createdAt,
        endedAt: detailRound.endedAt,
      },
    },
    memory: {
      ok: true,
      memory: { ...memory, improvementMemory: { ...memory.improvementMemory, problems: [] } },
    },
  };
  const overviewText = parseHtml(markup(state)).text();
  assert.ok(overviewText.includes('No candidates recorded'));
  assert.match(overviewText, /Kept the current version.*No candidate passed screening/);
  assert.ok(parseHtml(markup(state, 'memory')).text().includes('No problems recorded'));
});

test('whole-file changes render verified incumbent diffs for replacements and deletions', () => {
  const doc = parseHtml(
    markup({
      ...empty,
      loop,
      detail: {
        ok: true,
        problems: null,
        parentFiles: [
          { path: 'AGENTS.md', text: 'Original instructions' },
          { path: 'old.md', text: 'Removed note' },
        ],
        round: {
          id: detailRound.id,
          number: detailRound.number,
          channel: detailRound.channel,
          channelRevision: detailRound.channelRevision,
          reverted: false,
          confirmedParentScore: null,
          confirmedAdoptionScore: null,
          incumbentScore: detailRound.incumbentScore,
          decision: detailRound.decision,
          reason: detailRound.reason,
          selection: detailRound.selection,
          adoptedSample: detailRound.adoptedSample,
          adoptedVersionId: detailRound.adoptedVersionId,
          state: detailRound.state,
          failureCause: null,
          createdAt: detailRound.createdAt,
          endedAt: detailRound.endedAt,
          incumbentEvaluationId: null,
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
        },
      },
    }),
  );
  const text = doc.text();
  assert.ok(text.includes('- Original instructions'));
  assert.ok(text.includes('+ Replacement instructions'));
  assert.ok(text.includes('- Removed note'));
});

test('rollback is offered only on the live version and monitoring leads after start', () => {
  const doc = parseHtml(
    markup({
      ...empty,
      loop,
      rounds: [round, { ...round, id: 'older', adoptedVersionId: 'old' }],
      channelHead: round.adoptedVersionId,
    }),
  );
  assert.equal(doc.byTag('button').filter((b) => b.text() === 'Roll back').length, 1);
  assert.ok(doc.text().includes('Scores by round'));
  assert.equal(doc.text().includes('Learning setup'), false);
  assert.ok(parseHtml(markup({ ...empty, loop }, 'settings')).text().includes('Learning setup'));
  assert.equal(
    parseHtml(markup({ ...empty, loop, rounds: [round], channelHead: 'external' }))
      .byTag('button')
      .filter((b) => b.text() === 'Roll back').length,
    0,
  );
});

test('running controls, waiting instructions, rollout progress and restores use service state', () => {
  const active = {
    ...loop,
    activeRound: round,
    waiting: 'no-executor',
    alert: { roundId: round.id, score: 0.5, previousScore: 0.8, flippedTasks: 4, reverted: true },
  };
  const runningDoc = parseHtml(
    markup({
      ...empty,
      loop: active,
      rounds: [round],
      progress: { scored: 17, total: 100 },
      history: [{ time: timestamp, actor: 'person@example', roundId: round.id }],
      blocked: [
        { digest: 'removed-digest', createdAt: timestamp, removedBy: 'operator', note: 'bad answer' },
      ],
    }),
  );
  const text = runningDoc.text();
  assert.ok(runningDoc.byTag('code').some((c) => c.attr('title') === 'removed-digest'));
  for (const message of [
    'Stop learning',
    'start an executor',
    '17 of 100 rollouts scored',
    'restored the previous version',
    'person@example',
    'Unblock version',
  ])
    assert.ok(text.includes(message), message);
  const stoppedDoc = parseHtml(markup({ ...empty, loop: { ...loop, status: 'stopped', waiting: null } }));
  assert.equal(stoppedDoc.byTag('button').filter((b) => b.text() === 'Stop learning').length, 0);
  assert.ok(stoppedDoc.text().includes('automatically, without approval'));
});

test('a failed round, a waiting loop and an alert say what happened and what to do next', () => {
  const failed: LearningRoundSummary = {
    ...round,
    id: '00000000-0000-4000-8000-000000000009',
    number: 3,
    state: 'failed',
    decision: null,
    reason: 'incumbent-evaluation-failed',
    adoptedSample: null,
    adoptedVersionId: null,
    failureCause: { code: 'judge-budget', message: 'judge stopped at its token limit' },
  };
  const pausedText = parseHtml(
    markup({
      ...empty,
      loop: { ...loop, status: 'paused', pauseReason: 'failed-rounds' },
      rounds: [failed, round],
    }),
  ).text();
  assert.equal((pausedText.match(/Learning is paused\./g) ?? []).length, 1);
  assert.ok(pausedText.includes('Round 3 failed: The judge model ran out of its token limit'));
  assert.ok(pausedText.includes('judge stopped at its token limit'));
  assert.ok(pausedText.includes('Inspect round 3'));

  const cappedDoc = parseHtml(
    markup({
      ...empty,
      loop: { ...loop, waiting: 'daily-cap', nextRoundAt: '2026-11-21T12:00:00Z' },
    }),
  );
  assert.ok(cappedDoc.text().includes('The next round can start at Nov 21, 2026, 12:00 UTC'));
  const cappedTime = cappedDoc.byTag('time')[0];
  assert.equal(cappedTime?.attr('dateTime'), '2026-11-21T12:00:00Z');
  assert.equal(cappedTime?.text(), 'Nov 21, 2026, 12:00 UTC');

  const outageText = parseHtml(
    markup({
      ...empty,
      loop: { ...loop, waiting: 'provider-unavailable', nextRoundAt: '2026-11-21T12:10:00Z' },
    }),
  ).text();
  assert.ok(outageText.includes('check the provider and its rate limits'));
  assert.ok(outageText.includes('The next round can start at'));

  const idleText = parseHtml(
    markup({
      ...empty,
      loop: { ...loop, waiting: 'no-new-evidence', evolveTasksNeeded: 3 },
    }),
  ).text();
  assert.ok(idleText.includes('Add or change 3 more evolve tasks to start another round.'));

  const alert = { roundId: round.id, score: 0.5, previousScore: 0.8, flippedTasks: 3 };
  const live = {
    ...empty,
    loop: { ...loop, alert },
    rounds: [round, { ...round, id: 'older', number: 0, adoptedVersionId: 'old' }],
    channelHead: round.adoptedVersionId,
    blocked: [
      {
        digest: 'removed-digest',
        createdAt: timestamp,
        removedBy: 'operator',
        note: null,
        roundId: round.id,
        roundNumber: 1,
      },
    ],
  };
  const liveDoc = parseHtml(markup(live));
  const liveText = liveDoc.text();
  assert.ok(liveText.includes('Held-out score dropped'));
  assert.ok(liveDoc.byTag('button').some((b) => b.text() === 'Roll back this release'));
  assert.ok(liveText.includes('Only the latest release can be rolled back.'));
  const blockedEntry = liveDoc
    .byTag('p')
    .find((p) => p.text().includes('Removed by operator on '));
  assert.ok(blockedEntry);
  assert.equal(
    blockedEntry.text(),
    'Removed by operator on Nov 20, 2026, 12:00 UTC from round 1',
  );
  assert.equal(blockedEntry.byTag('time')[0]?.text(), 'Nov 20, 2026, 12:00 UTC');
  assert.equal(blockedEntry.byTag('a')[0]?.text(), 'round 1');

  const nonAdminText = parseHtml(markup({ ...live, canManage: false })).text();
  assert.doesNotMatch(nonAdminText, /Roll back this release|Only the latest/);
  assert.equal(
    parseHtml(markup({ ...live, loop: { ...loop, alert: { ...alert, reverted: true } } }))
      .byTag('button')
      .some((b) => b.text() === 'Roll back this release'),
    false,
  );
  assert.equal(
    parseHtml(markup({ ...live, channelHead: 'external' }))
      .byTag('button')
      .some((b) => b.text() === 'Roll back this release'),
    false,
  );
});

test('setup explains each field and round detail links tasks and the current version', () => {
  const setupDoc = parseHtml(markup(empty, 'settings'));
  const setupText = setupDoc.text();
  for (const help of [
    'released here automatically, without approval',
    'a model grading its own work is lenient',
    'forms each round’s setting',
    'trusts improvement memory from it most',
    'every evolve task five times for up to six versions',
    'add or import evolve and held-out tasks on the Tasks',
  ])
    assert.ok(setupText.includes(help), help);
  for (const [labelText, id] of [
    ['Learning channel', 'learning-channel'],
    ['Task model', 'learning-task'],
    ['Judge model', 'learning-judge'],
    ['Task domain', 'learning-domain'],
    ['Benchmark name', 'learning-benchmark'],
    ['Maximum rounds per day', 'learning-cap'],
  ]) {
    const label = setupDoc.byTag('label').find((el) => el.attr('for') === id);
    assert.ok(label, labelText);
    assert.ok(label.hasClass('form-field-label'), labelText);
    assert.equal(label.text(), labelText);
    const control = setupDoc.byId(id);
    assert.ok(control, id);
    assert.equal(control.attr('aria-describedby'), `${id}-hint`);
    assert.ok(setupDoc.byId(`${id}-hint`), id);
  }
  const footer = setupDoc.byTag('footer').find((el) => el.hasClass('panel-footer'));
  assert.ok(footer?.text().includes('Save learning settings'));

  const doc = parseHtml(
    markup({
      ...empty,
      loop,
      detail: {
        ok: true,
        parentFiles: null,
        problems: { P1: 'Agent stops early' },
        round: {
          id: detailRound.id,
          number: detailRound.number,
          channel: detailRound.channel,
          channelRevision: detailRound.channelRevision,
          state: 'failed',
          decision: null,
          reason: 'provider-unavailable',
          reverted: false,
          confirmedParentScore: null,
          confirmedAdoptionScore: null,
          failureCause: { code: 'gateway-upstream', message: null },
          incumbentEvaluationId: 'incumbent-evaluation',
          candidates: [
            {
              ...detailRound.candidates[1],
              diagnosis: {
                problem: { id: 'P1' },
                predicted: ['00000000-0000-4000-8000-00000000000a', 'case-a'],
              },
            },
          ],
          incumbentScore: detailRound.incumbentScore,
          selection: detailRound.selection,
          adoptedSample: detailRound.adoptedSample,
          adoptedVersionId: detailRound.adoptedVersionId,
          createdAt: detailRound.createdAt,
          endedAt: detailRound.endedAt,
        },
      },
    }),
  );
  const text = doc.text();
  assert.ok(text.includes('P1 · Agent stops early'));
  assert.ok(text.includes('The model provider was unavailable, rate limited or overloaded'));
  assert.ok(text.includes("Show the current version's results"));
  assert.ok(doc.byTag('a').some((a) => a.attr('href') === '?tab=tasks#task-case-a'));
  const uuidLink = doc
    .byTag('a')
    .find((a) => a.attr('href') === '?tab=tasks#task-00000000-0000-4000-8000-00000000000a');
  assert.ok(uuidLink);
  assert.equal(
    uuidLink.byTag('code').find((c) => c.attr('aria-hidden') === 'true')?.text(),
    '00000000',
  );
  assert.equal(
    uuidLink.find((el) => el.hasClass('sr-only'))?.text(),
    '00000000-0000-4000-8000-00000000000a',
  );
  assert.ok(doc.byTag('time').some((t) => t.attr('dateTime') === '2026-11-20T12:00:00Z'));
});

test('sub-tab navigation marks the current section and shows task counts', () => {
  const doc = parseHtml(
    markup({ ...empty, loop: { ...loop, admittedEvolve: 21, admittedHeldOut: 20 } }, 'tasks'),
  );
  const nav = doc.byTag('nav').find((el) => el.attr('aria-label') === 'Learning sections');
  assert.ok(nav);
  for (const [tabQuery, label] of [
    ['', 'Overview'],
    ['?tab=tasks', 'Tasks'],
    ['?tab=settings', 'Settings'],
    ['?tab=memory', 'Memory'],
  ]) {
    const link = nav.byTag('a').find((a) => a.attr('href')?.endsWith(`/learning${tabQuery}`));
    assert.ok(link, label);
    assert.ok(link.text().startsWith(label), label);
  }
  const activeTab = nav.byTag('a').find((a) => a.attr('aria-current') === 'page');
  assert.ok(activeTab);
  assert.ok(activeTab.text().startsWith('Tasks'));
  assert.equal(activeTab.find((el) => el.hasClass('sub-tab-count'))?.text(), '41');
});

test('progress polling backs off while idle and returns to fast polls when scoring advances', () => {
  let delay = 3000;
  const delays: number[] = [];
  for (let poll = 0; poll < 5; poll++) {
    delay = nextProgressPollDelay(delay, 4, 4);
    delays.push(delay);
  }
  assert.deepEqual(delays, [6000, 12000, 24000, 30000, 30000]);
  assert.equal(nextProgressPollDelay(30000, 4, 7), 3000);
  // A loop with no round, or the first reading of a round, has no progress to compare.
  assert.equal(nextProgressPollDelay(3000, undefined, undefined), 6000);
  assert.equal(nextProgressPollDelay(3000, undefined, 2), 6000);
  assert.equal(nextProgressPollDelay(12000, 2, undefined), 24000);
});

test('saving settings, unblocking a version and rolling back each report their outcome', () => {
  assert.equal(learningCommandNotice({ action: 'configure', body }), 'Learning settings saved.');
  assert.equal(
    learningCommandNotice({ action: 'unblock', id: 'sha256:abc' }),
    'Version unblocked. Future rounds may adopt it again.',
  );
  const rollback = { action: 'rollback', body: {} } as Parameters<typeof learningCommandNotice>[0];
  assert.equal(learningCommandNotice(rollback, 'Rolled back.'), 'Rolled back.');
  assert.equal(learningCommandNotice(rollback), 'Rollback request completed.');
  assert.equal(learningCommandNotice({ action: 'pause' }), undefined);
});
