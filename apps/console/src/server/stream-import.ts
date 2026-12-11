import { request as send } from 'undici';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { ApiError } from '@anveld/acclimate-sdk';
import { mediaTypes } from '../lib/central-learning';
import { EDITS_DISABLED, editsEnabled } from './access-core';
import { actionFailure } from './action-failure';
import { reportFailure } from './failure-log';
import { requireSession, SessionRequiredError, type Environment } from './selection';

const timeout = 610_000;
// Node fetch has a shorter response-header deadline than the import handler.
async function sendImport(
  url: URL,
  init: { headers: Record<string, string>; signal: AbortSignal; body: ReadableStream<Uint8Array> },
) {
  const response = await send(url, {
    method: 'POST',
    headers: init.headers,
    signal: init.signal,
    body: Readable.fromWeb(init.body as NodeStream<Uint8Array>),
    headersTimeout: timeout,
    bodyTimeout: timeout,
  });
  // Keep the headers the error mapping reads: the media type and the service's request ID.
  const headers = new Headers();
  for (const name of ['content-type', 'x-request-id']) {
    const value = response.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return new Response(Readable.toWeb(response.body) as ReadableStream<Uint8Array>, {
    status: response.statusCode,
    headers,
  });
}

const CONTEXT = 'learning.import';
const FALLBACK =
  'Could not confirm the import. Refresh the tasks to check for it before importing again.';
// A service error body is a short JSON object; anything longer is not the error contract.
const MAX_ERROR_BYTES = 65_536;
const privateHeaders = { 'cache-control': 'private, no-store' };

/** The `{ error: { message } }` body the import form reads, with a sentence the console wrote. */
function refusal(status: number, message: string) {
  return Response.json({ error: { message } }, { status, headers: privateHeaders });
}

function isJson(response: Response) {
  const type = response.headers.get('content-type') ?? '';
  return /^application\/json\s*(;|$)/i.test(type);
}

async function readErrorBody(response: Response): Promise<unknown> {
  if (!response.body || !isJson(response)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_ERROR_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(item.value);
    }
  } catch {
    return null;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

/** Mirrors the SDK: a body outside the error contract becomes a synthesized `http_error`. */
async function serviceError(response: Response) {
  const body = (await readErrorBody(response)) as {
    error?: { code?: unknown; message?: unknown; requestId?: unknown };
  } | null;
  const error = body?.error;
  return new ApiError(
    response.status,
    typeof error?.code === 'string' ? (error.code as ApiError['code']) : 'http_error',
    typeof error?.message === 'string' ? error.message.slice(0, 500) : `HTTP ${response.status}`,
    typeof error?.requestId === 'string'
      ? error.requestId
      : (response.headers.get('x-request-id') ?? ''),
  );
}

export async function streamImport(request: Request, env: Environment, fetcher = sendImport) {
  if (!env.CONSOLE_ORIGIN || request.headers.get('origin') !== env.CONSOLE_ORIGIN)
    return refusal(403, 'Import denied.');
  if (!editsEnabled(env)) return refusal(403, EDITS_DISABLED);
  if (!env.CONSOLE_SESSION_TOKEN) return refusal(401, new SessionRequiredError().message);
  const params = new URL(request.url).searchParams;
  const scope = ['workspaceId', 'bundleId'].map((key) => params.get(key) ?? '');
  const media = request.headers.get('content-type') ?? '';
  if (
    scope.some((value) => !/^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]{0,199}$/.test(value)) ||
    !Object.values(mediaTypes).includes(media) ||
    !request.body
  )
    return refusal(400, 'Invalid learning import.');
  let result: Response;
  try {
    requireSession(env);
    const url = new URL(
      '/v1/workspaces/' + scope[0] + '/bundles/' + scope[1] + '/learning/tasks/import',
      env.CONSOLE_SERVICE_URL,
    );
    url.searchParams.set('filename', params.get('filename') || 'conversations.txt');
    result = await fetcher(url, {
      body: request.body,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeout)]),
      headers: {
        'content-type': media,
        authorization: 'Bearer ' + env.CONSOLE_SERVICE_TOKEN,
        'x-acclimate-session': env.CONSOLE_SESSION_TOKEN!,
      },
    });
  } catch (error) {
    // The message of a transport or configuration error names the service address: never relay it.
    // A person who closed the page is not a failure.
    if (!request.signal.aborted) reportFailure(error, CONTEXT);
    return refusal(502, FALLBACK);
  }
  if (result.ok && isJson(result))
    return new Response(result.body, {
      status: result.status,
      headers: { 'content-type': result.headers.get('content-type')!, ...privateHeaders },
    });
  if (result.ok) {
    // A success without JSON came from something other than the import handler.
    await result.body?.cancel().catch(() => {});
    reportFailure(new ApiError(result.status, 'http_error', '', ''), CONTEXT);
    return refusal(502, FALLBACK);
  }
  const { message } = actionFailure(await serviceError(result), CONTEXT, FALLBACK);
  return refusal(result.status, message);
}
