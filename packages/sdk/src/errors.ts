import type { CompatibilityIssue } from './compatibility.js';

/**
 * Shared base for every error the SDK throws on purpose.
 *
 * Catch `AcclimateError` to handle any SDK failure, then narrow on `code`.
 * Each subclass narrows `code` to its own string union.
 */
export class AcclimateError<C extends string = string> extends Error {
  readonly code: C;
  constructor(code: C, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AcclimateError';
    this.code = code;
  }
}

export type UsageErrorCode = 'usage.invalid_argument';

/**
 * The caller passed an invalid argument to an SDK function or constructor.
 * This is a bug in the calling code, never a service outage.
 */
export class AcclimateUsageError extends AcclimateError<UsageErrorCode> {
  /** The argument or option that was invalid, for example `baseUrl`. */
  readonly field?: string;
  constructor(message: string, field?: string) {
    super('usage.invalid_argument', message);
    this.name = 'AcclimateUsageError';
    if (field) this.field = field;
  }
}

export type TransportErrorCode = 'transport.unreachable' | 'transport.timeout';

/**
 * The SDK could not reach the Acclimate service, or the connection failed
 * before a complete HTTP response arrived. Only this error means "outage".
 */
export class TransportError extends AcclimateError<TransportErrorCode> {
  /** Service origin the SDK tried to reach. */
  readonly serviceUrl: string;
  constructor(serviceUrl: string, cause: unknown) {
    const timeout =
      cause instanceof DOMException && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
    super(
      timeout ? 'transport.timeout' : 'transport.unreachable',
      (timeout
        ? `Timed out waiting for the Acclimate service at ${serviceUrl}.`
        : `Could not reach the Acclimate service at ${serviceUrl}.`) +
        ' Check that the service is running and reachable from this machine.',
      { cause },
    );
    this.name = 'TransportError';
    this.serviceUrl = serviceUrl;
  }
}

/** Error codes the Acclimate service returns, plus codes the client assigns to HTTP failures. */
export type ApiErrorCode =
  | 'already_adopted'
  | 'already_member'
  | 'base_conflict'
  | 'credential_already_issued'
  | 'denied'
  | 'email_not_verified'
  | 'email_unavailable'
  | 'http_error'
  | 'idempotency_conflict'
  | 'invalid_compatibility'
  | 'invalid_console_transport'
  | 'invalid_content'
  | 'invalid_cursor'
  | 'invalid_session'
  | 'invitation_closed'
  | 'invitation_exists'
  | 'invitation_limit'
  | 'last_admin'
  | 'lease_conflict'
  | 'learning_conflict'
  | 'machine_principal_required'
  | 'machine_token_inactive'
  | 'machine_token_limit'
  | 'not_found'
  | 'operation_closed'
  | 'optimizer-required'
  | 'parent_conflict'
  | 'payload_too_large'
  | 'provider-unavailable'
  | 'resend_unavailable'
  | 'response_too_large'
  | 'revision_conflict'
  | 'round-not-at-head'
  | 'tasks-required'
  | 'unauthenticated'
  | 'unauthorized'
  | 'unavailable'
  | 'workspace_exists'
  | 'workspace_owned'
  // A newer service can return codes this SDK version does not list yet.
  | (string & {});

/** The service answered with a non-success HTTP status. */
export class ApiError extends AcclimateError<ApiErrorCode> {
  readonly status: number;
  readonly requestId: string;
  readonly details?: Record<string, unknown>;
  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    requestId: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message);
    this.name = 'ApiError';
    this.status = status;
    this.requestId = requestId;
    this.details = details;
  }
}

export type DeliveryErrorCode =
  | 'cache_miss'
  | 'collision'
  | 'digest_mismatch'
  | 'invalid_cache'
  | 'invalid_overlay'
  | 'invalid_payload'
  | 'invalid_response'
  | 'stale_resolution'
  | 'unsafe_cache'
  | 'unsafe_destination'
  | 'unsafe_path'
  | 'unsupported_platform'
  | 'unsupported_schema';

/** Delivered content could not be resolved, verified, cached or written safely. */
export class DeliveryError extends AcclimateError<DeliveryErrorCode> {
  readonly issues?: CompatibilityIssue[];
  constructor(
    code: DeliveryErrorCode,
    message: string,
    options?: { issues?: CompatibilityIssue[]; cause?: unknown },
  ) {
    super(code, message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DeliveryError';
    if (options?.issues) this.issues = options.issues;
  }
}
