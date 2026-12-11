import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskEditor } from '../src/components/learning-tasks';
import { ImportList } from '../src/components/task-review';
import {
  confirmationSummary,
  describeAdmissionReason,
  describeImportReason,
  describeTrialError,
  filterCards,
  linkedTask,
  scoreText,
  shortTaskId,
  type ImportSummary,
} from '../src/lib/task-review';
import { describeLearning } from '../src/lib/central-learning';
import { taskReviewRequest, taskReviewResult } from '../src/server/task-review-core';
import { consoleEnvironment, reportedFailures } from './console-fixture';
import { parseHtml } from './html-query';

const env = { ...consoleEnvironment, CONSOLE_ALLOW_EDITS: 'true' };
const scope = { workspaceId: 'example', bundleId: 'bundle' };
const id = '6f1c2a9e-0b1d-4c55-9a8e-1f2e3d4c5b6a';
const card = (overrides: Record<string, unknown> = {}) => ({
  taskId: id,
  group: id,
  addedRevision: 1,
  input: 'Question',
  grader: { type: 'criteria' as const, criteria: ['Be specific'] },
  source: 'import',
  split: 'held-out',
  admission: 'pending',
  ...overrides,
});
const none = { split: '', admission: '', source: '', flagged: false, needsConfirmation: false };

test('filters select a split and the held-out cards waiting for a person', () => {
  const cards = [
    card({ taskId: 'waiting' }),
    card({ taskId: 'confirmed', confirmedBy: 'person' }),
    card({ taskId: 'evolve', split: 'evolve' }),
  ];
  const ids = (f: Partial<typeof none>) =>
    filterCards(cards, { ...none, ...f } as never).map((c) => c.taskId);
  assert.deepEqual(ids({ split: 'evolve' }), ['evolve']);
  assert.deepEqual(ids({ split: 'held-out' }), ['waiting', 'confirmed']);
  assert.deepEqual(ids({ needsConfirmation: true }), ['waiting']);
  assert.deepEqual(ids({}), ['waiting', 'confirmed', 'evolve']);
});

test('task links come from the fragment or the task search parameter', () => {
  assert.equal(linkedTask({ hash: '#task-' + id, search: '' }), id);
  assert.equal(linkedTask({ hash: '', search: '?tab=learning&task=abc' }), 'abc');
  assert.equal(linkedTask({ hash: '#rounds', search: '' }), undefined);
  assert.equal(shortTaskId(id), '6f1c2a9e');
  assert.equal(shortTaskId('refunds-1'), 'refunds-1');
});

test('cards carry a linkable id, a copy control and a rerun for failed checks', () => {
  const failed = card({ split: 'evolve', admission: 'set-aside', admissionReason: 'check-failed' });
  const doc = parseHtml(
    renderToStaticMarkup(
      createElement(TaskEditor, { card: failed, edit: true, run: () => {}, recheck: () => {} }),
    ),
  );
  assert.equal(doc.byId(`task-${id}`)?.tag, 'article');
  assert.ok(doc.text().includes('6f1c2a9e'));
  assert.ok(doc.byAttr('aria-label', 'Copy ID of task 6f1c2a9e').length > 0);
  assert.ok(doc.text().includes('Run check again'));
  // Try task is the primary action; Delete task waits behind the card's More menu.
  assert.ok(doc.byAttr('data-variant', 'default').some((el) => el.text() === 'Try task'));
  const moreBtn = doc.byAttr('aria-label', 'More actions for task 6f1c2a9e')[0];
  assert.equal(moreBtn?.attr('aria-haspopup'), 'menu');
  assert.ok(doc.byAttr('data-tone', 'danger').some((el) => el.text() === 'Set aside'));
  assert.ok(doc.byAttr('data-tone', 'neutral').some((el) => el.text() === 'evolve'));
  for (const other of [card(), { ...failed, admissionReason: 'judge-unstable' }]) {
    const otherDoc = parseHtml(
      renderToStaticMarkup(
        createElement(TaskEditor, { card: other, edit: true, run: () => {}, recheck: () => {} }),
      ),
    );
    assert.equal(otherDoc.text().includes('Run check again'), false);
  }
  const readOnlyDoc = parseHtml(
    renderToStaticMarkup(createElement(TaskEditor, { card: failed, edit: false, run: () => {} })),
  );
  assert.equal(readOnlyDoc.text().includes('Run check again'), false);
  assert.equal(readOnlyDoc.text().includes('Try task'), false);
  assert.equal(readOnlyDoc.byAttr('aria-label', /^More actions/).length, 0);
  const referenceDoc = parseHtml(
    renderToStaticMarkup(
      createElement(TaskEditor, {
        card: card({
          sourceFile: 'example-agent-tasks.jsonl',
          sourceRow: 3,
          grader: { type: 'criteria', criteria: ['Be specific'], reference: 'Use the form.' },
        }),
        edit: false,
        run: () => {},
      }),
    ),
  );
  assert.ok(referenceDoc.text().includes('example-agent-tasks.jsonl, row 3'));
  const details = referenceDoc.byTag('details')[0];
  assert.ok(details);
  assert.ok(details.byTag('summary')[0]?.text().includes('Reference answer'));
  assert.ok(details.text().includes('Use the form.'));
});

