import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  describeFailureCause,
  describeLearning,
  selectedModels,
  pendingTaskReads,
} from '../src/lib/central-learning';
import { TaskEditor } from '../src/components/learning-tasks';
import { streamImport } from '../src/server/stream-import';
import { RolloutEvidence } from '../src/components/learning-evidence';
import { centralRequest, centralResult } from '../src/server/central-core';
import { consoleEnvironment, reportedFailures } from './console-fixture';
import { parseHtml } from './html-query';
const env = { ...consoleEnvironment, CONSOLE_ALLOW_EDITS: 'true' };
const scope = { workspaceId: 'example', bundleId: 'bundle' };
test('imports preserve spreadsheet bytes, filename and the signed-in session', async () => {
  const bytes = Buffer.from([0, 255, 1, 2]);
  const request = new Request(
    'https://console.example/learning-import?workspaceId=example&bundleId=bundle&filename=a%20%26%20b.xlsx',
    {
      method: 'POST',
      body: bytes,
      headers: {
        origin: env.CONSOLE_ORIGIN,
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    },
  );
  await streamImport(request, env, async (input, init) => {
    assert.equal(new URL(String(input)).searchParams.get('filename'), 'a & b.xlsx');
    assert.equal(new Headers(init?.headers).get('x-acclimate-session'), env.CONSOLE_SESSION_TOKEN);
    assert.equal(init?.body, request.body);
    assert.deepEqual(Buffer.from(await new Response(init?.body).arrayBuffer()), bytes);
    return Response.json({ rows: 1 });
  });
});
test('learning actions require a person and scope all routes', async () => {
  for (const data of [
    { ...scope, action: 'export' as const },
    { ...scope, action: 'edit' as const, id: '..', body: { confirm: true } },
  ]) {
    await assert.rejects(centralRequest({ ...env, CONSOLE_SESSION_TOKEN: '' }, data));
  }
  await assert.rejects(centralRequest(env, { ...scope, action: 'trial', id: '..' }), /identifier/);
  await assert.rejects(
    centralRequest({ ...env, CONSOLE_ALLOW_EDITS: 'false' }, { ...scope, action: 'start' }),
    /disabled/,
  );
});
test('cards expose provenance, admission and held-out criteria confirmation to editors', () => {
  const card = {
    taskId: 'card',
    group: 'card',
    addedRevision: 2,
    input: 'Question',
    grader: { type: 'criteria' as const, criteria: ['Be specific'] },
    source: 'import',
    sourceFile: 'tickets.csv',
    split: 'held-out',
    admission: 'set-aside',
    admissionReason: 'judge-unstable',
  };
  const doc = parseHtml(
    renderToStaticMarkup(createElement(TaskEditor, { card, edit: true, run: () => {} })),
  );
  const triedDoc = parseHtml(
    renderToStaticMarkup(
      createElement(TaskEditor, {
        card,
        edit: true,
        run: () => {},
        trial: {
          taskId: 'card',
          trialId: 'one',
          status: 'completed',
          output: 'trial output',
          verdict: { passed: true },
        },
      }),
    ),
  );
  assert.ok(triedDoc.byTag('article').some((article) => article.text().includes('trial output')));
  const docText = doc.text();
  assert.equal(docText.includes('Trial result'), false);
  for (const label of [
    'tickets.csv',
    'Be specific',
    'The judge gave inconsistent results on the reference answer.',
    'Confirm criteria',
    'Edit task',
    'Try task',
  ])
    assert.ok(docText.includes(label));
  const readOnlyText = parseHtml(
    renderToStaticMarkup(createElement(TaskEditor, { card, edit: false, run: () => {} })),
  ).text();
  assert.doesNotMatch(readOnlyText, /Confirm criteria|Delete task/);
});

test('round evidence displays judge reasons and gateway responses', () => {
  const text = parseHtml(
    renderToStaticMarkup(
      createElement(RolloutEvidence, {
        r: {
          score: 0,
          passed: false,
          reasons: ['Missing the refund date'],
          gatewayLog: [{ response: 'Tomorrow' }],
        },
        i: 0,
      }),
    ),
  ).text();
  assert.ok(text.includes('Missing the refund date'));
  assert.ok(text.includes('Gateway log'));
  assert.ok(text.includes('Tomorrow'));
});
test('provider failures explain the service-side error', async () => {
  await assert.rejects(
    centralRequest(
      env,
      {
        ...scope,
        action: 'saveProvider',
        body: { baseUrl: 'https://provider.example', allowedModels: ['task'] },
      },
      async () =>
        Response.json(
          { error: { code: 'provider-unavailable', message: 'Unavailable' } },
          { status: 503 },
        ),
    ),
    /check the encryption key/,
  );
});
test('task listing follows service cursors once per page', async () => {
  const seen: (string | null)[] = [];
  const cards = await centralRequest(env, { ...scope, action: 'tasks' }, async (url) => {
    const cursor = new URL(String(url)).searchParams.get('after');
    seen.push(cursor);
    return Response.json({ items: [cursor ?? 'first'], next: cursor ? null : 'second' });
  });
  assert.deepEqual(seen, [null, 'second']);
  assert.deepEqual(cards, ['first', 'second']);
});

test('task polling starts only for pending work and stops on the terminal response', () => {
  const job = { importId: 'batch', rows: 2, pending: 2, converted: 0 };
  assert.equal(pendingTaskReads(undefined, undefined, [{ admission: 'pending' }]).enabled, true);
  assert.equal(pendingTaskReads().enabled, false);
  assert.deepEqual(pendingTaskReads({ trialId: 'one', status: 'pending' }, job), {
    enabled: true,
    trialId: 'one',
    importId: 'batch',
  });
  assert.deepEqual(pendingTaskReads({ trialId: 'one', status: 'scored' }, job), {
    enabled: true,
    trialId: undefined,
    importId: 'batch',
  });
  for (const done of [
    { ...job, pending: 0 },
    { ...job, status: 'failed' },
  ])
    assert.equal(pendingTaskReads(undefined, done).enabled, false);
});
test('import rejects cross-origin requests, missing sessions and disabled edits before forwarding', async () => {
  for (const [environment, origin, status] of [
    [env, 'https://other.example', 403],
    [{ ...env, CONSOLE_SESSION_TOKEN: '' }, env.CONSOLE_ORIGIN, 401],
    [{ ...env, CONSOLE_ALLOW_EDITS: 'false' }, env.CONSOLE_ORIGIN, 403],
  ] as const) {
    const response = await streamImport(
      new Request(env.CONSOLE_ORIGIN, { method: 'POST', body: 'abc', headers: { origin } }),
      environment,
      () => {
        throw Error('unexpected upstream request');
      },
    );
    assert.equal(response.status, status);
  }
});

test('removed model choices resolve to the values shown in setup', () => {
  assert.deepEqual(selectedModels(['new-task', 'new-judge'], 'removed', 'retired'), {
    task: 'new-task',
    judge: 'new-judge',
  });
});

test('provider update omits an empty replacement key and preserves service verification results', async () => {
  const provider = { baseUrl: 'https://provider.example', allowedModels: ['task', 'judge'] };
  const verification = { status: 'pending', models: [], checkedAt: null };
  const saved = await centralRequest(
    env,
    { ...scope, action: 'saveProvider', body: provider },
    async (_, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), provider);
      return Response.json({ ...provider, hasKey: true, verification });
    },
  );
  assert.deepEqual(saved, { ...provider, hasKey: true, verification });
});
test('rollback reports an already restored parent without issuing a mutation', async () => {
  const result = await centralRequest(
    env,
    { ...scope, action: 'rollback', body: { roundId: 'round' } },
    async (url, init) => {
      assert.equal(init?.method, 'GET');
      return String(url).includes('/rounds/')
        ? Response.json({
            channel: 'stable',
            parentVersionId: 'parent',
            adoptedVersionId: 'adopted',
          })
        : Response.json({ items: [{ channel: 'stable', version: { id: 'parent' } }] });
    },
  );
  assert.match(JSON.stringify(result), /already live/);
});
test('each unconfirmed held-out card has a confirm action, and another card’s trial stays off it', () => {
  const text = parseHtml(
    renderToStaticMarkup(
      createElement(TaskEditor, {
        card: {
          taskId: 'two',
          group: 'two',
          addedRevision: 1,
          source: 'console',
          input: 'hello',
          split: 'held-out',
          admission: 'pending',
          grader: { type: 'exact', expected: 'hi' },
        },
        edit: true,
        run: () => {},
        trial: { taskId: 'one', trialId: 'other', status: 'pending' },
      }),
    ),
  ).text();
  assert.ok(text.includes('Confirm expected answer'));
  assert.ok(text.includes('Needs your confirmation'));
  assert.ok(text.includes('never shown to the optimizer'));
  assert.equal(text.includes('Waiting for admission checks'), false);
  assert.equal(text.includes('Trial result'), false);
});

