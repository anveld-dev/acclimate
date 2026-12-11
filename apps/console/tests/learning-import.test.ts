import assert from 'node:assert/strict';
import test from 'node:test';
import { streamImport } from '../src/server/stream-import';
import { consoleEnvironment, reportedFailures } from './console-fixture';

const env = { ...consoleEnvironment, CONSOLE_ALLOW_EDITS: 'true' };
const fallback =
  'Could not confirm the import. Refresh the tasks to check for it before importing again.';

function upload(init: { signal?: AbortSignal } = {}) {
  return new Request(
    'https://console.example/learning-import?workspaceId=example&bundleId=bundle&filename=a.csv',
    {
      method: 'POST',
      body: 'question,answer\n',
      headers: { origin: env.CONSOLE_ORIGIN, 'content-type': 'text/csv' },
      ...init,
    },
  );
}

async function answer(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type'), text };
}

const serviceError = (status: number, code: string, message: string, requestId = 'req-1') =>
  Response.json({ error: { code, message, requestId } }, { status });

test('a successful import streams the service JSON through unchanged', async () => {
  reportedFailures.length = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"importId":"batch",'));
      controller.enqueue(new TextEncoder().encode('"rows":2}'));
      controller.close();
    },
  });
  const response = await streamImport(upload(), env, async () => {
    return new Response(body, {
      status: 202,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  });
  assert.equal(response.body, body);
  assert.deepEqual(await answer(response), {
    status: 202,
    type: 'application/json; charset=utf-8',
    text: '{"importId":"batch","rows":2}',
  });
  assert.deepEqual(reportedFailures, []);
});

test('an unreachable or slow service gives a generic sentence and a failure line, never the transport error', async () => {
  for (const [thrown, name] of [
    [
      new TypeError('fetch failed', {
        cause: new Error('connect ECONNREFUSED http://127.0.0.1:3000'),
      }),
      'TypeError',
    ],
    [new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'TimeoutError'],
  ] as const) {
    reportedFailures.length = 0;
    const result = await answer(
      await streamImport(upload(), env, async () => {
        throw thrown;
      }),
    );
    assert.deepEqual(result, {
      status: 502,
      type: 'application/json',
      text: JSON.stringify({ error: { message: fallback } }),
    });
    assert.equal(reportedFailures.length, 1);
    assert.match(
      reportedFailures[0],
      new RegExp(`^console_failure context=learning.import name=${name}`),
    );
    assert.equal(reportedFailures[0].includes('127.0.0.1'), false);
  }
});

test('a person who closes the page during an import writes no failure line', async () => {
  reportedFailures.length = 0;
  const controller = new AbortController();
  const response = await streamImport(upload({ signal: controller.signal }), env, async () => {
    controller.abort();
    throw new DOMException('This operation was aborted', 'AbortError');
  });
  assert.equal(response.status, 502);
  assert.deepEqual(reportedFailures, []);
});

test('service refusals map the way server functions do', async () => {
  const cases = [
    {
      // The session ended while the page was open: the remedy is to sign in again.
      upstream: serviceError(401, 'invalid_session', 'Browser session required'),
      status: 401,
      message: 'Sign in to access your workspaces.',
      reported: [],
    },
    {
      // The console's own credential was refused: the service's wording stays on the server.
      upstream: serviceError(401, 'invalid_console_transport', 'Console credential rejected'),
      status: 401,
      message: 'Access denied. Check your workspace access.',
      reported: [
        'console_failure context=learning.import name=ApiError code=invalid_console_transport status=401 request_id=req-1',
      ],
    },
    {
      upstream: serviceError(403, 'denied', 'Editor role required'),
      status: 403,
      message: 'Access denied. Check your workspace access.',
      reported: [],
    },
    {
      upstream: serviceError(400, 'invalid_content', 'Row 2 has no question column.'),
      status: 400,
      message: 'Row 2 has no question column.',
      reported: [],
    },
    {
      upstream: serviceError(413, 'payload_too_large', 'The file is larger than 64 MiB.'),
      status: 413,
      message: 'The file is larger than 64 MiB.',
      reported: [],
    },
    {
      upstream: serviceError(503, 'unavailable', 'database pool exhausted', 'req-9'),
      status: 503,
      message: fallback,
      reported: [
        'console_failure context=learning.import name=ApiError code=unavailable status=503 request_id=req-9',
      ],
    },
    {
      // A proxy page is outside the error contract, so its text is never shown.
      upstream: new Response('<h1>400 Bad Request</h1>', {
        status: 400,
        headers: { 'content-type': 'text/html', 'x-request-id': 'proxy-1' },
      }),
      status: 400,
      message: fallback,
      reported: [
        'console_failure context=learning.import name=ApiError code=http_error status=400 request_id=proxy-1',
      ],
    },
    {
      upstream: new Response('{"error":{"message":"private"}}', {
        status: 502,
        headers: { 'content-type': 'text/plain' },
      }),
      status: 502,
      message: fallback,
      reported: [
        'console_failure context=learning.import name=ApiError code=http_error status=502',
      ],
    },
  ];
  for (const { upstream, status, message, reported } of cases) {
    reportedFailures.length = 0;
    const result = await answer(await streamImport(upload(), env, async () => upstream));
    assert.deepEqual(
      result,
      { status, type: 'application/json', text: JSON.stringify({ error: { message } }) },
      message,
    );
    assert.deepEqual(reportedFailures, reported, message);
  }
});

test('a success that is not JSON is not relayed as one', async () => {
  reportedFailures.length = 0;
  const result = await answer(
    await streamImport(upload(), env, async () => {
      return new Response('<html>Sign in to the proxy</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }),
  );
  assert.deepEqual(result, {
    status: 502,
    type: 'application/json',
    text: JSON.stringify({ error: { message: fallback } }),
  });
  assert.deepEqual(reportedFailures, [
    'console_failure context=learning.import name=ApiError code=http_error status=200',
  ]);
});

test('refusals before forwarding carry a sentence the import form can show', async () => {
  const unexpected = async (): Promise<Response> => {
    throw Error('unexpected upstream request');
  };
  for (const [environment, status, message] of [
    [{ ...env, CONSOLE_ALLOW_EDITS: undefined }, 403, 'Editing is disabled for this console.'],
    [{ ...env, CONSOLE_SESSION_TOKEN: '' }, 401, 'Sign in to access your workspaces.'],
  ] as const) {
    const result = await answer(await streamImport(upload(), environment, unexpected));
    assert.deepEqual(result, {
      status,
      type: 'application/json',
      text: JSON.stringify({ error: { message } }),
    });
  }
});
