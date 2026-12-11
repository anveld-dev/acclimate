import { ApiError } from '@anveld/acclimate-sdk';
import { reportFailure } from './failure-log';
import { SessionRequiredError } from './selection';

/** A sentence the console wrote for the person using it. Other error text stays on the server. */
export class UserMessage extends Error {}

// Service answers a person can act on: invalid input, a missing item, a conflict, an oversized body.
const ACTIONABLE = [400, 404, 409, 413];
// Codes the SDK assigns when the answer did not come from the service's error contract.
const SYNTHESIZED = ['http_error', 'response_too_large'];

/**
 * Maps an action error to the message the browser may show. Transport, usage and configuration
 * errors name the service address or internals, so they become `fallback` and are reported.
 */
export function actionFailure(error: unknown, context: string, fallback: string) {
  let message = fallback;
  if (error instanceof UserMessage || error instanceof SessionRequiredError)
    message = error.message;
  else if (error instanceof ApiError && error.status === 401 && error.code === 'invalid_session')
    // The session ended while the page was open: the remedy is to sign in, as with no session.
    message = new SessionRequiredError().message;
  else if (error instanceof ApiError && [401, 403].includes(error.status)) {
    message = 'Access denied. Check your workspace access.';
    reportFailure(error, context);
  } else if (
    error instanceof ApiError &&
    ACTIONABLE.includes(error.status) &&
    !SYNTHESIZED.includes(error.code)
  )
    message = error.message;
  else reportFailure(error, context);
  return { ok: false as const, message };
}

/** Log label for a client-supplied action name. */
export function actionLabel(action: unknown) {
  return typeof action === 'string' && /^[A-Za-z]{1,32}$/.test(action) ? action : 'unknown';
}
