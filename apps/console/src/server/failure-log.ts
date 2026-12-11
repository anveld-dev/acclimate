type Sink = (line: string) => void;
const stderr: Sink = (line) => void process.stderr.write(`${line}\n`);
let sink = stderr;

/** Routes failure lines to `next`, or back to stderr when omitted. Used by tests. */
export function captureFailures(next: Sink = stderr) {
  sink = next;
}

// Field values are reduced to identifier characters so a service-supplied value cannot forge a line.
function field(value: unknown, limit = 96) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string' || !value) return undefined;
  return value.replace(/[^A-Za-z0-9_.:/-]/g, '?').slice(0, limit);
}

function describe(error: unknown) {
  if (!(error instanceof Error)) return { name: typeof error };
  const { code, status, requestId } = error as Error & Record<string, unknown>;
  return {
    name: error.name === 'Error' ? error.constructor.name : error.name,
    code: typeof code === 'string' ? code : undefined,
    status: typeof status === 'number' ? status : undefined,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  };
}

/**
 * True for an answer the person resolves themselves: sign in again, ask for access, or choose an
 * item that exists. A 401 other than an expired session means the console's own credential failed,
 * and a 403 or 404 that the service's error contract did not write came from something in between.
 */
function isRefusal(error: unknown) {
  const { name, code, status } = describe(error);
  return (
    name === 'SessionRequiredError' ||
    (status === 403 && code !== undefined && code !== 'http_error') ||
    (status === 401 && code === 'invalid_session') ||
    (status === 404 && code !== 'http_error')
  );
}

/**
 * Writes one stderr line for a failure the browser only sees as a generic sentence, so a user
 * report can be tied to its cause and to the service's `request_id` line. Refusals are skipped.
 *
 * Error messages are never written: transport errors embed the service URL, header errors embed
 * the rejected session value, and parse errors embed response text.
 */
export function reportFailure(error: unknown, context: string): void {
  if (isRefusal(error)) return;
  const { name, code, status, requestId } = describe(error);
  const causes: string[] = [];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth++, cause = cause.cause) {
    const inner = describe(cause);
    causes.push([inner.name, inner.code].filter(Boolean).join(':'));
  }
  const fields = {
    context,
    name,
    code,
    status,
    request_id: requestId,
    cause: causes.join('/'),
  };
  sink(
    Object.entries(fields).reduce((line, [key, value]) => {
      const text = field(value);
      return text ? `${line} ${key}=${text}` : line;
    }, 'console_failure'),
  );
}
