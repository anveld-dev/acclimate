import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, TransportError } from '@anveld/acclimate-sdk';
import { captureFailures, reportFailure } from '../src/server/failure-log';
import { SessionRequiredError } from '../src/server/selection';
import { reportedFailures } from './console-fixture';

function lines(run: () => void) {
  reportedFailures.length = 0;
  run();
  return [...reportedFailures];
}

test('a failure is one line with the error name, code, status, request ID and cause', () => {
  assert.deepEqual(
    lines(() => reportFailure(new ApiError(503, 'unavailable', 'Database down', 'req-9'), 'x.y')),
    ['console_failure context=x.y name=ApiError code=unavailable status=503 request_id=req-9'],
  );
  const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:3000'), {
    code: 'ECONNREFUSED',
  });
  assert.deepEqual(
    lines(() =>
      reportFailure(
        new TransportError(
          'http://service:3000',
          new TypeError('fetch failed', { cause: refused }),
        ),
        'channel.read',
      ),
    ),
    [
      'console_failure context=channel.read name=TransportError code=transport.unreachable cause=TypeError/Error:ECONNREFUSED',
    ],
  );
  class Mismatch extends Error {}
  assert.deepEqual(
    lines(() => reportFailure(new Mismatch(), 'a')),
    ['console_failure context=a name=Mismatch'],
  );
  assert.deepEqual(
    lines(() => reportFailure('text thrown', 'a')),
    ['console_failure context=a name=string'],
  );
});

test('failure lines never carry messages, addresses, tokens or forged fields', () => {
  const secret = 'session-secret-value';
  const [line] = lines(() =>
    reportFailure(
      Object.assign(
        new TypeError(`Headers.append: "${secret}" is an invalid header value.`, {
          cause: new Error(`http://service:3000 ${secret}`),
        }),
        { code: 'bad code\nconsole_failure context=forged', requestId: 'id 7\r\nnext' },
      ),
      'learning.loop',
    ),
  );
  // Only named fields are written, each as one token; both messages are absent.
  assert.equal(
    line,
    'console_failure context=learning.loop name=TypeError code=bad?code?console_failure?context?forged request_id=id?7??next cause=Error',
  );
  assert.doesNotMatch(line, /session-secret|invalid header|service:3000|[\r\n]/);
  const long = lines(() =>
    reportFailure(new ApiError(500, 'c'.repeat(500), 'm', 'r'.repeat(500)), 'a'),
  )[0];
  assert.ok(long.length < 300);
});

test('refusals a person resolves themselves are not failures', () => {
  assert.deepEqual(
    lines(() => {
      reportFailure(new SessionRequiredError(), 'a');
      reportFailure(new ApiError(401, 'invalid_session', 'Session expired', 'r'), 'a');
      reportFailure(new ApiError(403, 'denied', 'No grant', 'r'), 'a');
      reportFailure(new ApiError(404, 'not_found', 'Version not found', 'r'), 'a');
    }),
    [],
  );
  // The console's own credential being refused, or a 403 or 404 from outside the service, is a fault.
  assert.deepEqual(
    lines(() => {
      reportFailure(new ApiError(401, 'unauthenticated', 'Unknown bearer token', 'r1'), 'a');
      reportFailure(new ApiError(404, 'http_error', 'HTTP 404', ''), 'a');
      reportFailure(new ApiError(403, 'http_error', 'HTTP 403', ''), 'a');
    }),
    [
      'console_failure context=a name=ApiError code=unauthenticated status=401 request_id=r1',
      'console_failure context=a name=ApiError code=http_error status=404',
      'console_failure context=a name=ApiError code=http_error status=403',
    ],
  );
});

test('failure lines go to stderr unless a test captures them', () => {
  const written: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => {
    written.push(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    captureFailures();
    reportFailure(new ApiError(500, 'unavailable', 'm', 'req-1'), 'a');
  } finally {
    process.stderr.write = write;
    captureFailures((line) => reportedFailures.push(line));
  }
  assert.deepEqual(written, [
    'console_failure context=a name=ApiError code=unavailable status=500 request_id=req-1\n',
  ]);
});