test('failure causes, new codes and short task IDs read plainly', () => {
  for (const [code, advice] of [
    ['gateway-upstream', 'check the provider and its rate limits'],
    ['provider-rejected', 'Check the provider settings'],
    ['sandbox-start', "check the executor's sandbox runtime"],
    ['executor', "check the executor's logs"],
    ['judge-budget', 'Check the judge model'],
    ['judge-invalid-reply', 'Check the judge model'],
  ])
    assert.ok(describeFailureCause(code).toLowerCase().includes(advice.toLowerCase()), code);
  assert.match(describeFailureCause('new-code'), /new-code/);
  assert.equal(describeLearning('duplicate'), 'This row matches a task that already exists.');
  assert.match(describeLearning('no-admissible-candidates'), /score floor and token budget/);
  assert.match(describeLearning('provider-unavailable'), /ten minutes/);
});

test('learning action failures keep the service address and raw errors on the server', async () => {
  const internal = { ...env, CONSOLE_SERVICE_URL: 'http://service:3000' };
  const generic =
    'Could not complete the learning request. Refresh to check the current state before trying again.';
  const failed = async (
    data: Parameters<typeof centralResult>[1],
    fetcher?: typeof fetch,
    environment = internal,
  ) => {
    reportedFailures.length = 0;
    const result = await centralResult(environment, data, fetcher);
    assert.equal(result.ok, false);
    const message = result.ok ? '' : result.message;
    assert.doesNotMatch(message, /service:3000|http:|Acclimate service|private-detail/);
    return message;
  };
  const loop = { ...scope, action: 'loop' as const };
  // Unreachable service: the SDK's TransportError names the base URL.
  assert.equal(
    await failed(loop, async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(Error('private-detail'), { code: 'ECONNREFUSED' }),
      });
    }),
    generic,
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=learning.loop name=TransportError code=transport.unreachable cause=TypeError/Error:ECONNREFUSED',
  ]);
  // Slow service.
  assert.equal(
    await failed(loop, async () => {
      throw new DOMException('private-detail', 'TimeoutError');
    }),
    generic,
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=learning.loop name=TransportError code=transport.timeout cause=TimeoutError',
  ]);
  // SDK usage errors and console configuration errors describe internals.
  assert.equal(await failed({ ...scope, action: 'trial', id: '..' }), generic);
  assert.match(reportedFailures[0], /context=learning\.trial name=AcclimateUsageError/);
  assert.equal(await failed(loop, undefined, { ...internal, CONSOLE_SERVICE_URL: '' }), generic);
  assert.equal(reportedFailures.length, 1);
  // Service faults and answers from outside the service contract carry the request ID to the log.
  assert.equal(
    await failed(loop, async () =>
      Response.json(
        { error: { code: 'unavailable', message: 'private-detail', requestId: 'req-7' } },
        { status: 503 },
      ),
    ),
    generic,
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=learning.loop name=ApiError code=unavailable status=503 request_id=req-7',
  ]);
  assert.equal(
    await failed(loop, async () => new Response('<html>private-detail</html>', { status: 404 })),
    generic,
  );
  assert.match(reportedFailures[0], /code=http_error status=404/);
  assert.match(
    await failed({ ...scope, action: 'provider' }, async () => {
      throw new TypeError('fetch failed');
    }),
    /^Could not confirm the workspace model provider\./,
  );
});