test('trial results show the score and the cause of a failure', () => {
  const render = (trial: Record<string, unknown>) =>
    parseHtml(
      renderToStaticMarkup(
        createElement(TaskEditor, {
          card: card(),
          edit: false,
          run: () => {},
          trial: { taskId: id, trialId: 't', ...trial } as never,
        }),
      ),
    ).text();
  assert.ok(
    render({ status: 'scored', verdict: { passed: false, score: 2 / 3, reasons: [] } }).includes(
      'Failed · Score 0.667 · Judge reasoning',
    ),
  );
  const failed = render({ status: 'failed', error: { code: 'sandbox-start' } });
  assert.ok(failed.includes('Executor error'));
  assert.ok(failed.includes('could not start a sandbox'));
  assert.ok(failed.includes('Error code: sandbox-start.'));
  assert.ok(render({ status: 'failed' }).includes('The trial did not finish. Try again.'));
  assert.equal(describeTrialError('new-code'), 'The trial failed (new-code). Try again.');
  assert.match(
    describeTrialError('provider-rejected'),
    /key was revoked.*Check the provider settings\./,
  );
  assert.equal(scoreText(1), 'Score 1.000');
});

test('task review requests use the bulk confirm and recheck routes', async () => {
  const seen: { method?: string; path: string; body: unknown }[] = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      method: init?.method,
      path: new URL(String(url)).pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json({ revision: 4, results: [], taskIds: [] });
  };
  await taskReviewRequest(env, { ...scope, action: 'confirm', taskIds: ['a', 'b'] }, fetcher);
  await taskReviewRequest(env, { ...scope, action: 'recheck', id: 'a' }, fetcher);
  await taskReviewRequest(env, { ...scope, action: 'recheckAll' }, fetcher);
  const base = '/v1/workspaces/example/bundles/bundle/learning/tasks';
  assert.deepEqual(seen, [
    { method: 'POST', path: base + '/confirm', body: { taskIds: ['a', 'b'] } },
    { method: 'POST', path: base + '/a/recheck', body: undefined },
    { method: 'POST', path: base + '/recheck', body: {} },
  ]);
  await assert.rejects(
    taskReviewRequest(
      { ...env, CONSOLE_ALLOW_EDITS: 'false' },
      { ...scope, action: 'recheckAll' },
      fetcher,
    ),
    /disabled/,
  );
  await assert.rejects(
    taskReviewRequest({ ...env, CONSOLE_SESSION_TOKEN: '' }, { ...scope, action: 'imports' }),
  );
});

test('confirmation results say which tasks were confirmed', () => {
  assert.equal(
    confirmationSummary({
      revision: 3,
      results: [
        { taskId: 'a', result: 'confirmed' },
        { taskId: 'b', result: 'confirmed' },
        { taskId: 'c', result: 'already-confirmed' },
        { taskId: 'd', result: 'not-found' },
      ],
    }),
    'Confirmed 2 tasks. Their admission checks run next. 1 had already been confirmed. 1 no longer exist. Refresh the tasks to see the current list.',
  );
});

const imports: ImportSummary[] = [
  {
    importId: 'newest',
    createdAt: '2026-11-20T10:00:00Z',
    source: 'answers.csv',
    rows: 3,
    converted: 1,
    pending: 0,
    setAsideCount: 2,
    status: 'completed',
    message: null,
    setAside: [
      { row: 2, source: 'answers.csv', reason: 'duplicate' },
      { row: 3, source: 'answers.csv', reason: 'too-large' },
    ],
  },
  {
    importId: 'older',
    createdAt: '2026-11-19T10:00:00Z',
    source: 'conversations.txt',
    rows: 1,
    converted: 0,
    pending: 1,
    setAsideCount: 0,
    status: 'failed',
    message: 'Conversion failed',
    setAside: [],
  },
];

