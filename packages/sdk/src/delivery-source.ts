import type { DeliveryReceiptRequest, VerifiedVersion } from './types.js';

/** Internal symbol attached to non-staged Delivery handles to signal one-time preparation. */
export const NOTIFY_PREPARED = Symbol.for('acclimate.delivery.notifyPrepared');

/** Internal symbol attached to `AcclimateJob.prepare()` snapshots to retain start receipts. */
export const BIND_RECEIPTS = Symbol.for('acclimate.delivery.receipts');

/**
 * The result of `client.prepare()`. Plugins accept it in place of a verified
 * version so `reportStarted()` receipts survive preparation.
 */
export interface DeliveredVersion {
  version: VerifiedVersion;
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  cleanup(): Promise<void>;
}

export type NativeInput = VerifiedVersion | DeliveredVersion;

export interface NativeSource {
  version: VerifiedVersion;
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  release(): Promise<void>;
}

interface PreparableDelivery extends DeliveredVersion {
  [NOTIFY_PREPARED]?: () => void;
}

interface ReceiptBoundVersion extends VerifiedVersion {
  [BIND_RECEIPTS]?: () => Readonly<DeliveryReceiptRequest> | null;
}

/**
 * Wrap an async cleanup action so concurrent calls share one in-flight promise
 * and repeated calls after success are no-ops, while transient failures can be retried.
 */
export function createIdempotentCleanup(action: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(action)
        .catch((error) => {
          pending = undefined;
          throw error;
        });
    }
    return pending;
  };
}

/**
 * Compose two cleanup steps into a single race-free idempotent `cleanup()` that
 * always runs `secondary` in `finally` even when `primary` throws.
 */
export function composeCleanup(
  primary: () => Promise<void>,
  secondary: () => Promise<void>,
): () => Promise<void> {
  return createIdempotentCleanup(async () => {
    try {
      await primary();
    } finally {
      await secondary();
    }
  });
}

/** Split plugin input into the verified version plus its optional delivery receipt hooks. */
export function extractNativeSource(input: NativeInput): NativeSource {
  // A VerifiedVersion also has a `version` field (its metadata), so a delivered
  // input is recognised by its receipt hook rather than by that key.
  if (typeof (input as Partial<DeliveredVersion>).reportStarted === 'function') {
    const delivery = input as DeliveredVersion;
    return {
      version: delivery.version,
      reportStarted: () => delivery.reportStarted(),
      release: createIdempotentCleanup(() => delivery.cleanup()),
    };
  }
  const boundReportStarted = (input as Partial<ReceiptBoundVersion>)[BIND_RECEIPTS];
  return {
    version: input as VerifiedVersion,
    reportStarted:
      typeof boundReportStarted === 'function' ? () => boundReportStarted() : () => null,
    release: createIdempotentCleanup(async () => {}),
  };
}

/** Signal optional `prepared` receipt on a delivered handle if it has not been reported yet. */
export function notifyDeliveryPrepared(input: NativeInput): void {
  const notify = (input as Partial<PreparableDelivery>)[NOTIFY_PREPARED];
  if (typeof notify === 'function') notify();
}