test('learning action answers a person can act on reach the browser and are not reported', async () => {
  reportedFailures.length = 0;
  const answer = (status: number, code: string, message: string) => async () =>
    Response.json({ error: { code, message, requestId: 'req-1' } }, { status });
  const message = async (...args: Parameters<typeof centralResult>) => {
    const result = await centralResult(...args);
    assert.equal(result.ok, false);
    return result.ok ? '' : result.message;
  };
  const start = { ...scope, action: 'start' as const };
  for (const [status, code, text] of [
    [400, 'invalid_content', 'Choose a task model.'],
    [404, 'not_found', 'Learning loop not found'],
    [409, 'tasks-required', 'Add tasks before starting.'],
    [413, 'payload_too_large', 'The task is too large.'],
  ] as const)
    assert.equal(await message(env, start, answer(status, code, text)), text);
  for (const [status, code, text] of [
    [401, 'invalid_session', 'Sign in to access your workspaces.'],
    [403, 'denied', 'Access denied. Check your workspace access.'],
  ] as const)
    assert.equal(await message(env, start, answer(status, code, 'private-detail')), text);
  assert.equal(
    await message({ ...env, CONSOLE_ALLOW_EDITS: 'false' }, start),
    'Console edits are disabled.',
  );
  assert.equal(
    await message({ ...env, CONSOLE_SESSION_TOKEN: '' }, start),
    'Sign in to access your workspaces.',
  );
  assert.match(
    await message(env, start, answer(409, 'optimizer-required', 'private-detail')),
    /no optimizer model/,
  );
  assert.equal(
    await message(
      env,
      {
        ...scope,
        action: 'saveProvider',
        body: { baseUrl: 'https://p.example', allowedModels: [] },
      },
      answer(400, 'invalid_content', 'Add a model.'),
    ),
    'Check the provider settings. Add a model.',
  );
  assert.deepEqual(reportedFailures, []);
  // A 401 that is not an expired session means the console's own service credential was refused.
  assert.equal(
    await message(env, start, answer(401, 'unauthenticated', 'private-detail')),
    'Access denied. Check your workspace access.',
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=learning.start name=ApiError code=unauthenticated status=401 request_id=req-1',
  ]);
  const saved = await centralResult(env, { ...scope, action: 'usage' }, async () =>
    Response.json({ items: [] }),
  );
  assert.deepEqual(saved, { ok: true, value: { items: [] } });
});