test('past imports are listed from the service with their set-aside rows', async () => {
  const listed = await taskReviewRequest(env, { ...scope, action: 'imports' }, async (url) => {
    assert.equal(
      new URL(String(url)).pathname,
      '/v1/workspaces/example/bundles/bundle/learning/tasks/imports',
    );
    return Response.json({ items: imports });
  });
  assert.deepEqual(listed, imports);
  const doc = parseHtml(renderToStaticMarkup(createElement(ImportList, { imports })));
  const items = doc.byTag('ul')[0]?.children.filter((el) => el.tag === 'li') ?? [];
  assert.equal(items.length, 2);
  const [newest, older] = items;
  assert.ok(newest.text().includes('answers.csv'));
  assert.ok(older.text().includes('conversations.txt'));
  // Each import shows its file, its date on one line and its counts as badges.
  const newestTime = newest.byTag('time')[0];
  assert.equal(newestTime?.attr('dateTime'), '2026-11-20T10:00:00Z');
  assert.equal(newestTime?.text(), 'Nov 20, 2026, 10:00 UTC');
  assert.deepEqual(
    newest.byAttr('data-slot', 'badge').map((b) => b.text()),
    ['Completed', '3 rows', '1 converted', '0 pending', '2 set aside'],
  );
  assert.deepEqual(
    older.byAttr('data-slot', 'badge').map((b) => b.text()),
    ['Failed', '1 row', '0 converted', '1 pending', '0 set aside'],
  );
  assert.ok(doc.byAttr('aria-label', 'Rows set aside from answers.csv').length > 0);
  const docText = doc.text();
  assert.ok(docText.includes('Row 2: This row matches a task that already exists.'));
  assert.ok(docText.includes('Row 3: The row is over 64 KiB.'));
  assert.ok(docText.includes('Conversion failed Fix the material and import it again.'));
  assert.equal(docText.includes('Set-aside rows'), false);
  assert.equal(describeImportReason('no-reference').startsWith('No usable reference'), true);
  assert.equal(describeAdmissionReason('check-failed'), describeLearning('check-failed'));
  assert.ok(
    parseHtml(renderToStaticMarkup(createElement(ImportList, { imports: [] })))
      .text()
      .includes('No imports yet'),
  );
});

test('task review failures keep the service address on the server and pass on actionable answers', async () => {
  const internal = { ...env, CONSOLE_SERVICE_URL: 'http://service:3000' };
  const message = async (...args: Parameters<typeof taskReviewResult>) => {
    const result = await taskReviewResult(...args);
    assert.equal(result.ok, false);
    return result.ok ? '' : result.message;
  };
  reportedFailures.length = 0;
  for (const cause of [new TypeError('fetch failed'), new DOMException('slow', 'TimeoutError')]) {
    const text = await message(internal, { ...scope, action: 'recheck', id: 'a' }, async () => {
      throw cause;
    });
    assert.equal(
      text,
      'Could not complete the task request. Refresh to check the current state before trying again.',
    );
    assert.doesNotMatch(text, /service:3000|http:/);
  }
  assert.deepEqual(reportedFailures, [
    'console_failure context=task-review.recheck name=TransportError code=transport.unreachable cause=TypeError',
    'console_failure context=task-review.recheck name=TransportError code=transport.timeout cause=TimeoutError',
  ]);
  reportedFailures.length = 0;
  assert.equal(
    await message(env, { ...scope, action: 'confirm', taskIds: [] }, async () =>
      Response.json(
        { error: { code: 'invalid_content', message: 'Choose at least one task.' } },
        { status: 400 },
      ),
    ),
    'Choose at least one task.',
  );
  assert.equal(
    await message({ ...env, CONSOLE_ALLOW_EDITS: 'false' }, { ...scope, action: 'recheckAll' }),
    'Console edits are disabled.',
  );
  assert.equal(
    await message(env, { ...scope, action: 'imports' }, async () =>
      Response.json({ error: { code: 'denied', message: 'private' } }, { status: 403 }),
    ),
    'Access denied. Check your workspace access.',
  );
  assert.deepEqual(reportedFailures, []);
  assert.deepEqual(
    await taskReviewResult(env, { ...scope, action: 'imports' }, async () =>
      Response.json({ items: imports }),
    ),
    { ok: true, value: imports },
  );
});
